// src/usage.mjs — 用量窗口：把插件自己的三道闸统计成 magpie 认的 windows。
//
// 设计原则：**不编造上游没给的数字**。天翼AI 开放平台没有公开的余额/用量查询端点
// （console 的用量页是前端自己算的），所以这里只报本地可量化的：
//   · 本分钟请求数 / 上限（rpm）
//   · 本分钟 token / 上限（tpm）
//   · 今日 token（tpd 设了才带分母）
//   · 熔断与重试状态（作为 note 说明为什么慢）
// 拿不到分母就只写 used，不写 limit —— 与 qiniu 插件同一口径。

import { nextDayStartMs } from "./limits.mjs";

export function usageError(message, { signIn, detail } = {}) {
  const out = { error: String(message || "查询用量失败") };
  if (signIn) out.signIn = signIn;
  if (detail) out.note = String(detail).slice(0, 240);
  return out;
}

export function hasAnyUsage(usage) {
  return Boolean(usage && (Array.isArray(usage.windows) ? usage.windows.length : false));
}

/**
 * @param {object} p
 * @param {object} p.account       { label, apiKey }
 * @param {object} p.snapshot      limiter.snapshot(key)
 * @param {object} p.limits        limiter.limits
 * @param {object} p.breaker       breaker.stats()
 * @param {number} [p.now]
 */
export function buildUsage({ account = {}, snapshot = {}, limits = {}, breaker = {}, now = Date.now() } = {}) {
  const windows = [];
  const rpm = Number(limits.rpm) || 0;
  const tpm = Number(limits.tpm) || 0;
  const tpd = Number(limits.tpd) || 0;

  windows.push({
    label: "本分钟请求",
    used: Number(snapshot.minuteRequests) || 0,
    ...(rpm > 0 ? { limit: rpm } : {}),
    unit: "requests",
    aside: false,
  });
  windows.push({
    label: "本分钟 tokens",
    used: Number(snapshot.minuteTokens) || 0,
    ...(tpm > 0 ? { limit: tpm } : {}),
    unit: "tokens",
    aside: false,
  });
  windows.push({
    label: "今日 tokens",
    used: Number(snapshot.dayTokens) || 0,
    ...(tpd > 0 ? { limit: tpd } : {}),
    unit: "tokens",
    aside: true,
  });

  const usage = {
    plan: "天翼AI 开放平台 · API Key",
    user: String(account.label || "").slice(0, 60) || undefined,
    windows,
    resets: { day: new Date(nextDayStartMs(now)).toISOString() },
    note: [],
  };

  const inFlight = Number(snapshot.inFlight) || 0;
  if (inFlight > 0) usage.note.push(`在飞 ${inFlight}`);
  const opened = Array.isArray(breaker?.buckets) ? breaker.buckets.filter((b) => Number(b.openFor) > 0) : [];
  if (opened.length) usage.note.push(`熔断中 ${opened.length} 个 Key`);
  if (!usage.note.length) delete usage.note;
  return usage;
}
