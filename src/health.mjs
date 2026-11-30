// src/health.mjs — 模型级健康快照（纯内存）。
//
// 只吃「模型级」失败（改判 404 的那一类）。账号级失败（401/429/欠费）不进这里，
// 否则一次额度用尽会把所有好模型标死 —— 这是 KNOWN_ISSUES BUG #2/#6 的教训。
//
// 连续失败到 threshold 就把模型在 provider.models 里标 deprecated，
// 宿主不再路由它；一次成功即清零。

export function createHealthStore({ threshold = 3 } = {}) {
  const limit = Math.max(1, Math.trunc(Number(threshold) || 3));
  const models = new Map(); // id -> { fails, lastCode, lastAt }

  function of(id) {
    let m = models.get(id);
    if (!m) {
      m = { fails: 0, lastCode: "", lastAt: 0 };
      models.set(id, m);
    }
    return m;
  }

  return {
    threshold: limit,

    record(id, ok, { code = "", at = Date.now() } = {}) {
      if (!id) return;
      const m = of(String(id));
      if (ok) {
        m.fails = 0;
        return;
      }
      m.fails += 1;
      m.lastCode = String(code || "");
      m.lastAt = at;
    },

    /** 该模型是否已被判死。 */
    isDead(id) {
      const m = models.get(String(id));
      return Boolean(m && m.fails >= limit);
    },

    snapshot() {
      const dead = [];
      const suspects = [];
      for (const [id, m] of models) {
        if (m.fails >= limit) dead.push(id);
        else if (m.fails > 0) suspects.push({ id, fails: m.fails, lastCode: m.lastCode });
      }
      return { dead, suspects, threshold: limit };
    },

    reset() {
      models.clear();
    },
  };
}
