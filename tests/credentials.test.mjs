import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  dataDir,
  loadStore,
  parseToken,
  pickSsoToken,
  readDesktopApiKey,
  resolveRelayKey,
  saveStore,
  stripTenant,
  tokenFingerprint,
  upsertAccount,
} from "../src/credentials.mjs";

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
const makeJwt = (payload) => ["eyJhbGciOiJIUzI1NiJ9", b64url(payload), "sig"].join(".");

test("stripTenant：去掉 tenant: 前缀，但不动正常串", () => {
  assert.equal(stripTenant("tenant-abc:eyJ.xxx.yyy"), "eyJ.xxx.yyy");
  assert.equal(stripTenant("eyJ.xxx.yyy"), "eyJ.xxx.yyy");
  assert.equal(stripTenant("a.b:c.d"), "a.b:c.d", "前缀含点就不是 tenant 前缀");
});

test("parseToken：SSO / portal / unknown 三种类型，挑反了会 40108/4001", () => {
  const sso = parseToken(makeJwt({ uid: "user_1", tokenType: "uc_auth_token_ty", "x-aicloud-account-id": "user_1" }));
  assert.equal(sso.ok, true);
  assert.equal(sso.kind, "sso");
  assert.equal(sso.accountId, "user_1");

  const portal = parseToken(makeJwt({ exp: 4102444800, userInfo: { a: 1 } }));
  assert.equal(portal.kind, "portal");
  assert.ok(portal.expiresAt);

  const unknown = parseToken(makeJwt({ sub: "x" }));
  assert.equal(unknown.kind, "unknown");

  assert.equal(parseToken("not-a-jwt").ok, false);
  assert.equal(parseToken("").ok, false);
  assert.equal(parseToken("tenant-x:eyJ.a.b").ok, true, "带 tenant 前缀也能解析");
});

test("pickSsoToken：SSO 优先，其次 unknown，不要 portal", () => {
  const portal = makeJwt({ exp: 4102444800 });
  const sso = makeJwt({ tokenType: "uc_auth_token_ty", uid: "u1" });
  const picked = pickSsoToken([portal, sso]);
  assert.equal(picked.token, sso);
  assert.equal(pickSsoToken([portal]).kind, "portal", "只有 portal 时也认（有 exp 兜底）");
});

test("tokenFingerprint 稳定且不同 token 不同", () => {
  assert.equal(tokenFingerprint("aaa"), tokenFingerprint("aaa"));
  assert.notEqual(tokenFingerprint("aaa"), tokenFingerprint("aab"));
  assert.match(tokenFingerprint("x"), /^tok_[0-9a-f]{12}$/);
});

test("store：upsert/load/current 闭环（临时目录，不碰真配置）", () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-teleai-test-"));
  const env = { ...process.env, MAGPIE_TELEAI_DATA: dir };
  try {
    const entry = upsertAccount({ token: "eyJ.a.b", accountId: "u9", kind: "sso" }, env);
    assert.ok(entry.key);
    const store = loadStore(env);
    assert.equal(store.current, entry.key);
    assert.equal(store.accounts[entry.key].token, "eyJ.a.b");
    assert.equal(dataDir(env), dir, "显式环境变量优先");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveRelayKey：四级解析，env 优先，缺省报 none（绝不打真实 key）", () => {
  const withEnv = resolveRelayKey({ ...process.env, TELEAGENT_API_KEY: "sk-env-00000001" });
  assert.equal(withEnv.apiKey, "sk-env-00000001");
  assert.equal(withEnv.source, "env:TELEAGENT_API_KEY");

  const none = resolveRelayKey({ ...process.env, TELEAGENT_API_KEY: "", TELEAGENT_RELAY_KEY: "" });
  assert.equal(none.apiKey, "");
  assert.equal(none.source, "none");
});

test("readDesktopApiKey：存在 TeleAgent.jsonc 就能白拿", () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-teleai-jsonc-"));
  const env = { ...process.env, USERPROFILE: dir, HOME: dir };
  try {
    assert.equal(readDesktopApiKey(env), "", "没有文件时返回空");
    const jsoncPath = join(dir, ".config", "TeleAgent", "users", "v1_public_x", "TeleAgent.jsonc");
    mkdirSync(join(dir, ".config", "TeleAgent", "users", "v1_public_x"), { recursive: true });
    writeFileSync(jsoncPath, '{"provider":{"NewApi":{"options":{"apiKey":"sk-desk-00000001"}}}}', "utf8");
    assert.equal(readDesktopApiKey(env), "sk-desk-00000001");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("saveStore 幂等且不丢账号", () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-teleai-store-"));
  const env = { ...process.env, MAGPIE_TELEAI_DATA: dir };
  try {
    const a = upsertAccount({ token: "t1", key: "k1" }, env);
    const b = upsertAccount({ token: "t2", key: "k2" }, env);
    saveStore(loadStore(env), env);
    const store = loadStore(env);
    assert.ok(store.accounts.k1 && store.accounts.k2);
    assert.equal(store.current, "k2");
    assert.equal(a.key, "k1");
    assert.equal(b.key, "k2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
