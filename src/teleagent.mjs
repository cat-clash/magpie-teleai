// src/teleagent.mjs — teleagent-web provider：网页/桌面登录态 → OpenAI 兼容聊天。
//
// 这一层把三个参考仓库的强项拼在一起：
//   · 免客户端登录态 + 确定性 deviceId（goodtome/magpie-teleagent-login）
//   · 桌面端 device-meta 原值优先（cuddlesgiggles/teleagent-auth、anbulang/opencode-teleagent-auth）
//   · 两步 HMAC 签名 + 头组不混用 + 思考档位削档（三家一致，已知答案向量可验）
//   · 出站闸（窗口/并发/节奏）+ 熔断 + 退避重试（本插件自己的 teleai 侧同款）
//
// 上游事实（三仓库一致，2026-11/12 实测）：
//   base    https://agent.teleai.com.cn/superCowork/sapi/api/v1
//   chat    POST /superCowork/sapi/api/v1/chat/completions（签名用含前缀的 pathname + query）
//   模型    只认 chat-pro / chat-flagship / chat-flash / chat-lite / chat-nano；
//           目录外 id 上游会"静默回落"到别的模型回答 → 必须本地 404 拦掉
//   必需头  Authorization: Bearer <中继 key>（缺 → 40105 疑似攻击）+ X-Token + 六个 X-Superagent-*
//   头组    聊天组（x-superagent-*）与网关组（x-timestamp/x-nonce/x-os-type）不能混用

import { jwtThirdSegment, signRequest, signedHeaders, uuidV4 } from "./sign.mjs";
import { errorText } from "./http.mjs";
import { jsonResponse } from "./http.mjs";

export const T_BASE = "https://agent.teleai.com.cn";
export const T_CHAT_PATH = "/superCowork/sapi/api/v1/chat/completions";
export const T_PORTAL = "https://agent.teleai.com.cn/meter/super-agent/user/portal";
export const T_LOGIN = "https://agent.teleai.com.cn/meter/teleagent-login/middle?redirect_url=https%3A%2F%2Fagent.teleai.com.cn%2Fteleagent";
export const T_REFRESH_PATH = "/superCowork/sapi/cowork/auth/token-refresh";
export const T_APP_VERSION = "3.0.1";
export const T_UA = "super-agent/1.0";

/** 5 个模型的真实能力（上下文/输出上限**不要**统一成同一个值，lite/nano 是 16384）。 */
export const TELEAGENT_MODELS = {
  "chat-pro": { name: "智能 · x0.6", context: 400_000, output: 65_536, image: true, multiplier: 0.6 },
  "chat-flagship": { name: "旗舰 · x1.0", context: 400_000, output: 65_536, image: false, multiplier: 1.0 },
  "chat-flash": { name: "极速 · x0.2", context: 400_000, output: 65_536, image: true, multiplier: 0.2 },
  "chat-lite": { name: "轻量 · x0.5", context: 100_000, output: 16_384, image: false, multiplier: 0.5 },
  "chat-nano": { name: "轻速 · x0.1", context: 100_000, output: 16_384, image: false, multiplier: 0.1 },
};

export const TELEAGENT_MODEL_IDS = Object.keys(TELEAGENT_MODELS);

export function teleagentModelTable() {
  const table = {};
  for (const [id, m] of Object.entries(TELEAGENT_MODELS)) {
    table[id] = {
      name: m.name,
      limit: { context: m.context, output: m.output },
      reasoning: true,
      tool_call: true,
      modalities: { input: m.image ? ["text", "image"] : ["text"], output: ["text"] },
      attachment: m.image,
    };
  }
  return table;
}

/** 上游只认 low/high/max，且拒绝一切「关闭思考」的写法。 */
export function normalizeEffort(body) {
  const changes = [];
  const keys = ["reasoning_effort", "reasoning", "thinking", "enable_thinking"];
  for (const key of keys) {
    if (!(key in body)) continue;
    const raw = body[key];
    const value = typeof raw === "object" && raw ? raw.effort ?? raw.level ?? "" : String(raw ?? "");
    const v = String(value).toLowerCase();
    if (["minimal", "lowest", "min"].includes(v)) {
      body[key] = typeof raw === "object" ? { ...raw, effort: "low" } : "low";
      changes.push(`${key}:${v}→low`);
    } else if (["xhigh", "high-ish", "highest", "max"].includes(v)) {
      body[key] = typeof raw === "object" ? { ...raw, effort: "high" } : "high";
      changes.push(`${key}:${v}→high`);
    } else if (["off", "none", "disabled", "false", "no", "0", "enable_thinking"].includes(v) || raw === false) {
      delete body[key];
      changes.push(`${key}:删（上游不支持关闭思考）`);
    }
    // 注意：medium / normal 原样保留。2026-12-02 实测「medium 被改写成 high」会把
    // 首字延迟放大（chat-flagship 1817ms 且 96 token 内无正文），是纯负面映射。
  }
  return changes;
}

