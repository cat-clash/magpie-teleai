import test from "node:test";
import assert from "node:assert/strict";

import {
  buildChatRequest,
  classifyTeleagent,
  normalizeEffort,
  prepareChatBody,
  teleagentErrorCode,
  teleagentModelTable,
  TELEAGENT_MODEL_IDS,
  T_CHAT_PATH,
} from "../src/teleagent.mjs";

const SSO = [
  "eyJhbGciOiJIUzI1NiJ9",
  Buffer.from(JSON.stringify({ uid: "user_123", tokenType: "uc_auth_token_ty", "x-aicloud-account-id": "user_123" })).toString("base64url"),
  "sig-part",
].join(".");

test("模型白名单：目录外 id 一律本地 404（上游会静默回落，必须拦）", () => {
  assert.equal(prepareChatBody(JSON.stringify({ model: "gpt-5", messages: [{ role: "user", content: "hi" }] })).status, 404);
  assert.equal(prepareChatBody(JSON.stringify({ model: "chat-pro", messages: [{ role: "user", content: "hi" }] })).ok, true);
  assert.equal(prepareChatBody(JSON.stringify({ model: "x/y/chat-flash", messages: [{ role: "user", content: "hi" }] })).model, "chat-flash");
});

test("messages 为空 → 400（上游会判 at least one message）", () => {
  const r = prepareChatBody(JSON.stringify({ model: "chat-pro", messages: [] }));
  assert.equal(r.status, 400);
  assert.equal(r.error.code, "messages_required");
});

test("思考档位削档：medium 原样保留、minimal→low、off/none→删字段，只碰思考键", () => {
  // medium→high 的旧映射已删：实测它把首字延迟放大（chat-flagship 1817ms 且 96 token 内无正文）
  const body = JSON.parse(prepareChatBody(JSON.stringify({ model: "chat-pro", messages: [{ role: "user", content: "hi" }], reasoning_effort: "medium", temperature: 0.5 })).body);
  assert.equal(body.reasoning_effort, "medium", "medium 不许被改写成 high");
  assert.equal(body.temperature, 0.5, "别的字段不许动");

  const low = JSON.parse(prepareChatBody(JSON.stringify({ model: "chat-pro", messages: [{ role: "user", content: "hi" }], reasoning_effort: "minimal" })).body);
  assert.equal(low.reasoning_effort, "low");

  const body2 = JSON.parse(prepareChatBody(JSON.stringify({ model: "chat-pro", messages: [{ role: "user", content: "hi" }], reasoning_effort: "off", thinking: false })).body);
  assert.ok(!("reasoning_effort" in body2));
  assert.ok(!("thinking" in body2));
});

test("默认思考档：没指定时补 low，指定了不动，off 关掉该行为", () => {
  const base = { model: "chat-pro", messages: [{ role: "user", content: "hi" }] };
  const filled = JSON.parse(prepareChatBody(JSON.stringify(base), { defaultEffort: "low" }).body);
  assert.equal(filled.reasoning_effort, "low");

  const kept = JSON.parse(prepareChatBody(JSON.stringify({ ...base, reasoning_effort: "high" }), { defaultEffort: "low" }).body);
  assert.equal(kept.reasoning_effort, "high", "客户端指定优先");

  const off = JSON.parse(prepareChatBody(JSON.stringify(base), { defaultEffort: "" }).body);
  assert.ok(!("reasoning_effort" in off), "defaultEffort 为空时不干预");
});

test("默认 stream=true", () => {
  const r = prepareChatBody(JSON.stringify({ model: "chat-pro", messages: [{ role: "user", content: "hi" }] }));
  assert.equal(JSON.parse(r.body).stream, true);
});

test("buildChatRequest：15 个头齐全、签名 64 hex、每次 nonce/ts 都换", () => {
  const a = buildChatRequest({ body: "{}", token: SSO, apiKey: "relay-key", deviceId: "d1", installId: "i1", nowMs: 1_700_000_000_000 });
  const b = buildChatRequest({ body: "{}", token: SSO, apiKey: "relay-key", deviceId: "d1", installId: "i1", nowMs: 1_700_000_000_000 });
  assert.equal(a.url.includes(T_CHAT_PATH), true);
  for (const key of ["authorization", "x-token", "x-superagent-device-id", "x-superagent-install-id", "x-superagent-nonce", "x-superagent-timestamp", "x-superagent-sign-version", "x-superagent-signature", "x-app-version", "x-route-target", "x-teleai-run-unit-type", "x-message-id", "x-session-id"]) {
    assert.ok(a.headers[key], `缺少 ${key}`);
  }
  assert.match(a.headers["x-superagent-signature"], /^[0-9a-f]{64}$/);
  assert.notEqual(a.headers["x-superagent-nonce"], b.headers["x-superagent-nonce"]);
  assert.equal(a.headers["x-superagent-sign-version"], "v1");
  assert.equal(a.headers["authorization"], "Bearer relay-key");
});

test("错误码字典：40104=协议级(500/kept)，40108=账号级(401/expired)，402=积分不足(429)", () => {
  const protocol = classifyTeleagent(401, JSON.stringify({ code: "40104", message: "invalid signature" }));
  assert.equal(protocol.class, "protocol");
  assert.equal(protocol.status, 500);
  assert.equal(protocol.signIn, "kept", "签名不对不能 rest 账号");

  const account = classifyTeleagent(401, JSON.stringify({ code: "40108", message: "invalid token" }));
  assert.equal(account.class, "account");
  assert.equal(account.status, 401);
  assert.equal(account.signIn, "expired");

  const points = classifyTeleagent(402, JSON.stringify({ code: "402", message: "积分不足" }));
  assert.equal(points.status, 429);
  assert.ok(points.headers["retry-after"]);
});

test("1210（图片/参数不支持）→ 请求级 400，不切号", () => {
  const verdict = classifyTeleagent(400, JSON.stringify({ code: "1210", message: "参数不支持 image 内容块" }));
  assert.equal(verdict.class, "request");
  assert.equal(verdict.status, 400);
});

test("未知 429 → 补 retry-after 60；未知 5xx → upstream", () => {
  const rate = classifyTeleagent(429, "{\"code\":\"4290\",\"message\":\"限流\"}");
  assert.equal(rate.status, 429);
  assert.equal(rate.headers["retry-after"], "60");
  const up = classifyTeleagent(503, "upstream busy");
  assert.equal(up.class, "upstream");
});

test("teleagentErrorCode 三种形状都认", () => {
  assert.equal(teleagentErrorCode(401, '{"code":"40108"}'), "40108");
  assert.equal(teleagentErrorCode(401, '{"error":{"code":"40105"}}'), "40105");
  assert.equal(teleagentErrorCode(400, '{"err_type":"1210"}'), "1210");
  assert.equal(teleagentErrorCode(402, "积分不足 code 402"), "402", "正文兜底匹配");
});

test("模型表：lite/nano 输出上限是 16384，pro/flash 是 65536（不要统一成一个值）", () => {
  const table = teleagentModelTable();
  assert.equal(table["chat-lite"].limit.output, 16384);
  assert.equal(table["chat-nano"].limit.output, 16384);
  assert.equal(table["chat-pro"].limit.output, 65536);
  assert.equal(table["chat-pro"].modalities.input.includes("image"), true, "pro 实测支持图");
  assert.equal(table["chat-flagship"].modalities.input.includes("image"), false, "flagship 实测不支持图");
  assert.deepEqual(Object.keys(table).sort(), TELEAGENT_MODEL_IDS.slice().sort());
});
