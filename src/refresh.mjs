// src/refresh.mjs — token 续期 + 登录态守卫。
//
// 续期端点（teleagent-login 实测，另两个仓库没有）：
//   POST https://agent.teleai.com.cn/superCowork/sapi/cowork/auth/token-refresh
//   头：X-Token / X-Timestamp(秒) / X-Nonce / X-App-Version / X-OS-Type / X-SuperAgent-Device-Id
//   空 body → data.{accessToken, expiresIn, absoluteExpiresAt}
//   终止码 40112–40116 或 HTTP 401 = 必须重登（别重试）
//
// 铁律：**续期失败不等于账号坏**。只有明确终止码才标 expired；网络抖动/5xx 保留旧 token 并 `kept`。

import { apiFetch, timeoutSignal } from "./http.mjs";
import { uuidV4 } from "./sign.mjs";
import { T_BASE, T_REFRESH_PATH, T_APP_VERSION, TELEAGENT_ERRORS } from "./teleagent.mjs";

const FATAL = new Set(["40112", "40113", "40114", "40115", "40116"]);

export function isFatalRefreshCode(code) {
  return FATAL.has(String(code ?? "").trim());
}

function osType() {
  const p = process.platform;
  if (p === "win32") return "Windows";
  if (p === "darwin") return "macOS";
  return "linux";
}

/**
 * @returns {{ok:true, token:string, expiresAt?:string, expiresIn?:number} | {ok:false, fatal:boolean, error:string}}
 */
export async function refreshToken({ token, deviceId, appVersion = T_APP_VERSION, signal, fetchImpl, nowMs = Date.now(), timeoutMs = 20_000 }) {
  if (!token) return { ok: false, fatal: true, error: "没有 token 可续期" };
  const headers = {
    "content-type": "application/json",
    "x-token": String(token),
    "x-timestamp": String(Math.floor(nowMs / 1000)),
    "x-nonce": uuidV4(),
    "x-app-version": String(appVersion || T_APP_VERSION),
    "x-os-type": osType(),
    ...(deviceId ? { "x-superagent-device-id": String(deviceId) } : {}),
    accept: "application/json",
  };
  let res;
  try {
    res = await apiFetch(`${T_BASE}${T_REFRESH_PATH}`, { method: "POST", headers, body: "", timeoutMs, signal, fetchImpl });
  } catch (e) {
    return { ok: false, fatal: false, error: `续期请求失败（网络）：${String(e?.message || e).slice(0, 160)}` };
  }
  const text = await res.text().catch(() => "");
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (!res.ok) {
    const code = String(json?.code ?? json?.error?.code ?? "");
    const hint = TELEAGENT_ERRORS[code]?.hint || String(json?.message || text).slice(0, 160);
    return { ok: false, fatal: res.status === 401 || isFatalRefreshCode(code), error: `续期被拒（HTTP ${res.status}${code ? ` / ${code}` : ""}）：${hint}` };
  }
  const data = json?.data ?? json ?? {};
  const next = String(data.accessToken || data.token || "");
  if (!next) return { ok: false, fatal: false, error: "续期返回里没有 accessToken（保留旧 token 继续用）" };
  const expiresIn = Number(data.expiresIn);
  const abs = data.absoluteExpiresAt;
  return {
    ok: true,
    token: next,
    ...(Number.isFinite(expiresIn) ? { expiresIn } : {}),
    ...(abs ? { expiresAt: typeof abs === "number" ? new Date(abs).toISOString() : String(abs) } : {}),
  };
}

export { timeoutSignal };
