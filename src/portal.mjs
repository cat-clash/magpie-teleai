// src/portal.mjs — 积分门户（cookie 路由）+ 每日签到。
//
// 上游事实（三个参考仓库一致）：
//   base  https://agent.teleai.com.cn/meter/super-agent/user/portal
//   GET   /points/detail              → data.pointsBalance / data.groups[].active[]（totalQuota/usedQuota/balance/effectiveEnd）
//   GET   /companyStore/v2/checkDayTask → data.daily_task.{visible,daily_claimable_points,claimed_today,...}
//   GET   /companyStore/checkTask?type=daily_login → 领取（代码口径是 GET）
//   GET   /companyStore/userCenter     → plan_display_name / current_points_balance / max_concurrent_tasks / end_date
//
// 鉴权是**门户 cookie 那一套**（不签名）：X-Token: <门户 token> + userId + Cookie，UA 用浏览器口径。
// 铁律：
//   · 签到是唯一会改服务器状态的操作 → 默认关闭，且**先查 claimed_today**，已领就不碰领取接口；
//   · 领完复查一次，2xx 但复查未签 → 如实报 failed（不粉饰）；
//   · 门户报错永远 `kept`：积分读不到不代表模型通道坏了（实测封禁后门户仍可用）。

import { apiFetch } from "./http.mjs";

export const PORTAL_BASE = "https://agent.teleai.com.cn/meter/super-agent/user/portal";
const UA = "Mozilla/5.0 TeleAgent";
const REFERER = "https://agent.teleai.com.cn/teleagent-space";

function portalHeaders({ portalToken, accountId }) {
  const cookie = [`operToken=${portalToken}`, `operationToken=${portalToken}`].join("; ");
  return {
    "x-token": String(portalToken || ""),
    ...(accountId ? { userid: String(accountId) } : {}),
    cookie,
    referer: REFERER,
    "user-agent": UA,
    accept: "application/json",
  };
}

async function getJson(path, { portalToken, accountId, signal, fetchImpl, timeoutMs = 15_000 }) {
  const res = await apiFetch(`${PORTAL_BASE}${path}`, {
    method: "GET",
    headers: portalHeaders({ portalToken, accountId }),
    timeoutMs,
    signal,
    fetchImpl,
  });
  const text = await res.text().catch(() => "");
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (!res.ok) {
    throw Object.assign(new Error(`门户 HTTP ${res.status}：${String(text).slice(0, 160)}`), { status: res.status, code: json?.code });
  }
  return json;
}

/** 归一积分详情：没有可用的数字/窗口就返回 undefined（绝不编造）。 */
export function normalizePoints(json) {
  const data = json?.data ?? json;
  if (!data || typeof data !== "object") return undefined;
  const groups = Array.isArray(data.groups) ? data.groups : [];
  const windows = [];
  for (const g of groups) {
    const actives = Array.isArray(g?.active) ? g.active : [];
    for (const a of actives) {
      const total = Number(a?.totalQuota);
      const used = Number(a?.usedQuota);
      const balance = Number(a?.balance);
      windows.push({
        group: String(g?.typeName || g?.type || "积分"),
        total: Number.isFinite(total) ? total : undefined,
        used: Number.isFinite(used) ? used : undefined,
        balance: Number.isFinite(balance) ? balance : undefined,
        until: typeof a?.effectiveEnd === "string" ? a.effectiveEnd : undefined,
        planCode: typeof a?.planCode === "string" ? a.planCode : undefined,
        aggregated: a?.isAggregated === true,
      });
    }
  }
  const balance = Number(data.pointsBalance);
  const hasBalance = Number.isFinite(balance);
  if (!hasBalance && !windows.length) return undefined;
  return {
    balance: hasBalance ? balance : undefined,
    role: typeof data.userRole === "string" ? data.userRole : undefined,
    windows,
    expired: data.isExpired === true,
  };
}

export async function fetchPoints(opts) {
  const json = await getJson("/points/detail", opts);
  return normalizePoints(json);
}

export async function fetchDailyTask(opts) {
  const json = await getJson("/companyStore/v2/checkDayTask", opts);
  const d = json?.data?.daily_task ?? json?.data ?? {};
  return {
    visible: d.visible === true,
    claimable: Number(d.daily_claimable_points) || 0,
    claimedToday: d.claimed_today === true,
    totalClaimDays: Number(d.total_claim_days) || 0,
    totalClaimedPoints: Number(d.total_claimed_points) || 0,
    buttonText: typeof d.button_text === "string" ? d.button_text : "",
  };
}

export async function fetchUserCenter(opts) {
  const json = await getJson("/companyStore/userCenter", opts);
  const d = json?.data ?? {};
  return {
    planName: typeof d.plan_display_name === "string" ? d.plan_display_name : "",
    balance: Number.isFinite(Number(d.current_points_balance)) ? Number(d.current_points_balance) : undefined,
    maxConcurrent: Number(d.max_concurrent_tasks) || undefined,
    endDate: typeof d.end_date === "string" ? d.end_date : "",
  };
}

/**
 * 领取每日积分（幂等）。
 * @returns {{done:true, claimed:boolean, points?:number, reason?:string} | {done:false, error:string}}
 */
export async function claimDaily(opts) {
  let task;
  try {
    task = await fetchDailyTask(opts);
  } catch (e) {
    return { done: false, error: `查签到状态失败：${String(e?.message || e).slice(0, 160)}` };
  }
  if (!task.visible) return { done: true, claimed: false, reason: "门户没有展示签到任务" };
  if (task.claimedToday) return { done: true, claimed: false, reason: "今天已经领过了" };
  if (task.claimable <= 0) return { done: true, claimed: false, reason: "今天没有可领积分" };

  try {
    await getJson("/companyStore/checkTask?type=daily_login", opts);
  } catch (e) {
    return { done: false, error: `领取失败：${String(e?.message || e).slice(0, 160)}` };
  }
  // 复查：接口 2xx 不等于真领到
  try {
    const after = await fetchDailyTask(opts);
    if (after.claimedToday) return { done: true, claimed: true, points: task.claimable };
    return { done: false, error: "接口返回成功但复查仍未签到（如实上报，别当成功）" };
  } catch (e) {
    return { done: false, error: `领取后复查失败：${String(e?.message || e).slice(0, 160)}` };
  }
}
