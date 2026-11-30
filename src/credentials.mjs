// src/credentials.mjs — 账号库与凭据解析（teleagent-web provider）。
//
// 存什么：只存 token 与派生身份，不存任何上游 key。
// 存哪：$TELEAGENT_PLUGIN_DATA / $MAGPIE_DATA_HOME / $XDG_DATA_HOME / ~/.local/share 下的
//       magpie-teleai/accounts.json —— **不碰 ~/.config/magpie**（AGENTS 第 0 条）。
//
// 两个 token 必须分清（挑反了：聊天 40108、门户 4001）：
//   · sso    : payload.tokenType === "uc_auth_token_ty"，聊天网关认这个（父域 cookie）
//   · portal : 有 exp/userInfo、无 tokenType，只给积分门户用（子域 cookie）
//
// 中继 key（Authorization: Bearer <key>，缺了上游判 40105「疑似攻击请求」）四级解析：
//   插件选项 apiKey → env TELEAGENT_API_KEY → 桌面端 TeleAgent.jsonc → env TELEAGENT_RELAY_KEY

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";

import { decodeJwtPayload } from "./sign.mjs";

export const STORE_VERSION = 1;
export const FILE_NAME = "accounts.json";

export function dataDir(env = process.env) {
  const explicit = env.TELEAGENT_PLUGIN_DATA || env.MAGPIE_TELEAI_DATA;
  if (explicit) return explicit;
  if (env.MAGPIE_DATA_HOME) return join(env.MAGPIE_DATA_HOME, "magpie-teleai");
  if (env.XDG_DATA_HOME) return join(env.XDG_DATA_HOME, "magpie-teleai");
  return join(homedir(), ".local", "share", "magpie-teleai");
}

