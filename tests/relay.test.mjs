import test from "node:test";
import assert from "node:assert/strict";

import { forwardChat, isChatPath, isModelsPath, tailOf, targetOf } from "../src/relay.mjs";
import { createLimiter } from "../src/limits.mjs";
import { createBreaker } from "../src/breaker.mjs";

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function fakeClock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    advance: (ms) => {
      t += ms;
    },
  };
}

test("tailOf / 路径判定 / targetOf", () => {
  assert.equal(tailOf("https://api-maas.teleai.com.cn/v1/chat/completions"), "/chat/completions");
  assert.equal(tailOf("https://api-maas.teleai.com.cn/v1/models?x=1"), "/models", "pathname 不含 query");
  assert.equal(isChatPath("/chat/completions"), true);
  assert.equal(isModelsPath("/models"), true);
  assert.equal(targetOf("/chat/completions", "https://api-maas.teleai.com.cn/v1"), "https://api-maas.teleai.com.cn/v1/chat/completions");
});

test("2xx 原样返回，且用真实 usage 校正窗口", async () => {
  const clock = fakeClock();
  const limiter = createLimiter({ maxInFlight: 2, now: clock.now, sleep: clock.sleep, random: () => 0 });
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return jsonResponse({ id: "c1", usage: { total_tokens: 777 } });
  };
  const res = await forwardChat({
    url: "https://api-maas.teleai.com.cn/v1/chat/completions",
    headers: new Headers({ "content-type": "application/json" }),
    body: JSON.stringify({ model: "TeleChat3-438B-A24B", messages: [{ role: "user", content: "hi" }] }),
    apiKey: "k",
    fetchImpl,
    options: { limiter, accountKey: "b", retryMax: 0, now: clock.now, sleep: clock.sleep },
  });
  assert.equal(res.status, 200);
  assert.equal(calls, 1);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(limiter.snapshot("b").minuteTokens >= 777, "成功回包后应把真实 token 补记进窗口");
});

test("429 后同账号退避重试，第二次成功则整体成功", async () => {
  const clock = fakeClock();
  let n = 0;
  const fetchImpl = async () => {
    n += 1;
    if (n === 1) return jsonResponse({ code: "429000", message: "请求过于频繁" }, 429, { "retry-after": "3" });
    return jsonResponse({ ok: true });
  };
  const res = await forwardChat({
    url: "https://api-maas.teleai.com.cn/v1/chat/completions",
    body: "{}",
    apiKey: "k",
    fetchImpl,
    options: { retryMax: 2, now: clock.now, sleep: clock.sleep, accountKey: "b", retryBaseMs: 100, busyRetryBaseMs: 100 },
  });
  assert.equal(res.status, 200);
  assert.equal(n, 2, "应只重试一次");
});

test("429 重试耗尽后交给宿主：429 + retry-after（换 Key 而不是锁号）", async () => {
  const clock = fakeClock();
  let n = 0;
  const fetchImpl = async () => {
    n += 1;
    return jsonResponse({ code: "429000", message: "请求过于频繁" }, 429);
  };
  const res = await forwardChat({
    url: "https://api-maas.teleai.com.cn/v1/chat/completions",
    body: "{}",
    apiKey: "k",
    fetchImpl,
    options: { retryMax: 1, now: clock.now, sleep: clock.sleep, accountKey: "b" },
  });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "60");
  assert.equal(n, 2, "retryMax=1 → 共 2 次尝试");
  const body = await res.json();
  assert.match(body.error.message, /限流/);
});

test("401 Key 无效：透传 401 且标 x-magpie-sign-in: expired", async () => {
  const fetchImpl = async () =>
    jsonResponse({ code: "10011022", success: false, errorType: "REQUEST_REJECTED", httpStatus: 401, message: "协议入口 API Key 无效" }, 401);
  const res = await forwardChat({ url: "https://x/v1/chat/completions", body: "{}", apiKey: "k", fetchImpl, options: { retryMax: 0 } });
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired");
});

test("模型级错误改判 404，且不把账号记成失败", async () => {
  const breaker = createBreaker({ threshold: 2, cooldownMs: 1000 });
  const fetchImpl = async () => jsonResponse({ code: "400404", message: "模型不存在" }, 400);
  const res = await forwardChat({
    url: "https://x/v1/chat/completions",
    body: "{}",
    apiKey: "k",
    fetchImpl,
    options: { retryMax: 0, breaker, accountKey: "b" },
  });
  assert.equal(res.status, 404);
  assert.equal(breaker.blockedFor("b"), 0, "账号是好的，不该被熔断");
});

test("熔断开闸后直接回 429，不再打上游", async () => {
  let calls = 0;
  const breaker = createBreaker({ threshold: 2, cooldownMs: 60_000 });
  const failing = async () => {
    calls += 1;
    return jsonResponse({ code: "10011022", httpStatus: 401, message: "协议入口 API Key 无效" }, 401);
  };
  for (let i = 0; i < 2; i += 1) {
    await forwardChat({ url: "https://x/v1/chat/completions", body: "{}", apiKey: "k", fetchImpl: failing, options: { retryMax: 0, breaker, accountKey: "b" } });
  }
  const before = calls;
  const res = await forwardChat({ url: "https://x/v1/chat/completions", body: "{}", apiKey: "k", fetchImpl: failing, options: { retryMax: 0, breaker, accountKey: "b" } });
  assert.equal(res.status, 429);
  assert.equal((await res.json()).error.code, "breaker_open");
  assert.equal(calls, before, "熔断期内不该再发上游");
});

test("传输层错误：retryOnNetworkError 下重试一次", async () => {
  const clock = fakeClock();
  let n = 0;
  const fetchImpl = async () => {
    n += 1;
    if (n === 1) throw Object.assign(new Error("ECONNRESET"), { name: "Error" });
    return jsonResponse({ ok: true });
  };
  const res = await forwardChat({
    url: "https://x/v1/chat/completions",
    body: "{}",
    apiKey: "k",
    fetchImpl,
    options: { retryMax: 1, retryOnNetworkError: true, now: clock.now, sleep: clock.sleep, accountKey: "b" },
  });
  assert.equal(res.status, 200);
  assert.equal(n, 2);
});

test("SSE（text/event-stream）原样透传，不被改写", async () => {
  const sse = 'data: {"choices":[{"delta":{"content":"你"}}]}\n\ndata: [DONE]\n\n';
  const fetchImpl = async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  const res = await forwardChat({ url: "https://x/v1/chat/completions", body: "{}", apiKey: "k", fetchImpl, options: { retryMax: 0 } });
  assert.equal(await res.text(), sse);
});

test("超时/取消 → 499", async () => {
  const ctrl = new AbortController();
  const fetchImpl = async () => {
    ctrl.abort();
    throw Object.assign(new Error("aborted"), { name: "AbortError" });
  };
  const res = await forwardChat({ url: "https://x/v1/chat/completions", body: "{}", apiKey: "k", signal: ctrl.signal, fetchImpl, options: { retryMax: 2 } });
  assert.equal(res.status, 499);
});