/**
 * 准备请求体：模型白名单 + 思考档位削档 + messages 非空。
 * @returns {{ok:true, body:string, model:string, changes:string[]} | {ok:false, status:number, error:object}}
 */
export function prepareChatBody(rawBody, { defaultEffort = "" } = {}) {
  let parsed;
  try {
    parsed = typeof rawBody === "string" ? JSON.parse(rawBody) : rawBody;
  } catch {
    return { ok: false, status: 400, error: { message: "请求体不是合法 JSON", type: "invalid_request_error", code: "invalid_json" } };
  }
  const model = String(parsed?.model || "");
  const short = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  if (!TELEAGENT_MODELS[short]) {
    return {
      ok: false,
      status: 404,
      error: {
        message: `TeleAgent 只有 5 个模型：${TELEAGENT_MODEL_IDS.join(" / ")}。目录外的 id 上游会静默回落到别的模型，所以这里直接拦掉。`,
        type: "not_available_error",
        code: "model_not_found",
      },
    };
  }
  const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
  if (!messages.length) {
    return { ok: false, status: 400, error: { message: "messages 不能为空", type: "invalid_request_error", code: "messages_required" } };
  }
  const changes = normalizeEffort(parsed);
  applyDefaultEffort(parsed, defaultEffort, changes);
  parsed.model = short;
  if (parsed?.stream === undefined) parsed.stream = true;
  return { ok: true, body: JSON.stringify(parsed), model: short, changes };
}

/**
 * 客户端没指定思考档时补一个默认档。
 *
 * 为什么要有：天翼 5 个模型默认都会先吐 reasoning，实测 `reasoning_effort: low`
 * 把首字延迟砍半（chat-pro 974→665ms、chat-flagship 1817→812ms、chat-lite 1607→756ms），
 * 而 `chat-flagship` 默认档在 96 token 内**只有 reasoning、没有正文**（用户看到的就是
 * 「很久不出字」）。默认档可配置，空串表示不干预。
 */
export function applyDefaultEffort(body, effort, changes = []) {
  const want = String(effort || "").toLowerCase();
  if (!want) return changes;
  const keys = ["reasoning_effort", "reasoning", "thinking", "enable_thinking"];
  if (keys.some((k) => k in body)) return changes;
  body.reasoning_effort = want;
  changes.push(`reasoning_effort:补默认(${want})`);
  return changes;
}

// ---- 错误码字典（三仓库实测一致） -------------------------------------------
export const TELEAGENT_ERRORS = {
  "4001": { class: "account", status: 401, signIn: "expired", hint: "门户 token 挑错了类型或已失效，请重新登录" },
  "40101": { class: "protocol", status: 500, signIn: "kept", hint: "缺少签名头组（40101）：插件需要更新" },
  "40103": { class: "protocol", status: 500, signIn: "kept", hint: "时间戳用了毫秒（40103）：插件需要更新" },
  "40104": { class: "protocol", status: 500, signIn: "kept", hint: "签名无效（40104）：token 是好的，是签名串不对，别反复重试" },
  "40105": { class: "protocol", status: 500, signIn: "kept", hint: "上游判「疑似攻击请求」（40105）：中继 key 缺失或版本头不对，与账号无关" },
  "40108": { class: "account", status: 401, signIn: "expired", hint: "token 无效（40108）：多半存成了门户 token，请用浏览器登录重取" },
  "40109": { class: "account", status: 429, signIn: "kept", retryAfter: 3600, hint: "账号被上游封禁（40109）：模型通道不可用，积分仍可读" },
  "40110": { class: "account", status: 429, signIn: "kept", retryAfter: 1800, hint: "账号已停用（40110）" },
  "40112": { class: "account", status: 401, signIn: "expired", hint: "续期终止（40112）：必须重新登录" },
  "40113": { class: "account", status: 401, signIn: "expired", hint: "续期终止（40113）：必须重新登录" },
  "40114": { class: "account", status: 401, signIn: "expired", hint: "续期终止（40114）：必须重新登录" },
  "40115": { class: "account", status: 401, signIn: "expired", hint: "续期终止（40115）：必须重新登录" },
  "40116": { class: "account", status: 401, signIn: "expired", hint: "续期终止（40116）：必须重新登录" },
  "402": { class: "account", status: 429, signIn: "kept", retryAfter: 600, hint: "积分不足（402）：签到或换低倍率模型" },
  "4029": { class: "account", status: 429, signIn: "kept", retryAfter: 600, hint: "积分不足（4029）" },
  "40301": { class: "protocol", status: 500, signIn: "kept", hint: "客户端版本过低（40301）：补齐版本头" },
  "413": { class: "request", status: 413, signIn: "kept", hint: "请求体过大（413）：减少工具或附件，不是账号问题" },
  "1210": { class: "request", status: 400, signIn: "kept", hint: "参数/内容类型不支持（1210）：发图请用 chat-pro / chat-flash" },
  "5014": { class: "account", status: 401, signIn: "expired", hint: "中继层判 token 失效（5014）" },
};

