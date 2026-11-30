// src/limits.mjs — 三道出站闸（都在**发请求之前**生效，目的是不撞限流，而不是撞了再救）。
//
//   1. 并发闸   maxInFlight   单 Key 同时在飞的上限；宿主 maxConcurrency 之外再压一道
//   2. 窗口闸   rpm / tpm / tpd  滑动窗口：请求数、token 数；超了就等到窗口滑出
//   3. 节奏闸   minGapMs + jitter  相邻两次出站的最小间隔，把突发打散
//
// 设计取舍：
//   · 全部按 **Key 分桶**（bucket = accountKey）：一个 Key 被限流不影响另一个。
//   · 令牌是**估算值**：出站前用 estimateTokens(body) 估，回包后 release(actual) 用真实
//     usage 校正（正偏差才补记，负偏差不回退，避免窗口被低估）。
//   · 纯内存、零 IO、零依赖；now / sleep / random 可注入 → 单测 0 延迟。
//   · 任何一个维度设 0 = 关闭该维度（maxInFlight 最低夹到 1）。

import { CN_TZ_MS, DAY_MS } from "./config.mjs";

const WINDOW_MS = 60_000;
const GLOBAL_KEY = "*";

/** 粗估一次请求会吃掉多少 token：CJK 约 1.6 字/token，拉丁约 4 字符/token。 */
export function estimateTokens(body) {
  let text = "";
  try {
    const parsed = typeof body === "string" ? JSON.parse(body) : body;
    const msgs = Array.isArray(parsed?.messages) ? parsed.messages : [];
    for (const m of msgs) text += contentText(m?.content) + contentText(m?.reasoning_content);
    if (parsed?.system) text += contentText(parsed.system);
    if (Array.isArray(parsed?.tools)) text += JSON.stringify(parsed.tools);
    const maxOut = Number(parsed?.max_tokens ?? parsed?.max_completion_tokens ?? 0) || 0;
    const cjk = (text.match(/[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/g) || []).length;
    const rest = text.length - cjk;
    const prompt = Math.ceil(cjk / 1.6 + rest / 4) + 8 * Math.max(1, msgs.length);
    // 输出侧按上限的 1/3 估（大多数请求用不满），至少留 32
    return Math.max(32, prompt + Math.ceil(maxOut / 3));
  } catch {
    return Math.max(32, Math.ceil(String(body || "").length / 3));
  }
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part.text === "string") return part.text;
        if (part && typeof part.content === "string") return part.content;
        return "";
      })
      .join("");
  }
  if (content && typeof content === "object" && typeof content.text === "string") return content.text;
  return "";
}

function dayKeyOf(nowMs) {
  return Math.floor((nowMs + CN_TZ_MS) / DAY_MS);
}

export function nextDayStartMs(nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  return Math.floor((now + CN_TZ_MS) / DAY_MS) * DAY_MS + DAY_MS - CN_TZ_MS;
}

/**
 * @param {object} init
 * @param {number} [init.rpm] 每分钟请求上限，0 = 关
 * @param {number} [init.tpm] 每分钟 token 上限，0 = 关
 * @param {number} [init.tpd] 每日 token 上限（按 +08 日界），0 = 关
 * @param {number} [init.maxInFlight] 单 Key 在飞上限
 * @param {number} [init.minGapMs] 相邻出站最小间隔
 * @param {number} [init.jitterMs] 抖动上限
 */
