import test from "node:test";
import assert from "node:assert/strict";

import { isFatalRefreshCode, refreshToken } from "../src/refresh.mjs";

const prevFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = prevFetch;
});

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("isFatalRefreshCode：40112–40116 是终止码", () => {
  for (const code of ["40112", "40113", "40114", "40115", "40116"]) assert.equal(isFatalRefreshCode(code), true, code);
  for (const code of ["40104", "429", "500"]) assert.equal(isFatalRefreshCode(code), false, code);
});

test("refreshToken 成功：拿到新 accessToken 与 expiresIn", async () => {
  globalThis.fetch = async () => json({ data: { accessToken: "new.jwt.abc", expiresIn: 604799, absoluteExpiresAt: "2026-12-31T00:00:00Z" } });
  const r = await refreshToken({ token: "old.jwt.xyz", deviceId: "d1" });
  assert.equal(r.ok, true);
  assert.equal(r.token, "new.jwt.abc");
  assert.equal(r.expiresIn, 604799);
});

test("refreshToken 终止码 40112 → fatal（必须重登，不重试）", async () => {
  globalThis.fetch = async () => json({ code: "40112", message: "refresh token expired" }, 401);
  const r = await refreshToken({ token: "old.jwt.xyz" });
  assert.equal(r.ok, false);
  assert.equal(r.fatal, true);
});

test("refreshToken HTTP 401 → fatal", async () => {
  globalThis.fetch = async () => json({ code: "4001", message: "bad" }, 401);
  const r = await refreshToken({ token: "old.jwt.xyz" });
  assert.equal(r.fatal, true);
});

test("refreshToken 网络错误 → 不 fatal（保留旧 token 继续用）", async () => {
  globalThis.fetch = async () => {
    throw new Error("ECONNRESET");
  };
  const r = await refreshToken({ token: "old.jwt.xyz" });
  assert.equal(r.ok, false);
  assert.equal(r.fatal, false);
});

test("refreshToken 返回里没 accessToken → 不 fatal", async () => {
  globalThis.fetch = async () => json({ data: { expiresIn: 1 } });
  const r = await refreshToken({ token: "old.jwt.xyz" });
  assert.equal(r.ok, false);
  assert.equal(r.fatal, false);
  assert.match(r.error, /accessToken/);
});
