import test from "node:test";
import assert from "node:assert/strict";

import { createLimiter, estimateTokens, nextDayStartMs } from "../src/limits.mjs";

function fakeClock(start = 1_000_000) {
  let t = start;
  const sleeps = [];
  return {
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
    random: () => 0,
    advance: (ms) => {
      t += ms;
    },
    sleeps,
  };
}

test("estimateTokens：中文字/token 比英文少，所以同字符数时中文更贵", () => {
  // 同字符数对照：160 个汉字 vs 160 个拉丁字符（CJK 按 1.6 字/token，拉丁按 4 字符/token）
  const zhText = "你好世界".repeat(40);
  const enText = "hello world ".repeat(13);
  const zh = estimateTokens(JSON.stringify({ messages: [{ role: "user", content: zhText }] }));
  const en = estimateTokens(JSON.stringify({ messages: [{ role: "user", content: enText }] }));
  assert.ok(zh > en, `zh=${zh} en=${en}（汉字更贵）`);
  const withOut = estimateTokens(JSON.stringify({ messages: [{ role: "user", content: "hi" }], max_tokens: 3000 }));
  const withoutOut = estimateTokens(JSON.stringify({ messages: [{ role: "user", content: "hi" }] }));
  assert.ok(withOut > withoutOut);
  assert.ok(estimateTokens("garbage") >= 32);
});

test("节奏闸：相邻放行的间隔不小于 minGapMs", async () => {
  const clock = fakeClock();
  const limiter = createLimiter({ minGapMs: 500, jitterMs: 0, now: clock.now, sleep: clock.sleep, random: clock.random, maxInFlight: 5 });

  const r1 = await limiter.acquire("k");
  r1();
  const r2 = await limiter.acquire("k");
  r2();

  assert.deepEqual(clock.sleeps, [500]);
});

test("请求数窗口：超过 rpm 就等到窗口滑出", async () => {
  const clock = fakeClock();
  const limiter = createLimiter({ rpm: 2, now: clock.now, sleep: clock.sleep, random: clock.random, maxInFlight: 5, minGapMs: 0 });

  (await limiter.acquire("k"))();
  (await limiter.acquire("k"))();
  const t0 = clock.now();
  const release = await limiter.acquire("k");
  release();

  assert.ok(clock.now() - t0 >= 60_000 - 1, `第三个请求应被压到 60s 后，实际等了 ${clock.now() - t0}ms`);
});

test("token 窗口：估算 token 超 tpm 就等到最早的 token 滑出", async () => {
  const clock = fakeClock();
  const limiter = createLimiter({ tpm: 100, now: clock.now, sleep: clock.sleep, random: clock.random, maxInFlight: 5 });

  (await limiter.acquire("k", { estTokens: 60 }))();
  const t0 = clock.now();
  const release = await limiter.acquire("k", { estTokens: 60 });
  release();
  assert.ok(clock.now() > t0, "应等待窗口滑出");
});

test("并发闸：maxInFlight 满时新的 acquire 要等 release", async () => {
  const clock = fakeClock();
  const limiter = createLimiter({ maxInFlight: 1, now: clock.now, sleep: clock.sleep, random: clock.random });
  const r1 = await limiter.acquire("k", { estTokens: 1 });

  let secondAcquired = false;
  const p = limiter.acquire("k", { estTokens: 1 }).then((r) => {
    secondAcquired = true;
    return r;
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(secondAcquired, false, "第一个还没 release，第二个不该拿到");

  r1();
  const r2 = await p;
  assert.equal(secondAcquired, true);
  r2();
});

test("真实用量大于估算时补记进窗口（避免下一轮被低估）", async () => {
  const clock = fakeClock();
  const limiter = createLimiter({ tpm: 1000, now: clock.now, sleep: clock.sleep, random: clock.random, maxInFlight: 5 });
  const release = await limiter.acquire("k", { estTokens: 10 });
  release(500);
  const snap = limiter.snapshot("k");
  assert.equal(snap.minuteTokens, 500);
});

test("release 幂等：重复调用不会把在飞数减成负数", async () => {
  const clock = fakeClock();
  const limiter = createLimiter({ maxInFlight: 1, now: clock.now, sleep: clock.sleep, random: clock.random });
  const release = await limiter.acquire("k");
  release();
  release();
  assert.equal(limiter.snapshot("k").inFlight, 0);
});

test("不同 Key 分桶互不阻塞", async () => {
  const clock = fakeClock();
  const limiter = createLimiter({ rpm: 1, now: clock.now, sleep: clock.sleep, random: clock.random, maxInFlight: 5 });
  (await limiter.acquire("a"))();
  const t0 = clock.now();
  (await limiter.acquire("b"))();
  assert.equal(clock.now(), t0, "b 不该被 a 的窗口拖住");
});

test("日界按 +08 零点（2026-12-01 01:00+08 → 2026-12-02 00:00+08）", () => {
  const at = Date.parse("2026-12-01T01:00:00+08:00");
  const next = nextDayStartMs(at);
  assert.equal(new Date(next).toISOString(), "2026-12-01T16:00:00.000Z");
});
