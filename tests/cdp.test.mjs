import test from "node:test";
import assert from "node:assert/strict";

import {
  decodeFrame,
  encodeFrame,
  parseDevtoolsLine,
  pickSsoFromCookies,
  pickTeleaiCookies,
  wsAccept,
} from "../src/cdp.mjs";

test("WS 帧编解码：带掩码客户端帧 ↔ 服务端帧互转", () => {
  const payload = Buffer.from('{"id":1,"method":"Network.enable"}');
  const framed = encodeFrame(payload, { mask: true });
  const decoded = decodeFrame(framed);
  assert.equal(decoded.opcode, 0x1);
  assert.equal(decoded.fin, true);
  assert.equal(decoded.payload.toString("utf8"), payload.toString("utf8"));
  assert.equal(decoded.frameLength, framed.length);
});

test("WS 帧：服务端无掩码帧也能解", () => {
  const payload = Buffer.from("hello");
  const frame = Buffer.concat([Buffer.from([0x81, 0x05]), payload]);
  const decoded = decodeFrame(frame);
  assert.equal(decoded.payload.toString(), "hello");
  assert.equal(decoded.masked, false);
});

test("WS 帧：大消息 126/127 长度分支", () => {
  const big = Buffer.alloc(70_000, 0x61);
  const f = encodeFrame(big, { mask: true });
  assert.equal(decodeFrame(f).payload.length, 70_000);
  const mid = Buffer.alloc(300, 0x62);
  assert.equal(decodeFrame(encodeFrame(mid, { mask: false })).payload.length, 300);
});

test("WS 帧：半截帧返回 undefined（不吞数据）", () => {
  const full = encodeFrame("abcd", { mask: true });
  assert.equal(decodeFrame(full.subarray(0, 4)), undefined);
  assert.equal(decodeFrame(Buffer.alloc(1)), undefined);
});

test("wsAccept：握手 key 的 accept 是固定 28 字符 base64", () => {
  const accept = wsAccept("dGhlIHNhbXBsZSBub25jZQ==");
  assert.equal(accept, "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=", "RFC6455 官方示例向量");
});

test("parseDevtoolsLine：从浏览器 stderr 抓 ws 地址", () => {
  const parsed = parseDevtoolsLine("DevTools listening on ws://127.0.0.1:58713/devtools/browser/abc");
  assert.equal(parsed.port, 58713);
  assert.equal(parsed.host, "127.0.0.1");
  assert.equal(parsed.wsUrl, "ws://127.0.0.1:58713/devtools/browser/abc");
  assert.equal(parseDevtoolsLine("some other log line"), undefined);
});

test("pickTeleaiCookies：只认 teleai 域，同名取 path 最深/域最具体", () => {
  const cookies = [
    { name: "operationToken", value: "v-shallow", domain: ".teleai.com.cn", path: "/" },
    { name: "operationToken", value: "v-deep", domain: "agent.teleai.com.cn", path: "/superCowork/sapi" },
    { name: "x-token", value: "sso.jwt.abc", domain: ".teleai.com.cn", path: "/" },
    { name: "session", value: "x", domain: ".baidu.com", path: "/" },
  ];
  const found = pickTeleaiCookies(cookies);
  assert.equal(found.operationToken, "v-deep", "path 更深优先");
  assert.equal(found["x-token"], "sso.jwt.abc");
  assert.ok(!("session" in found));
  assert.deepEqual(pickTeleaiCookies([]), {});
});

test("pickSsoFromCookies：挑三段式 JWT，按优先级", () => {
  const sso = pickSsoFromCookies({ operationToken: "sso.jwt.abc", "x-token": "not-jwt" });
  assert.equal(sso.token, "sso.jwt.abc");
  const fallback = pickSsoFromCookies({ "x-token": "aaa.bbb.ccc" });
  assert.equal(fallback.token, "aaa.bbb.ccc");
  assert.equal(pickSsoFromCookies({ "x-token": "plain" }), undefined);
});