export function createLimiter({
  rpm = 0,
  tpm = 0,
  tpd = 0,
  maxInFlight = 1,
  minGapMs = 0,
  jitterMs = 0,
  now = Date.now,
  random = Math.random,
  sleep,
} = {}) {
  const doSleep = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const limits = {
    rpm: Math.max(0, Number(rpm) || 0),
    tpm: Math.max(0, Number(tpm) || 0),
    tpd: Math.max(0, Number(tpd) || 0),
    maxInFlight: Math.max(1, Math.trunc(Number(maxInFlight) || 1)),
    minGapMs: Math.max(0, Number(minGapMs) || 0),
    jitterMs: Math.max(0, Number(jitterMs) || 0),
  };
  const buckets = new Map();
  let totalWaits = 0;
  let totalWaitMs = 0;
  let totalTokens = 0;
  let totalRequests = 0;

  function bucketOf(key) {
    const k = String(key || GLOBAL_KEY);
    let b = buckets.get(k);
    if (!b) {
      b = { inFlight: 0, minute: [], day: { key: 0, tokens: 0, requests: 0 }, lastSlot: undefined, releaseWaiters: [] };
      buckets.set(k, b);
    }
    return b;
  }

  function prune(b, t) {
    if (!b.minute.length) return;
    const cut = t - WINDOW_MS;
    let i = 0;
    while (i < b.minute.length && b.minute[i].at <= cut) i += 1;
    if (i) b.minute.splice(0, i);
  }

  function minuteUsage(b, t) {
    prune(b, t);
    let tokens = 0;
    for (const e of b.minute) tokens += e.tokens;
    return { requests: b.minute.length, tokens };
  }

  /** 计算「此刻发起这次请求」还要等多久（0 = 立即）。 */
  function delayFor(b, t, estTokens) {
    let delay = 0;
    // 节奏闸
    if (b.lastSlot !== undefined) {
      const slot = b.lastSlot + limits.minGapMs;
      if (slot > t) delay = Math.max(delay, slot - t);
    }
    const { requests, tokens } = minuteUsage(b, t);
    // 请求数窗口：要等最老的那条滑出窗口
    if (limits.rpm > 0 && requests + 1 > limits.rpm) {
      const need = requests + 1 - limits.rpm;
      let dropped = 0;
      let lastDropAt = t;
      for (const e of b.minute) {
        dropped += 1;
        lastDropAt = e.at + WINDOW_MS;
        if (dropped >= need) break;
      }
      delay = Math.max(delay, lastDropAt - t);
    }
    // token 窗口：累加到能放下本次估算为止
    if (limits.tpm > 0 && estTokens > 0) {
      let over = tokens + estTokens - limits.tpm;
      if (over > 0) {
        let lastDropAt = t;
        for (const e of b.minute) {
          over -= e.tokens;
          lastDropAt = e.at + WINDOW_MS;
          if (over <= 0) break;
        }
        delay = Math.max(delay, lastDropAt - t);
      }
    }
    // 日窗口：等到下一个 +08 零点
    if (limits.tpd > 0 && b.day.tokens + estTokens > limits.tpd) {
      delay = Math.max(delay, nextDayStartMs(t) - t);
    }
    return Math.max(0, delay);
  }

  function wakeReleaseWaiters(b) {
    const waiters = b.releaseWaiters.splice(0, b.releaseWaiters.length);
    for (const w of waiters) w();
  }

  return {
    limits,

    /**
     * 等到可以出站。返回 release(actualTokens?)：**必须**在请求结束后调用。
     */
    async acquire(key = GLOBAL_KEY, { estTokens = 0, signal } = {}) {
      const b = bucketOf(key);
      const token = Math.max(0, Math.trunc(Number(estTokens) || 0));
      // 抖动每次 acquire 只掷一次：早先按「每轮循环」掷，会在占位 sleep 之后再补一觉，
      // 实测把 250+150j 的节奏闸拖成 ~515ms/请求（基准 B 的 5157ms/10 并发）。
      const jitterBudget = limits.jitterMs > 0 ? random() * limits.jitterMs : 0;
      let jitterApplied = false;
      let waited = 0;
      for (let attempt = 0; attempt < 64; attempt += 1) {
        if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });

        // 并发闸：满了就等一次 release
        if (b.inFlight >= limits.maxInFlight) {
          await new Promise((resolve) => b.releaseWaiters.push(resolve));
          continue;
        }

        const t = now();
        const delay = delayFor(b, t, token);
        if (delay > 0) {
          totalWaits += 1;
          totalWaitMs += delay;
          waited += delay;
          await doSleep(delay);
          continue;
        }
        if (!jitterApplied && jitterBudget > 0) {
          jitterApplied = true;
          totalWaits += 1;
          totalWaitMs += jitterBudget;
          waited += jitterBudget;
          await doSleep(jitterBudget);
          continue;
        }

        // 放行：同步占位（JS 单线程保证原子）
        b.inFlight += 1;
        b.lastSlot = t;
        // 无论是否开了 rpm/tpm 都记一条：用量窗口要能报「本分钟 token」，
        // 而且 release(actual) 的差额补记要靠这条记录落地（否则统计永远是 0）。
        b.minute.push({ at: t, tokens: token });
        const dk = dayKeyOf(t);
        if (b.day.key !== dk) b.day = { key: dk, tokens: 0, requests: 0 };
        b.day.tokens += token;
        b.day.requests += 1;
        totalRequests += 1;
        totalTokens += token;

        let released = false;
        return (actualTokens) => {
          if (released) return;
          released = true;
          b.inFlight = Math.max(0, b.inFlight - 1);
          const actual = Math.max(0, Math.trunc(Number(actualTokens) || 0));
          if (actual > token) {
            // 真实用量超过估算：把差额补进窗口，避免下一轮被低估
            const extra = actual - token;
            const entry = b.minute.find((e) => e.at >= t) || b.minute[b.minute.length - 1];
            if (entry) entry.tokens += extra;
            b.day.tokens += extra;
            totalTokens += extra;
          }
          wakeReleaseWaiters(b);
        };
      }
      // 64 轮还排不上：直接放行（宁可打上游，也不要把请求永远挂住）
      b.inFlight += 1;
      return () => {
        b.inFlight = Math.max(0, b.inFlight - 1);
        wakeReleaseWaiters(b);
      };
    },

    /** 诊断：某桶当前窗口用量。 */
    snapshot(key = GLOBAL_KEY) {
      const b = bucketOf(key);
      const t = now();
      const { requests, tokens } = minuteUsage(b, t);
      return {
        key: String(key || GLOBAL_KEY),
        inFlight: b.inFlight,
        minuteRequests: requests,
        minuteTokens: tokens,
        dayTokens: b.day.key === dayKeyOf(t) ? b.day.tokens : 0,
        dayRequests: b.day.key === dayKeyOf(t) ? b.day.requests : 0,
      };
    },

    stats() {
      return {
        limits: { ...limits },
        buckets: buckets.size,
        waits: totalWaits,
        waitMs: Math.round(totalWaitMs),
        requests: totalRequests,
        estimatedTokens: totalTokens,
      };
    },

    reset() {
      buckets.clear();
      totalWaits = 0;
      totalWaitMs = 0;
      totalTokens = 0;
      totalRequests = 0;
    },
  };
}

export { GLOBAL_KEY, WINDOW_MS };
