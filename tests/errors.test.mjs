import test from "node:test";
import assert from "node:assert/strict";

import { classifyResponse, isTransient, parseUpstreamError, retryAfterSeconds } from "../src/errors.mjs";

const TELEAI_401_INVALID = JSON.stringify({
  path: "/aipaas/lm/api/plan/v1/chat/completions",
  protocol: "HTTP",
  code: "10011022",
  method: "POST",
  success: false,
  errorType: "REQUEST_REJECTED",
  requestId: "abc123",
  httpStatus: 401,
  message: "协议入口 API Key 无效",
  timestamp: 1796059176715,
});

const TELEAI_401_EMPTY = JSON.stringify({
  code: "10011021",
  success: false,
  errorType: "REQUEST_REJECTED",
  requestId: "def456",
  httpStatus: 401,
  message: "协议入口 API Key 不能为空",
});

test("解析 EOP 网关信封（非 OpenAI 形状）", () => {
  const info = parseUpstreamError(401, TELEAI_401_INVALID, new Headers({ "trace-id": "t-1" }));
  assert.equal(info.shape, "teleai");
  assert.equal(info.code, "10011022");
  assert.equal(info.message, "协议入口 API Key 无效");
  assert.equal(info.requestId, "abc123");
  assert.equal(info.traceId, "t-1");
});

test("解析 OpenAI 形状错误体（有的中转会包一层）", () => {
  const info = parseUpstreamError(400, JSON.stringify({ error: { message: "bad request", type: "invalid_request_error", code: "x1" } }));
  assert.equal(info.shape, "openai");
  assert.equal(info.code, "x1");
});

test("空响应体也能靠响应头拿到码", () => {
  const info = parseUpstreamError(401, "", new Headers({ "x-error-code": "10011022", "x-error-message": "%E6%97%A0%E6%95%88" }));
  assert.equal(info.code, "10011022");
  assert.equal(info.message, "无效");
});

test("401 + Key 无效 → 原样透传（pass）并标 expired，让宿主换号", () => {
  const verdict = classifyResponse(401, TELEAI_401_INVALID);
  assert.equal(verdict.pass, true);
  assert.equal(verdict.signIn, "expired");
  assert.equal(verdict.errorClass, "account");
});

test("401 + Key 为空 → 500 插件故障（绝不能污染账号状态）", () => {
  const verdict = classifyResponse(401, TELEAI_401_EMPTY);
  assert.equal(verdict.pass, false);
  assert.equal(verdict.status, 500);
  assert.equal(verdict.body.error.code, "missing_credential");
  assert.equal(verdict.errorClass, "plugin");
});

test("429 无 retry-after → 插件补 60 秒并夹在上限内", () => {
  const verdict = classifyResponse(429, JSON.stringify({ code: "429000", message: "请求过于频繁" }));
  assert.equal(verdict.status, 429);
  assert.equal(verdict.headers["retry-after"], "60");
  assert.equal(verdict.errorClass, "account");
});

test("429 带 retry-after 时遵守上游，但不超过 retryAfterCap", () => {
  const v1 = classifyResponse(429, "{}", { retryAfterSeconds: 12 });
  assert.equal(v1.headers["retry-after"], "12");
  const v2 = classifyResponse(429, "{}", { retryAfterSeconds: 86_400 });
  assert.equal(v2.headers["retry-after"], "900", "天级 rest 会被夹到 cap，避免 BUG #1 那种锁号");
});

test("余额/欠费/停用 → 改判 429（裸 403 会被当成账号被拒）", () => {
  const verdict = classifyResponse(403, JSON.stringify({ code: "403000", message: "账户余额不足，请充值" }));
  assert.equal(verdict.status, 429);
  assert.equal(verdict.body.error.code, "arrears");
  assert.equal(verdict.errorClass, "account");
});

test("模型不存在 → 404（模型级，别动账号）", () => {
  const verdict = classifyResponse(400, JSON.stringify({ code: "400404", message: "模型不存在或未开通" }));
  assert.equal(verdict.status, 404);
  assert.equal(verdict.errorClass, "model");
  assert.equal(verdict.signIn, "kept");
});

test("5xx → 打上 retry-after，errorClass=upstream（不记账号失败）", () => {
  const verdict = classifyResponse(503, "upstream busy");
  assert.equal(verdict.errorClass, "upstream");
  assert.equal(verdict.headers["retry-after"], "30");
});

test("参数错误 400 → 原样透传给用户", () => {
  const verdict = classifyResponse(400, JSON.stringify({ error: { message: "messages 不能为空" } }));
  assert.equal(verdict.pass, true);
  assert.equal(verdict.errorClass, "request");
});

test("isTransient 覆盖 408/425/429/5xx，不含 4xx 参数错", () => {
  for (const s of [408, 425, 429, 500, 502, 503, 504]) assert.equal(isTransient(s), true, String(s));
  for (const s of [400, 401, 403, 404, 422]) assert.equal(isTransient(s), false, String(s));
});

test("retryAfterSeconds 支持秒数与 HTTP-date", () => {
  assert.equal(retryAfterSeconds(new Headers({ "retry-after": "15" })), 15);
  const at = new Date(Date.parse("2026-12-01T00:01:00Z"));
  assert.equal(retryAfterSeconds(new Headers({ "retry-after": at.toUTCString() }), at.getTime() - 30_000), 30);
  assert.equal(retryAfterSeconds(new Headers({})), 0);
});
