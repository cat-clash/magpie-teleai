// src/sign.mjs — TeleAgent 上游的请求签名（协议来自逆向，两段 HMAC-SHA256）。
//
// 协议（实测事实，来源：teleagent2api/internal/proxy/proxy.go 与 magpie-teleagent-login）：
//   ts        = Unix 秒（十进制字符串，非毫秒）
//   nonce     = 每次请求新 UUIDv4（绝不能复用：上游会按 nonce/ts 判重放）
//   basic     = `superagent-auth-v1/{jwt}/{installId}/{ts}/{nonce}`
//   derived   = hex( HMAC-SHA256(key = JWT 第三段原文, msg = basic) )
//   reqString = 7 行 \n 连接：
//                 superagent-auth-v1
//                 {METHOD 大写}
//                 {path 含 query，不含域名}
//                 {ts}
//                 {nonce}
//                 {appVersion}
//                 {sha256hex(body)}
//   signature = hex( HMAC-SHA256(key = derived, msg = reqString) )
//
// 头集合（缺一个上游就 40104）：
//   Authorization: Bearer <上游中继 key>
//   X-Token: <用户 JWT>
//   X-SuperAgent-Device-Id / X-SuperAgent-Install-Id
//   X-SuperAgent-Nonce / X-SuperAgent-Sign-Version: v1 / X-SuperAgent-Signature / X-SuperAgent-Timestamp
//   X-App-Version / x-message-id / x-session-id / Accept-Encoding: identity
//
// 注意：**改 body 必须在签名之前**（body hash 进签名），否则上游判签名不匹配。

import { createHash, createHmac, randomBytes } from "node:crypto";

/** JWT 第三段（签名段）原文。不是 3 段就返回空串。 */
export function jwtThirdSegment(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3 || !parts[2].trim()) return "";
  return parts[2];
}

/** 解析 JWT payload（不验签，只读字段）。 */
export function decodeJwtPayload(token) {
  const parts = String(token || "").split(".");
  if (parts.length < 2) return undefined;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
    return JSON.parse(Buffer.from(b64 + pad, "base64").toString("utf8"));
  } catch {
    return undefined;
  }
}

export function sha256Hex(input) {
  return createHash("sha256").update(input ?? "", "utf8").digest("hex");
}

export function hmacSha256Hex(key, message) {
  return createHmac("sha256", String(key ?? "")).update(String(message ?? ""), "utf8").digest("hex");
}

export function uuidV4(random = randomBytes) {
  const b = random(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = b.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** 由账号 id 确定性派生 deviceId / installId：同账号每次登录保持一致（上游按设备风控）。 */
export function deriveDeviceIds(accountId, { salt = "magpie-teleagent-v1" } = {}) {
  const id = String(accountId || "").trim();
  if (!id) return { deviceId: "", installId: "" };
  const h = sha256Hex(`${salt}:${id}`);
  const deviceId = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  const installId = sha256Hex(`${salt}:install:${id}`).slice(0, 32);
  return { deviceId, installId };
}

/**
 * 生成一次请求的全部签名材料。
 * @param {object} p
 * @param {string} p.token        用户 JWT
 * @param {string} p.installId
 * @param {string} p.path         含 query，不含域名（如 /superCowork/sapi/api/v1/chat/completions）
 * @param {string} [p.method]
 * @param {string} [p.body]       已序列化的请求体（改 body 必须先改这里）
 * @param {string} [p.appVersion]
 * @param {number} [p.nowMs]
 * @param {() => string} [p.nonce] 注入 nonce 生成器（测试用）
 */
export function signRequest({ token, installId, path, method = "POST", body = "", appVersion = "2.0.0", nowMs = Date.now(), nonce = () => uuidV4() }) {
  const third = jwtThirdSegment(token);
  if (!third) throw Object.assign(new Error("token 不是三段式 JWT，无法签名"), { code: "invalid_token_format" });
  const ts = String(Math.floor(nowMs / 1000));
  const n = String(nonce());
  const basic = ["superagent-auth-v1", String(token), String(installId || ""), ts, n].join("/");
  const derived = hmacSha256Hex(third, basic);
  const reqString = [
    "superagent-auth-v1",
    String(method || "POST").toUpperCase(),
    String(path || ""),
    ts,
    n,
    String(appVersion || "2.0.0"),
    sha256Hex(body ?? ""),
  ].join("\n");
  return {
    timestamp: ts,
    nonce: n,
    signature: hmacSha256Hex(derived, reqString),
    signVersion: "v1",
    requestString: reqString,
  };
}

/**
 * 组装上游请求头。
 * @param {object} p { token, installId, deviceId, apiKey(中继 key), sign, appVersion, messageId, sessionId, incomingHeaders }
 */
export function signedHeaders({ token, installId, deviceId, apiKey, sign, appVersion = "2.0.0", messageId, sessionId, extra = {} }) {
  const headers = {
    authorization: `Bearer ${apiKey}`,
    "content-type": "application/json",
    accept: "text/event-stream",
    "accept-encoding": "identity",
    "x-token": String(token || ""),
    "x-app-version": String(appVersion || "2.0.0"),
    "x-superagent-device-id": String(deviceId || ""),
    "x-superagent-install-id": String(installId || ""),
    "x-superagent-nonce": sign.nonce,
    "x-superagent-sign-version": sign.signVersion,
    "x-superagent-signature": sign.signature,
    "x-superagent-timestamp": sign.timestamp,
    "x-message-id": String(messageId || `msg_${randomBytes(16).toString("hex")}`),
    "x-session-id": String(sessionId || `ses_${randomBytes(16).toString("hex")}`),
    ...extra,
  };
  return headers;
}