/** 从错误体里挖出业务码（三种形状都要认）。 */
export function teleagentErrorCode(status, text) {
  const raw = String(text || "");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  const candidates = [
    parsed?.code,
    parsed?.error?.code,
    parsed?.err_type,
    parsed?.data?.code,
    parsed?.errorCode,
  ];
  for (const c of candidates) {
    const s = String(c ?? "").trim();
    if (s && TELEAGENT_ERRORS[s]) return s;
  }
  for (const code of Object.keys(TELEAGENT_ERRORS)) {
    if (new RegExp(`\\b${code}\\b`).test(raw)) return code;
  }
  return String(candidates.find((c) => c !== undefined && c !== null && String(c).trim()) ?? status);
}

/**
 * 分档：账号级 → 让宿主换号；协议级 → 插件自己的问题（别污染账号）；请求级 → 原样给用户。
 * @returns {{pass:true, signIn?:string, class:string} | {pass:false, status, body, headers, signIn?, class}}
 */
export function classifyTeleagent(status, text, { retryAfterCap = 900 } = {}) {
  const code = teleagentErrorCode(status, text);
  const rule = TELEAGENT_ERRORS[code];
  const clip = String(text || "").replace(/\s+/g, " ").slice(0, 240);

  if (rule) {
    if (rule.class === "protocol") {
      return {
        pass: false,
        class: "protocol",
        status: rule.status,
        signIn: rule.signIn,
        body: { error: { message: `${rule.hint}。原始错误：${clip}`, type: "magpie_error", code } },
        headers: {},
      };
    }
    if (rule.class === "account") {
      const retry = Math.min(retryAfterCap, Math.max(5, Number(rule.retryAfter) || 60));
      return {
        pass: false,
        class: "account",
        status: rule.status,
        signIn: rule.signIn,
        body: { error: { message: `${rule.hint}。原始错误：${clip}`, type: rule.status === 429 ? "rate_limit_error" : "authentication_error", code } },
        headers: rule.retryAfter ? { "retry-after": String(retry), "x-magpie-retry-after": String(retry) } : {},
      };
    }
    return {
      pass: false,
      class: "request",
      status: rule.status,
      signIn: rule.signIn,
      body: { error: { message: `${rule.hint}。原始错误：${clip}`, type: "invalid_request_error", code } },
      headers: {},
    };
  }

  if (status === 401) return { pass: true, signIn: "expired", class: "account" };
  if (status === 429) {
    const retry = 60;
    return {
      pass: false,
      class: "account",
      status: 429,
      body: { error: { message: `TeleAgent 限流，${retry} 秒后再试（别循环发）。原始错误：${clip}`, type: "rate_limit_error", code: "rate_limited" } },
      headers: { "retry-after": String(retry), "x-magpie-retry-after": String(retry) },
    };
  }
  if (status === 404 || /model.*(not found|不存在)|模型不存在/i.test(clip)) {
    return {
      pass: false,
      class: "model",
      status: 404,
      signIn: "kept",
      body: { error: { message: `上游没有这个模型：${clip}`, type: "not_available_error", code: "model_not_found" } },
      headers: {},
    };
  }
  if (status >= 500) {
    return {
      pass: false,
      class: "upstream",
      status,
      body: { error: { message: `TeleAgent 上游故障（HTTP ${status}）：${clip}`, type: "api_error", code: "upstream_error" } },
      headers: { "retry-after": "30" },
    };
  }
  return { pass: true, class: "request" };
}

/**
 * 组装一次聊天请求（签名 + 头组）。
 * @returns {{url:string, headers:Record<string,string>, body:string}}
 */
export function buildChatRequest({ body, token, apiKey, deviceId, installId, appVersion = T_APP_VERSION, sessionId, messageId, nowMs }) {
  const sign = signRequest({ token, installId, path: T_CHAT_PATH, method: "POST", body, appVersion, nowMs, nonce: () => uuidV4() });
  const headers = signedHeaders({
    token,
    installId,
    deviceId,
    apiKey,
    sign,
    appVersion,
    messageId,
    sessionId,
    extra: {
      "user-agent": T_UA,
      "x-route-target": "ops-gateway",
      "x-teleai-run-unit-type": "agent_loop",
      "x-teleai-root-session-id": String(sessionId || sign.nonce),
      "x-teleai-upstream-request-id": uuidV4(),
      "x-request-id": uuidV4(),
      "cache-control": "no-cache",
    },
  });
  return { url: `${T_BASE}${T_CHAT_PATH}`, headers, body };
}

export function hasSharedToken(token) {
  return Boolean(jwtThirdSegment(token));
}

export { errorText };
