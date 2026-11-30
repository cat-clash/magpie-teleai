// src/auth.mjs — API Key 登录与批量导入。
//
// 天翼AI 开放平台的 Key 在 console 里创建（PORTAL_URL），形态是长串不透明字符，
// 没有固定前缀，所以只做「非空 + 无空格 + 合理长度」的粗校验，真伪交给上游判定：
//   · GET /v1/models 200 → 有效，顺便把模型数量报给用户
//   · 401 + code 10011022 → Key 无效
//   · 401 + code 10011021 → 我们没把 Key 带上（插件 bug，不该出现）

import { INFER_BASE, MODELS_URL } from "./config.mjs";
import { apiFetch, redact } from "./http.mjs";
import { parseUpstreamError, TELEAI_CODE } from "./errors.mjs";

export function looksApiKey(value) {
  const s = String(value ?? "").trim();
  if (s.length < 8 || s.length > 512) return false;
  if (/\s/.test(s)) return false;
  return true;
}

export function keyFingerprint(value) {
  const s = String(value ?? "");
  if (!s) return "";
  return `${s.slice(0, 4)}***${s.slice(-4)}`;
}

export function accountIdOf(apiKey) {
  const fp = keyFingerprint(apiKey);
  return fp ? `key-${fp.replace(/\*/g, "x")}` : "";
}

/**
 * 校验一把 Key：拉 /v1/models。
 * @returns {Promise<{ok:true, modelCount:number} | {ok:false, error:string, signIn?:string}>}
 */
export async function verifyApiKey({ apiKey, inferBase = INFER_BASE, signal, fetchImpl }) {
  if (!looksApiKey(apiKey)) return { ok: false, error: "Key 看起来不像有效的 API Key（长度或字符不合法）" };
  const base = String(inferBase || INFER_BASE).replace(/\/+$/, "");
  const url = base === String(INFER_BASE).replace(/\/+$/, "") ? MODELS_URL : `${base}/models`;
  let response;
  try {
    response = await apiFetch(url, { method: "GET", headers: { authorization: `Bearer ${apiKey}` }, timeoutMs: 20_000, signal, fetchImpl });
  } catch (e) {
    return { ok: false, error: `连不上天翼AI：${redact(String(e?.message || e)).slice(0, 160)}` };
  }
  if (response.ok) {
    let count = 0;
    try {
      const json = await response.json();
      const list = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
      count = list.length;
    } catch {
      count = 0;
    }
    return { ok: true, modelCount: count };
  }
  let text = "";
  try {
    text = await response.text();
  } catch {
    text = "";
  }
  const info = parseUpstreamError(response.status, text, response.headers);
  if (response.status === 401 || response.status === 403) {
    if (info.code === TELEAI_CODE.KEY_EMPTY) return { ok: false, error: "插件没能把 Key 附到请求上（10011021），请重新登录", signIn: "expired" };
    return { ok: false, error: `Key 无效或已失效：${info.message || `HTTP ${response.status}`}`, signIn: "expired" };
  }
  return { ok: false, error: `校验失败（HTTP ${response.status}）：${info.message || "上游没给原因"}` };
}

/**
 * magpie 的登录方法 authorize 返回值契约（BUG #3：必须是顶层 key）。
 * @returns {{type:"success", key:string, provider:string, accountId:string, metadata:object} | {type:"failed", error:string}}
 */
export async function keyOnlyLogin(inputs = {}, ctx = {}) {
  const apiKey = String(inputs.apiKey || inputs.key || inputs.password || "").trim();
  const provider = ctx.provider || "teleai";
  if (!apiKey) return { type: "failed", error: "没有拿到 API Key" };
  const check = await verifyApiKey({ apiKey, inferBase: ctx.inferBase, signal: ctx.signal, fetchImpl: ctx.fetchImpl });
  if (!check.ok) return { type: "failed", error: check.error };
  return {
    type: "success",
    key: apiKey,
    provider,
    accountId: accountIdOf(apiKey),
    metadata: {
      apiKey,
      keyLabel: String(inputs.keyLabel || inputs.label || "").slice(0, 40),
      modelCount: check.modelCount,
      verifiedAt: new Date().toISOString(),
      portal: "https://console.teleai.com.cn/model-service-web/system-management/api-key",
    },
  };
}

/**
 * 批量导入解析：每行一把 Key（容忍 `label<TAB>key`、`key # 备注`、JSON 数组/对象）。
 * @returns {{entries:Array<{apiKey:string,label:string}>, errors:Array<{line:number,reason:string}>}}
 */
export function parseCredentialBlob(text, { max = 200 } = {}) {
  const entries = [];
  const errors = [];
  const raw = String(text || "").trim();
  if (!raw) return { entries, errors };

  // 整段 JSON
  if (/^[[{]/.test(raw)) {
    try {
      const parsed = JSON.parse(raw);
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.keys) ? parsed.keys : [parsed];
      for (const item of arr) {
        const apiKey = String(item?.apiKey || item?.key || item?.token || "").trim();
        const label = String(item?.label || item?.email || item?.name || "").slice(0, 40);
        if (looksApiKey(apiKey)) entries.push({ apiKey, label });
        else errors.push({ line: 0, reason: `JSON 条目缺少有效 key：${redact(JSON.stringify(item)).slice(0, 80)}` });
      }
      return dedupe(entries, errors).slice(0, max) && { entries: dedupe(entries, errors).slice(0, max), errors };
    } catch {
      errors.push({ line: 0, reason: "整段像 JSON 但解析失败，按逐行解析" });
    }
  }

  const lines = raw.split(/\r?\n/);
  lines.forEach((line, index) => {
    const n = index + 1;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) return;
    // label<TAB>key / label,key / key # 备注
    let label = "";
    let candidate = trimmed;
    if (trimmed.includes("\t")) {
      const [a, b] = trimmed.split("\t");
      label = a.trim();
      candidate = (b || "").trim();
    } else if (trimmed.includes(",")) {
      const [a, b] = trimmed.split(",");
      label = a.trim();
      candidate = (b || "").trim();
    } else if (trimmed.includes("#")) {
      const [a, b] = trimmed.split("#");
      candidate = a.trim();
      label = (b || "").trim();
    }
    if (/\s/.test(candidate)) {
      // 可能是 "Bearer xxx" 或带空格的脏行
      const m = candidate.match(/Bearer\s+(\S+)/i);
      if (m) candidate = m[1];
    }
    if (!looksApiKey(candidate)) {
      errors.push({ line: n, reason: `第 ${n} 行不是合法 Key（长度或字符不合法）` });
      return;
    }
    entries.push({ apiKey: candidate, label: label.slice(0, 40) });
  });
  const unique = dedupe(entries, errors);
  return { entries: unique.slice(0, max), errors };
}

function dedupe(entries) {
  const seen = new Set();
  const out = [];
  for (const e of entries) {
    if (seen.has(e.apiKey)) continue;
    seen.add(e.apiKey);
    out.push(e);
  }
  return out;
}

export function isValidProviderId(id) {
  return /^[a-z0-9][a-z0-9-]{0,39}$/.test(String(id || ""));
}
