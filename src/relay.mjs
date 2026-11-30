// src/relay.mjs — loader.fetch 真正干活的地方：URL 归一、路由、三道闸、重试链、错误分档。
//
// 三条硬规矩：
//   1. 2xx 原样返回原 Response（SSE 一个字节都不改）。错误体很小，才读成文本再判。
//   2. 头只透传白名单，authorization 自己写 —— 调用方带来的头可能带别的 Key。
//   3. 分档决定宿主换号还是换模型：账号级 → 429 + retry-after（宿主换 Key）；
//      模型级 → 404（别动账号）；上游 5xx → 重试耗尽了才透传。
//
// 出站顺序（关键，别改）：熔断闸 → 窗口/并发/节奏闸 → fetch → 记 token → 判分档/退避重试。

import { CHAT_PATH, CHAT_TIMEOUT_MS, INFER_BASE, USER_AGENT } from "./config.mjs";
import { jsonResponse, timeoutSignal } from "./http.mjs";
import { estimateTokens } from "./limits.mjs";
import { classifyResponse, errorClassOf, isTransient, parseUpstreamError, retryAfterSeconds } from "./errors.mjs";

const PASS_HEADERS = new Set(["accept", "content-type", "anthropic-version", "anthropic-beta", "user-agent"]);

export function normalizeRequest(input, init) {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input?.url;
  const url = String(raw || "");
  const method = String(init?.method ?? input?.method ?? "GET").toUpperCase();
  const source = init?.headers ?? input?.headers;
  const headers =
    source instanceof Headers
      ? new Headers(source)
      : new Headers(Object.entries(source || {}).flatMap(([k, v]) => (v === undefined || v === null ? [] : [[k, String(v)]])));
  return { url, method, headers };
}

/** 取相对 /v1 的尾巴：baseURL 自带 /v1，两种拼法都要落到同一个 tail。 */
export function tailOf(url) {
  let path = "";
  try {
    path = new URL(url).pathname;
  } catch {
    path = String(url || "").replace(/^https?:\/\/[^/]+/, "");
  }
  const at = path.indexOf("/v1/");
  if (at >= 0) return path.slice(at + 3);
  if (path === "/v1") return "/";
  return path.startsWith("/") ? path : `/${path}`;
}

export function isChatPath(tail) {
  return tail === CHAT_PATH || tail === `${CHAT_PATH}/` || tail.startsWith(`${CHAT_PATH}?`);
}

export function isModelsPath(tail) {
  return tail === "/models" || tail === "/models/" || tail.startsWith("/models?");
}

export function targetOf(tail, base = INFER_BASE) {
  const root = String(base || INFER_BASE).replace(/\/+$/, "");
  const clean = tail.startsWith("/") ? tail : `/${tail}`;
  return `${root}${clean}`;
}

export function filterHeaders(headers) {
  const out = new Headers();
  if (headers && typeof headers.forEach === "function") {
    headers.forEach((value, key) => {
      if (PASS_HEADERS.has(key.toLowerCase())) out.set(key, value);
    });
  }
  if (!out.has("accept")) out.set("accept", "text/event-stream");
  if (!out.has("content-type")) out.set("content-type", "application/json");
  out.set("user-agent", USER_AGENT);
  return out;
}

export function modelsResponse(table) {
  const data = Object.keys(table).map((id) => ({
    id,
    object: "model",
    owned_by: "teleai",
    created: 0,
    context_length: table[id]?.limit?.context || 0,
  }));
  return jsonResponse({ object: "list", data }, { headers: { "cache-control": "no-store" } });
}

export function notImplemented(path) {
  return jsonResponse(
    { error: { message: `天翼AI 插件不代理这个接口：${path}（只代理 /chat/completions 与 /models）`, type: "invalid_request_error", code: "not_implemented" } },
    { status: 501 },
  );
}

