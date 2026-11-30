// src/breaker.mjs — 账号级熔断：连续被上游拒绝就本地冷却，别再浪费上游往返。
//
// 为什么要有它：429/401/余额不足这类是**账号级**失败，重试同一个 Key 只会继续撞；
// magpie 换号需要时间，冷却窗内直接把 429 + retry-after 抛回去，宿主立刻换号。
//
// 记账口径（与 relay.mjs 的 errorClass 对齐）：
//   · 账号级失败（401/402/403/429）→ record(false)，连续到阈值即开闸
//   · 模型级问题（改判 404 的）→ record(true)（账号是好的，别误杀）
//   · 5xx / 传输层错误 → 不记账（上游抖动，不代表账号坏）
//   · 2xx → record(true)，清零连续失败

export function createBreaker({ threshold = 5, cooldownMs = 120_000, now = Date.now } = {}) {
  const limit = Math.max(0, Math.trunc(Number(threshold) || 0));
  const cool = Math.max(0, Number(cooldownMs) || 0);
  const state = new Map(); // key -> { fails, openUntil, openedAt, lastReason }
  const opened = [];
  let recorded = 0;
  let openedCount = 0;

  function of(key) {
    const k = String(key || "*");
    let s = state.get(k);
    if (!s) {
      s = { fails: 0, openUntil: 0, openedAt: 0, lastReason: "" };
      state.set(k, s);
    }
    return s;
  }

  return {
    enabled: limit > 0,

    /** 该桶还要冷却多久（毫秒）；0 = 可以走。 */
    blockedFor(key) {
      if (limit === 0) return 0;
      const s = of(key);
      const t = now();
      return s.openUntil > t ? s.openUntil - t : 0;
    },

    /** 记账。ok=false 且连续到阈值 → 开闸 cooldownMs。 */
    record(key, ok, reason = "") {
      if (limit === 0) return;
      const s = of(key);
      recorded += 1;
      if (ok) {
        s.fails = 0;
        return;
      }
      s.fails += 1;
      s.lastReason = String(reason || s.lastReason || "").slice(0, 120);
      if (s.fails >= limit) {
        s.openUntil = now() + cool;
        s.openedAt = now();
        s.fails = 0;
        openedCount += 1;
        opened.push(`${String(key || "*")} @ ${new Date(s.openedAt).toISOString()}${s.lastReason ? ` (${s.lastReason})` : ""}`);
        if (opened.length > 20) opened.shift();
      }
    },

    stats() {
      const t = now();
      const buckets = [];
      for (const [key, s] of state) {
        buckets.push({ key, fails: s.fails, openFor: Math.max(0, s.openUntil - t), lastReason: s.lastReason });
      }
      return { threshold: limit, cooldownMs: cool, recorded, openedCount, opened: [...opened], buckets };
    },

    reset() {
      state.clear();
      opened.length = 0;
      recorded = 0;
      openedCount = 0;
    },
  };
}