export function storePath(env = process.env) {
  return join(dataDir(env), FILE_NAME);
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

export function loadStore(env = process.env) {
  const data = readJson(storePath(env));
  if (!data || typeof data !== "object") return { version: STORE_VERSION, current: "", accounts: {} };
  return {
    version: STORE_VERSION,
    current: typeof data.current === "string" ? data.current : "",
    accounts: data.accounts && typeof data.accounts === "object" ? data.accounts : {},
  };
}

export function saveStore(store, env = process.env) {
  const file = storePath(env);
  try {
    mkdirSync(dirname(file), { recursive: true });
  } catch {
    /* 已存在 */
  }
  writeFileSync(file, JSON.stringify(store, null, 2), "utf8");
  return file;
}

export function upsertAccount(entry, env = process.env) {
  const store = loadStore(env);
  const key = entry.key || tokenFingerprint(entry.token);
  store.accounts[key] = { ...(store.accounts[key] || {}), ...entry, key, savedAt: new Date().toISOString() };
  store.current = key;
  saveStore(store, env);
  return store.accounts[key];
}

export function removeAccount(key, env = process.env) {
  const store = loadStore(env);
  if (!store.accounts[key]) return false;
  delete store.accounts[key];
  if (store.current === key) store.current = Object.keys(store.accounts)[0] || "";
  saveStore(store, env);
  return true;
}

export function currentAccount(env = process.env) {
  const store = loadStore(env);
  return store.current ? store.accounts[store.current] : undefined;
}

export function tokenFingerprint(token) {
  const s = String(token || "");
  if (!s) return "";
  return `tok_${createHash("sha256").update(s).digest("hex").slice(0, 12)}`;
}

/** 去掉上游偶尔带的 `tenant:` 前缀。 */
export function stripTenant(token) {
  const s = String(token || "").trim();
  const at = s.indexOf(":");
  if (at > 0 && at < 40 && !s.slice(0, at).includes(".")) return s.slice(at + 1).trim();
  return s;
}

/**
 * 判定 token 类型。承认裸 JWT 与 `tenant:JWT` 两种输入。
 * @returns {{ok:true, token, kind:"sso"|"portal"|"unknown", accountId, accountName, expiresAt?, key} |
 *           {ok:false, error:string}}
 */
export function parseToken(raw) {
  const cleaned = stripTenant(raw);
  if (!cleaned) return { ok: false, error: "没有拿到 token" };
  if (cleaned.split(".").length !== 3) {
    return { ok: false, error: "不是三段式 JWT：请复制 Cookie 里 operationToken / x-token 的完整值" };
  }
  const payload = decodeJwtPayload(cleaned) || {};
  const kind = payload.tokenType === "uc_auth_token_ty" ? "sso" : payload.exp || payload.userInfo ? "portal" : "unknown";
  const accountId = String(
    payload["x-aicloud-account-id"] || payload["x-aicloud-user-id"] || payload.accountId || payload.uid || payload.userId || "",
  );
  const accountName = String(payload["x-aicloud-account-name"] || payload.accountName || payload.name || payload.email || "");
  const exp = Number(payload.exp);
  return {
    ok: true,
    token: cleaned,
    kind,
    accountId: accountId || tokenFingerprint(cleaned),
    accountName,
    key: tokenFingerprint(cleaned),
    ...(Number.isFinite(exp) ? { expiresAt: new Date(exp * 1000).toISOString() } : {}),
  };
}

/** 从多个候选里挑聊天用的 SSO token（挑反了聊天必 40108）。 */
export function pickSsoToken(candidates) {
  const list = Array.isArray(candidates) ? candidates : [candidates];
  const parsed = [];
  for (const raw of list) {
    const p = parseToken(raw);
    if (p.ok) parsed.push(p);
  }
  return parsed.find((p) => p.kind === "sso") || parsed.find((p) => p.kind === "unknown") || parsed[0];
}

/**
 * 中继 key 第 2-4 级解析。返回 { apiKey, source }（source 只用于诊断，绝不打印 key）。
 * 第 1 级（插件选项 apiKey）由调用方优先判断。
 */
export function resolveRelayKey(env = process.env) {
  const fromEnv = String(env.TELEAGENT_API_KEY || "").trim();
  if (fromEnv) return { apiKey: fromEnv, source: "env:TELEAGENT_API_KEY" };
  const fromDesktop = readDesktopApiKey(env);
  if (fromDesktop) return { apiKey: fromDesktop, source: "desktop:TeleAgent.jsonc" };
  const builtin = String(env.TELEAGENT_RELAY_KEY || "").trim();
  if (builtin) return { apiKey: builtin, source: "env:TELEAGENT_RELAY_KEY" };
  return { apiKey: "", source: "none" };
}

/** 桌面端配置里的中继 key（装了客户端就白拿，免用户手填）。 */
export function readDesktopApiKey(env = process.env) {
  const home = env.USERPROFILE || env.HOME || homedir();
  const bases = [join(home, ".config", "TeleAgent", "users"), join(home, "AppData", "Roaming", "TeleAgent", "users")];
  for (const base of bases) {
    if (!existsSync(base)) continue;
    let dirs = [];
    try {
      dirs = readdirSync(base);
    } catch {
      continue;
    }
    for (const dir of dirs) {
      const file = join(base, dir, "TeleAgent.jsonc");
      if (!existsSync(file)) continue;
      try {
        const m = readFileSync(file, "utf8").match(/"apiKey"\s*:\s*"([A-Za-z0-9_-]{8,128})"/);
        if (m) return m[1];
      } catch {
        /* 忽略 */
      }
    }
  }
  return "";
}

/** 桌面端设备指纹（有就用原值，同设备风控最稳）。 */
export function readDesktopDeviceMeta(env = process.env) {
  const home = env.USERPROFILE || env.HOME || homedir();
  const candidates = [
    join(home, ".local", "share", "TeleAgent", "app-auth", "device-meta.json"),
    join(home, "AppData", "Roaming", "TeleAgent", "app-auth", "device-meta.json"),
  ];
  for (const file of candidates) {
    const data = readJson(file);
    if (data && typeof data === "object" && (data.deviceId || data.installId)) {
      return { deviceId: String(data.deviceId || ""), installId: String(data.installId || "") };
    }
  }
  return undefined;
}
