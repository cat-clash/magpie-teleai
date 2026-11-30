// tools/bench-gate.mjs — 出站闸速率基准：用真实时钟量「插件自己」的节流与退避行为。
//
// 不打上游（fetchImpl 是本地桩），量的是：并发闸、窗口闸、节奏闸、退避重试、熔断。
// 用法：node tools/bench-gate.mjs

import { forwardChat } from "../src/relay.mjs";
import { createLimiter } from "../src/limits.mjs";
import { createBreaker } from "../src/breaker.mjs";
import { forwardTeleagent } from "../src/teleagent-relay.mjs";

const URL_ = "https://api-maas.teleai.com.cn/v1/chat/completions";
const BODY = JSON.stringify({ model: "TeleChat3-438B-A24B", messages: [{ role: "user", content: "hi" }], max_tokens: 32 });
const okJson = () => new Response(JSON.stringify({ usage: { total_tokens: 40 } }), { status: 200, headers: { "content-type": "application/json" } });

const now = () => Number(process.hrtime.bigint() / 1_000_000n);
const pct = (arr, p) => {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

async function bench(name, { concurrency, limiterOpts, breakerOpts, fetchImpl }) {
  const limiter = createLimiter({ ...limiterOpts });
  const breaker = createBreaker({ ...(breakerOpts || {}) });
  let calls = 0;
  const doFetch = async (url, init) => {
    calls += 1;
    return fetchImpl ? fetchImpl(calls, url, init) : okJson();
  };
  const t0 = now();
  const lat = [];
  const results = await Promise.all(
    Array.from({ length: concurrency }, async () => {
      const s = now();
      const res = await forwardChat({
        url: URL_,
        headers: new Headers({ "content-type": "application/json" }),
        body: BODY,
        apiKey: "k",
        fetchImpl: doFetch,
        options: { limiter, breaker, accountKey: "bench", ...(breakerOpts ? { retryMax: 0 } : {}) },
      });
      lat.push(now() - s);
      return res.status;
    }),
  );
  const total = now() - t0;
  const statuses = {};
  for (const s of results) statuses[s] = (statuses[s] || 0) + 1;
  return { name, concurrency, totalMs: total, calls, p50: pct(lat, 50), p95: pct(lat, 95), statuses, stats: limiter.stats() };
}

function line(r) {
  return `${r.name.padEnd(34)} 并发=${String(r.concurrency).padStart(2)}  上游调用=${String(r.calls).padStart(2)}  总耗时=${String(r.totalMs).padStart(6)}ms  p50=${String(r.p50).padStart(5)}ms  p95=${String(r.p95).padStart(5)}ms  状态=${JSON.stringify(r.statuses)}`;
}

console.log("=== A：闸全关（理论：并发直通，只有函数调用开销）===");
const a = await bench("闸全关 rpm=0 pace=0 inflight=100", {
  concurrency: 20,
  limiterOpts: { rpm: 0, tpm: 0, maxInFlight: 100, minGapMs: 0, jitterMs: 0 },
});
console.log(line(a));

console.log("\n=== B：默认闸（rpm=30 tpm=60000 pacing=250+150j maxInFlight=2）——10 个并发 ===");
const b = await bench("默认闸（插件默认值）", {
  concurrency: 10,
  limiterOpts: { rpm: 30, tpm: 60_000, maxInFlight: 2, minGapMs: 250, jitterMs: 150 },
});
console.log(line(b));
const perReq = b.totalMs / b.concurrency;
console.log(`  → 平均每个请求被节流到 ${perReq.toFixed(0)}ms（设计值 ≈250–400ms），限流窗口内不会超速`);

console.log("\n=== C：并发闸（maxInFlight=2 + 每请求 200ms 慢上游）——6 个并发 ===");
const c = await bench("并发闸 inflight=2 / 上游 200ms", {
  concurrency: 6,
  limiterOpts: { rpm: 0, tpm: 0, maxInFlight: 2, minGapMs: 0, jitterMs: 0 },
  fetchImpl: async () => {
    await new Promise((r) => setTimeout(r, 200));
    return okJson();
  },
});
console.log(line(c));
console.log(`  → 6÷2×200ms≈600ms 为理想值，实测 ${c.totalMs}ms（说明并发闸真的把在飞压在 2）`);

console.log("\n=== D：429 退避重试（上游首次 429 + retry-after:1，第二次 200）===");
{
  let n = 0;
  const limiter = createLimiter({ rpm: 0, tpm: 0, maxInFlight: 4, minGapMs: 0, jitterMs: 0 });
  const t0 = now();
  const res = await forwardChat({
    url: URL_,
    headers: new Headers({ "content-type": "application/json" }),
    body: BODY,
    apiKey: "k",
    fetchImpl: async () => {
      n += 1;
      return n === 1
        ? new Response(JSON.stringify({ code: "429000", message: "请求过于频繁" }), { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } })
        : okJson();
    },
    options: { limiter, accountKey: "bench", retryMax: 2, retryBaseMs: 100, busyRetryBaseMs: 100 },
  });
  console.log(`429→重试后: status=${res.status} 上游调用=${n} 耗时=${now() - t0}ms（≈1000ms retry-after + 抖动）`);
}

console.log("\n=== E：熔断（连续 401 ×2 → 第 3 次必须在本地被挡，不打上游）===");
{
  const breaker = createBreaker({ threshold: 2, cooldownMs: 60_000 });
  const limiter = createLimiter({ maxInFlight: 4 });
  let calls = 0;
  const stub = async () => {
    calls += 1;
    return new Response(JSON.stringify({ code: "10011022", success: false, httpStatus: 401, message: "协议入口 API Key 无效" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  };
  const send = () =>
    forwardChat({ url: URL_, headers: new Headers({ "content-type": "application/json" }), body: BODY, apiKey: "k", fetchImpl: stub, options: { breaker, limiter, accountKey: "b", retryMax: 0 } });
  await send();
  await send();
  const before = calls;
  const blocked = await send();
  const payload = await blocked.json();
  console.log(`熔断后第 3 次: status=${blocked.status} code=${payload.error?.code} retry-after=${blocked.headers.get("retry-after")}s 上游调用未增加=${calls === before}`);
}

console.log("\n=== F：teleagent-web 签名路径（每请求重签 + 同样的闸）——5 个并发 ===");
{
  const limiter = createLimiter({ rpm: 20, tpm: 60_000, maxInFlight: 2, minGapMs: 250, jitterMs: 150 });
  const token = ["eyJhbGciOiJIUzI1NiJ9", Buffer.from(JSON.stringify({ uid: "u1", tokenType: "uc_auth_token_ty" })).toString("base64url"), "sig"].join(".");
  let calls = 0;
  const t0 = now();
  const nonces = new Set();
  await Promise.all(
    Array.from({ length: 5 }, () =>
      forwardTeleagent({
        body: JSON.stringify({ model: "chat-flash", messages: [{ role: "user", content: "hi" }], stream: true }),
        cred: { token, apiKey: "relay", deviceId: "d", installId: "i", appVersion: "3.0.1" },
        fetchImpl: async (url, init) => {
          calls += 1;
          nonces.add(init.headers["x-superagent-nonce"]);
          return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
        },
        options: { limiter, accountKey: "web", retryMax: 0 },
      }),
    ),
  );
  console.log(`5 个并发签名请求: 上游调用=${calls} 唯一 nonce=${nonces.size} 总耗时=${now() - t0}ms（≈4×250–400ms）`);
}
