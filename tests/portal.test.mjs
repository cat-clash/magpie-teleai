import test from "node:test";
import assert from "node:assert/strict";

import { claimDaily, fetchDailyTask, fetchPoints, fetchUserCenter, normalizePoints } from "../src/portal.mjs";

function stubFetch(routes, { status = 200 } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method });
    for (const [needle, body] of Object.entries(routes)) {
      if (String(url).includes(needle)) return json(body, status);
    }
    return json({ error: "no route" }, 404);
  };
  return calls;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const OPTS = { portalToken: "portal.jwt.xyz", accountId: "user_1" };
const prevFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = prevFetch;
});

test("normalizePoints：形状对才出数，绝不编造", () => {
  const points = normalizePoints({
    data: {
      pointsBalance: 12345,
      userRole: "star",
      groups: [
        { typeName: "每日登录", active: [{ totalQuota: 1000, usedQuota: 300, balance: 700, effectiveEnd: "2026-12-31 00:00:00", planCode: "bp_sys_daily_login" }] },
      ],
    },
  });
  assert.equal(points.balance, 12345);
  assert.equal(points.windows.length, 1);
  assert.equal(points.windows[0].group, "每日登录");
  assert.equal(points.windows[0].balance, 700);

  assert.equal(normalizePoints({}), undefined);
  assert.equal(normalizePoints({ data: {} }), undefined);
});

test("fetchPoints / fetchDailyTask / fetchUserCenter 解析", async () => {
  stubFetch({
    "/points/detail": { data: { pointsBalance: 9, groups: [] } },
    "/companyStore/v2/checkDayTask": { data: { daily_task: { visible: true, daily_claimable_points: 100, claimed_today: false } } },
    "/companyStore/userCenter": { data: { plan_display_name: "星辰会员", current_points_balance: 9 } },
  });
  const points = await fetchPoints(OPTS);
  assert.equal(points.balance, 9);
  const task = await fetchDailyTask(OPTS);
  assert.equal(task.visible, true);
  assert.equal(task.claimable, 100);
  const center = await fetchUserCenter(OPTS);
  assert.equal(center.planName, "星辰会员");
});

test("claimDaily：已领就短路，绝不碰领取接口", async () => {
  const calls = stubFetch({ "/companyStore/v2/checkDayTask": { data: { daily_task: { visible: true, claimed_today: true, daily_claimable_points: 100 } } } });
  const r = await claimDaily(OPTS);
  assert.equal(r.done, true);
  assert.equal(r.claimed, false);
  assert.ok(!calls.some((c) => c.url.includes("checkTask?")), "不该调领取接口");
});

test("claimDaily：领完复查，2xx 但没签上 → 如实报 failed", async () => {
  let phase = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes("checkDayTask")) {
      const claimed = phase >= 2;
      return json({ data: { daily_task: { visible: true, daily_claimable_points: 100, claimed_today: claimed } } });
    }
    if (String(url).includes("checkTask?")) {
      if (phase === 0) phase = 2; // 第一次运行：领取后签到态推进；第二次运行故意不推进
      return json({ success: true });
    }
    return json({ error: "?" }, 404);
  };
  // 第一次：领成功（领取后复查 claimed=true）
  phase = 0;
  const ok = await claimDaily(OPTS);
  assert.equal(ok.claimed, true);
  // 第二次：接口 2xx 但复查仍没签上（把 phase 钉在 1：领取后不推进）
  phase = 1;
  const fail = await claimDaily(OPTS);
  assert.equal(fail.done, false);
  assert.match(fail.error, /复查/);
});