export function apiKeyOf(auth) {
  if (!auth || typeof auth !== "object") return "";
  for (const field of ["apiKey", "key"]) {
    const v = auth[field];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

/** 退避时长：429 用 busy 基线（上游明确让你等），其余用指数 + 抖动。 */
export function backoffMs({ attempt, status, retryAfterS, baseMs, busyBaseMs, random = Math.random }) {
  const jitter = () => Math.round(random() * 200);
  if (retryAfterS > 0) return Math.min(60_000, retryAfterS * 1000) + jitter();
  const base = status === 429 ? busyBaseMs : baseMs;
  return Math.min(30_000, base * 2 ** Math.max(0, attempt)) + jitter();
}

/**
 * 转发一次请求。
 * @param {object} p
 * @param {object} p.options { limiter, breaker, accountKey, retryMax, retryBaseMs, busyRetryBaseMs,
 *                             retryOnNetworkError, retryAfterCap, onModelResult, now, sleep }
 */
export async function forwardChat({
  url,
  method = "POST",
  headers,
  body,
  apiKey,
  signal,
  timeoutMs = CHAT_TIMEOUT_MS,
  fetchImpl,
  options = {},
}) {
  const doFetch = fetchImpl || globalThis.fetch;
  const bucket = String(options.accountKey || "*");
  const limiter = options.limiter;
  const breaker = options.breaker;
  const retryMax = Math.max(0, Math.trunc(Number(options.retryMax ?? 0)));
  const retryBaseMs = Number(options.retryBaseMs ?? 800);
  const busyRetryBaseMs = Number(options.busyRetryBaseMs ?? 4000);
  const cap = Number(options.retryAfterCap ?? 900);
  const now = options.now || Date.now;
  const doSleep = options.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const estTokens = options.estTokens ?? estimateTokens(body);

  const noteModel = (ok, status, code) => {
    try {
      options.onModelResult?.(ok, status, code);
    } catch {
      /* 旁路观测不许打断出网 */
    }
  };

  // 1) 熔断闸：冷却期内直接回 429，不浪费上游往返
  if (breaker) {
    const waitMs = breaker.blockedFor(bucket);
    if (waitMs > 0) {
      const secs = Math.max(1, Math.round(waitMs / 1000));
      return jsonResponse(
        {
          error: {
            message: `这个 Key 刚被上游连续拒绝，插件已本地熔断（约 ${secs} 秒后自动探测；换 Key 更快）。`,
            type: "rate_limit_error",
            code: "breaker_open",
          },
        },
        { status: 429, headers: { "retry-after": String(secs) } },
      );
    }
  }

  let lastNetworkError;
  for (let attempt = 0; ; attempt += 1) {
    const attemptsLeft = attempt < retryMax;

    // 2) 窗口/并发/节奏闸
    let release;
    if (limiter) {
      try {
        release = await limiter.acquire(bucket, { estTokens, signal });
      } catch (e) {
        if (e?.name === "AbortError") {
          return jsonResponse({ error: { message: "请求被取消", type: "timeout_error", code: "client_closed_request" } }, { status: 499 });
        }
        throw e;
      }
    }
    const done = (actualTokens) => {
      try {
        release?.(actualTokens);
      } catch {
        /* 记账失败不影响请求 */
      }
    };

    const outHeaders = filterHeaders(headers);
    if (apiKey) outHeaders.set("authorization", `Bearer ${apiKey}`);

    let response;
    try {
      response = await doFetch(url, {
        method,
        headers: outHeaders,
        body,
        signal: timeoutSignal(timeoutMs, signal),
        redirect: "follow",
      });
    } catch (e) {
      done(0);
      if (e?.name === "AbortError" || e?.name === "TimeoutError") {
        return jsonResponse(
          { error: { message: `请求被取消或超时（${Math.round(timeoutMs / 1000)} 秒）`, type: "timeout_error", code: "client_closed_request" } },
          { status: 499 },
        );
      }
      lastNetworkError = e;
      // 传输层没进上游，重发不会双倍计费
      if (attemptsLeft && options.retryOnNetworkError !== false) {
        await doSleep(backoffMs({ attempt, status: 0, baseMs: retryBaseMs, busyBaseMs: busyRetryBaseMs }));
        continue;
      }
      if (breaker) breaker.record(bucket, false, "network");
      return jsonResponse(
        { error: { message: `连不上天翼AI：${String(e?.message || e).slice(0, 200)}`, type: "api_connection_error", code: "upstream_unreachable" } },
        { status: 502 },
      );
    }

    // 成功：原样返回（SSE 不动），顺带用真实 usage 校正窗口
    if (response.ok) {
      if (breaker) breaker.record(bucket, true);
      noteModel(true, response.status);
      const ctype = String(response.headers.get("content-type") || "");
      if (ctype.includes("application/json") && typeof response.clone === "function") {
        response
          .clone()
          .text()
          .then((text) => {
            let actual = 0;
            try {
              const j = JSON.parse(text);
              actual = Number(j?.usage?.total_tokens) || 0;
            } catch {
              actual = 0;
            }
            done(actual);
          })
          .catch(() => done(0));
      } else {
        done(0);
      }
      return response;
    }

    // 非 2xx：读文本判分档
    let text = "";
    try {
      text = await response.text();
    } catch {
      text = "";
    }
    const retryAfterS = retryAfterSeconds(response.headers, now());
    const info = parseUpstreamError(response.status, text, response.headers);
    const verdict = classifyResponse(response.status, text, { info, retryAfterSeconds: retryAfterS, retryAfterCap: cap, now: now() });
    const klass = errorClassOf(response.status, verdict);
    done(0);

    if (breaker) {
      if (klass === "account") breaker.record(bucket, false, info.code || String(response.status));
      else if (klass === "model" || klass === "request") breaker.record(bucket, true);
      // upstream(5xx) 不记账：上游抖动不代表这个 Key 坏了
    }
    if (klass === "model") noteModel(false, 404, info.code || "");

    const transient = isTransient(response.status);
    if (transient && attemptsLeft) {
      const wait = backoffMs({ attempt, status: response.status, retryAfterS, baseMs: retryBaseMs, busyRetryBaseMs });
      await doSleep(wait);
      continue;
    }

    if (verdict.pass) {
      const headersOut = new Headers(response.headers);
      if (verdict.signIn) headersOut.set("x-magpie-sign-in", verdict.signIn);
      return new Response(text, { status: response.status, statusText: response.statusText, headers: headersOut });
    }
    const outHeaders2 = { ...(verdict.headers || {}) };
    if (verdict.signIn) outHeaders2["x-magpie-sign-in"] = verdict.signIn;
    return jsonResponse(verdict.body, { status: verdict.status, headers: outHeaders2 });
  }
}

export { PASS_HEADERS };
