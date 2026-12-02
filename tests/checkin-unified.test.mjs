import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { TeleAIPlugin } from "../index.mjs";
import { saveStore } from "../src/credentials.mjs";

const portalJwt = () => {
  const enc = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${enc({ alg: "none" })}.${enc({ exp: 4102444800, accountId: "test-account" })}.test-signature`;
};

function isolatedStore(t) {
  const dir = mkdtempSync(join(tmpdir(), "teleai-checkin-"));
  const old = process.env.TELEAGENT_PLUGIN_DATA;
  process.env.TELEAGENT_PLUGIN_DATA = dir;
  t.after(() => {
    if (old === undefined) delete process.env.TELEAGENT_PLUGIN_DATA;
    else process.env.TELEAGENT_PLUGIN_DATA = old;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("统一签到：开放平台 Key 账号复用本地网页 token", async (t) => {
  const dir = isolatedStore(t);
  const token = portalJwt();
  saveStore({ version: 1, current: "web", accounts: { web: { token, portalToken: token, accountId: "test-account" } } });

  const original = globalThis.fetch;
  let taskReads = 0;
  globalThis.fetch = async (url) => {
    const path = String(url);
    if (path.includes("checkDayTask")) {
      taskReads += 1;
      return new Response(JSON.stringify({ data: { daily_task: { visible: true, daily_claimable_points: 100, claimed_today: taskReads > 1 } } }), { status: 200 });
    }
    if (path.includes("checkTask")) return new Response(JSON.stringify({ data: {} }), { status: 200 });
    throw new Error(`unexpected URL: ${path}`);
  };
  t.after(() => { globalThis.fetch = original; });

  const plugin = await TeleAIPlugin({}, {});
  const result = await plugin.auth.checkin(async () => ({ type: "api", key: "sk-platform-only", accountId: "key-account" }));
  assert.equal(result.outcome, "claimed");
  assert.equal(result.credit, 100);
  assert.equal(taskReads, 2, "领取后必须复查签到状态");
});

test("统一签到：API Key 且没有网页 token 时 ineligible，不发门户请求", async (t) => {
  isolatedStore(t);
  const original = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => { called = true; throw new Error("must not call portal"); };
  t.after(() => { globalThis.fetch = original; });

  const plugin = await TeleAIPlugin({}, {});
  const result = await plugin.auth.checkin(async () => ({ type: "api", key: "sk-platform-only" }));
  assert.equal(result.outcome, "ineligible");
  assert.equal(called, false);
});
