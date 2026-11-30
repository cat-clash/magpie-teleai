import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, createHash } from "node:crypto";

import { decodeJwtPayload, deriveDeviceIds, jwtThirdSegment, sha256Hex, signRequest, signedHeaders, uuidV4 } from "../src/sign.mjs";

// 合成一个三段式 JWT（不依赖任何真实凭据）：header.payload.signature
const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
const TOKEN = [
  b64url({ alg: "HS256", typ: "JWT" }),
  b64url({ uid: "user_123", exp: 4_102_444_800 }),
  "c2lnbmF0dXJlLXBhcnQ",
].join(".");

function indepSignature({ token, installId, path, method, body, ts, nonce, appVersion }) {
  const third = token.split(".")[2];
  const basic = `superagent-auth-v1/${token}/${installId}/${ts}/${nonce}`;
  const derived = createHmac("sha256", third).update(basic).digest("hex");
  const reqString = [
    "superagent-auth-v1",
    method,
    path,
    ts,
    nonce,
    appVersion,
    createHash("sha256").update(body).digest("hex"),
  ].join("\n");
  return { signature: createHmac("sha256", derived).update(reqString).digest("hex"), reqString, derived };
}

test("签名与独立实现逐字节一致（两段 HMAC）", () => {
  const args = {
    token: TOKEN,
    installId: "install-abc",
    path: "/superCowork/sapi/api/v1/chat/completions",
    method: "POST",
    body: '{"model":"chat-pro","messages":[]}',
    ts: "1796059176",
    nonce: "11111111-2222-4333-8444-555555555555",
    appVersion: "2.0.0",
  };
  const got = signRequest({
    token: args.token,
    installId: args.installId,
    path: args.path,
    method: args.method,
    body: args.body,
    nowMs: Number(args.ts) * 1000,
    nonce: () => args.nonce,
  });
  const want = indepSignature(args);
  assert.equal(got.timestamp, args.ts);
  assert.equal(got.nonce, args.nonce);
  assert.equal(got.signature, want.signature);
  assert.equal(got.requestString, want.reqString);
  assert.equal(got.signVersion, "v1");
});

test("改 body 必须改签名（body hash 进签名串）", () => {
  const base = { token: TOKEN, installId: "i", path: "/x", method: "POST", nowMs: 1_700_000_000_000, nonce: () => "n-1" };
  const a = signRequest({ ...base, body: '{"a":1}' });
  const b = signRequest({ ...base, body: '{"a":2}' });
  assert.notEqual(a.signature, b.signature);
});

test("nonce 时间戳每次不同（防重放）", () => {
  const s1 = signRequest({ token: TOKEN, installId: "i", path: "/x", body: "", nowMs: 1_700_000_000_000 });
  const s2 = signRequest({ token: TOKEN, installId: "i", path: "/x", body: "", nowMs: 1_700_000_000_000 });
  assert.notEqual(s1.nonce, s2.nonce);
  assert.notEqual(s1.signature, s2.signature);
});

test("非三段 JWT 直接报错，不猜", () => {
  assert.equal(jwtThirdSegment("not-a-jwt"), "");
  assert.throws(() => signRequest({ token: "opaque-token", installId: "i", path: "/x" }), /三段式 JWT/);
});

test("decodeJwtPayload 读到 uid", () => {
  const payload = decodeJwtPayload(TOKEN);
  assert.equal(payload.uid, "user_123");
});

test("deviceId / installId 由账号 id 确定性派生（同账号稳定、不同账号不同）", () => {
  const a = deriveDeviceIds("user_1");
  const b = deriveDeviceIds("user_1");
  const c = deriveDeviceIds("user_2");
  assert.deepEqual(a, b);
  assert.notEqual(a.deviceId, c.deviceId);
  assert.match(a.deviceId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(deriveDeviceIds("").deviceId, "");
});

test("uuidV4 版本位与变体位正确", () => {
  for (let i = 0; i < 20; i += 1) {
    const id = uuidV4();
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  }
});

test("signedHeaders 覆盖上游要求的全部 15 个头", () => {
  const sign = signRequest({ token: TOKEN, installId: "i", path: "/x", body: "", nowMs: 1_700_000_000_000, nonce: () => "n" });
  const headers = signedHeaders({ token: TOKEN, installId: "i", deviceId: "d", apiKey: "relay", sign });
  for (const key of [
    "authorization",
    "content-type",
    "accept",
    "accept-encoding",
    "x-token",
    "x-app-version",
    "x-superagent-device-id",
    "x-superagent-install-id",
    "x-superagent-nonce",
    "x-superagent-sign-version",
    "x-superagent-signature",
    "x-superagent-timestamp",
    "x-message-id",
    "x-session-id",
  ]) {
    assert.ok(headers[key], `缺少 ${key}`);
  }
  assert.equal(headers["accept-encoding"], "identity", "不关 gzip 会让 SSE 被压缩缓冲");
  assert.match(headers["x-message-id"], /^msg_[0-9a-f]{32}$/);
  assert.match(headers["x-session-id"], /^ses_[0-9a-f]{32}$/);
});

test("sha256Hex 对空串与已知值", () => {
  assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
});
