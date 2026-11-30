// src/config.mjs — 常量与选项收口（唯一真源：DEFAULTS + CLAMP）。
//
// 上游事实（2026-12-01 实测，api-maas.teleai.com.cn）：
//   · 推理 Base：https://api-maas.teleai.com.cn/v1（OpenAI 兼容 chat/completions）
//   · 无 Key 时 401，错误体是**非 OpenAI 形状**（EOP 网关信封）：
//     {"path":"/aipaas/lm/api/plan/v1/models","code":"10011021","method":"GET","success":false,
//      "errorType":"REQUEST_REJECTED","requestId":"…","httpStatus":401,"message":"协议入口 API Key 不能为空"}
//     响应头同时带 X-Error-Code / X-Error-Message / Trace-Id / X-Eop-Request-Id
//   · 10011021 = Key 为空（插件自身问题，不能污染账号）
//     10011022 = Key 无效（账号级，标 expired 让宿主换号）
//   · 限流/额度的错误码未公开文档 → 本插件对 message 文本做兜底匹配，并把
//     「上游没给 retry-after」补成插件自己的退避（与 KNOWN_ISSUES BUG #1 的教训一致：
//     永远不要把天级的 rest 交给宿主）。

export const PROVIDER = "teleai";
export const PROVIDER_NAME = "TeleAI 天翼AI 开放平台";
export const VERSION = "0.2.0";
export const SDK = "@ai-sdk/openai-compatible";

export const INFER_BASE = "https://api-maas.teleai.com.cn/v1";
export const MODELS_URL = `${INFER_BASE}/models`;
export const CHAT_PATH = "/chat/completions";
export const PORTAL_URL = "https://console.teleai.com.cn/model-service-web/system-management/api-key";
export const DOCS_URL = "https://www.teleai.com.cn/docOverview";
export const USER_AGENT = `magpie-teleai/${VERSION}`;

/** 聊天超时：TeleChat 438B 首 token 可能很慢，给足 5 分钟。 */
export const CHAT_TIMEOUT_MS = 300_000;
export const REQUEST_LOG_CAP = 60;

/** provider id 合法性（magpie 侧会拼成 <provider>/<model>）。 */
export const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * 静态模型表：来自官方文档与社区实测的模型 id。
 * 在线 /v1/models 能拉到就用在线表覆盖（条目字段仍以本表为兜底）。
 *
 * 2026-12-01 对照 console.teleai.com.cn「开通管理」文本模型页实拍（免费额度各 100M tokens）：
 *   Xing4.1-Preview     100 RPM  输入 0.0003 元/千 tokens
 *   Xing4.0-29B-A4B      5 QPS   输入 0.0015 元/千 tokens
 *   Xing4.0-29B-Intent   5 QPS   输入 0.0015 元/千 tokens
 *   TeleChat3-438B-A24B  5 QPS   输入 0.0020 元/千 tokens
 */
export const STATIC_MODELS = {
  "Xing4.1-Preview": {
    name: "星辰 Xing4.1 Preview",
    limit: { context: 262_144, output: 32_768 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text"], output: ["text"] },
    cost: { input: 0.0003, output: 0.0003 },
  },
  "Xing4.0-29B-A4B": {
    name: "星辰 Xing4.0 29B A4B",
    limit: { context: 262_144, output: 32_768 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text"], output: ["text"] },
    cost: { input: 0.0015, output: 0.0015 },
  },
  "Xing4.0-29B-Intent": {
    name: "星辰 Xing4.0 29B Intent",
    limit: { context: 262_144, output: 32_768 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text"], output: ["text"] },
    cost: { input: 0.0015, output: 0.0015 },
  },
  "TeleChat3-438B-A24B": {
    name: "TeleChat3 438B A24B",
    limit: { context: 262_144, output: 32_768 },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text"], output: ["text"] },
    cost: { input: 0.002, output: 0.002 },
  },
};

export const DEFAULTS = {
  providerId: PROVIDER,
  inferBase: INFER_BASE,
  // 宿主侧账号并发（magpie 的 maxConcurrency）
  maxConcurrency: 4,
  // 单 Key 在飞请求上限：插件自己再压一道，避免宿主并发直接打满上游
  maxInFlight: 2,
  // 三道出站闸：请求/分钟、token/分钟、token/日（0 = 关闭该维度）
  rpm: 30,
  tpm: 60_000,
  tpd: 0,
  // 节奏闸：相邻两次出站的最小间隔 + 抖动（0 = 关）
  pacingMinMs: 250,
  pacingJitterMs: 150,
  // 退避重试：瞬时失败（429/5xx/传输层）同账号重试次数与基线
  retryMax: 2,
  retryBaseMs: 800,
  busyRetryBaseMs: 4_000,
  retryOnNetworkError: true,
  // 交给宿主的 retry-after 上限（秒）。宿主对超长 rest 的处理有踩坑史（BUG #1），
  // 这里自己夹死：最多 15 分钟，让宿主去做换号而不是锁号。
  retryAfterCap: 900,
  // 熔断：连续账号级失败到阈值即本地冷却（不再浪费上游往返）
  breakerThreshold: 5,
  breakerCooldownMs: 120_000,
  // 模型列表
  liveModelList: true,
  modelListTtlMs: 3_600_000,
  usageCacheMs: 30_000,
  keyLabel: "",
  priceInput: 0,
  priceOutput: 0,
};

export const CLAMP = {
  providerIdPrefix: 40,
  maxConcurrency: [1, 1000],
  maxInFlight: [1, 100],
  rpm: [0, 100_000],
  tpm: [0, 100_000_000],
  tpd: [0, 10_000_000_000],
  pacingMinMs: [0, 60_000],
  pacingJitterMs: [0, 60_000],
  retryMax: [0, 5],
  retryBaseMs: [0, 60_000],
  busyRetryBaseMs: [0, 120_000],
  retryAfterCap: [30, 3_600],
  breakerThreshold: [0, 100],
  breakerCooldownMs: [1_000, 28_800_000],
  modelListTtlMs: [60_000, 86_400_000],
  usageCacheMs: [5_000, 600_000],
  price: [0, 1_000_000],
};

/** 日界按 +08 算（电信开放平台的账期口径），写死偏移以摆脱运行环境时区。 */
export const CN_TZ_MS = 8 * 3_600_000;
export const DAY_MS = 86_400_000;
