// src/http.mjs — 传输层小工具：超时、JSON 响应、错误文本、脱敏。
// 零依赖：只用 global fetch / AbortController / Headers。

export class ApiError extends Error {
  constructor(message, { status = 0, code = "", detail = "" } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export function sleep(ms, signal) {
  const wait = Math.max(0, Number(ms) || 0);
  if (wait === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal && typeof signal.removeEventListener === "function") signal.removeEventListener("abort", onAbort);
      resolve();
    }, wait);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    };
    if (signal && typeof signal.addEventListener === "function") {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

export function numberOrNull(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function jsonResponse(body, { status = 200, headers = {} } = {}) {
  const out = new Headers(headers);
  if (!out.has("content-type")) out.set("content-type", "application/json; charset=utf-8");
  out.set("cache-control", "no-store");
  return new Response(JSON.stringify(body), { status, headers: out });
}

export function errorResponse(status, message, type = "api_error", code = "") {
  return jsonResponse({ error: { message, type, code } }, { status });
}

/** 任何可能带密钥的串都要过这里再进日志/错误消息。 */
export function redact(value) {
  const s = String(value ?? "");
  return s
    .replace(/\b(sk|tk|ak)-[A-Za-z0-9._-]{4,}/g, "$1-***")
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, (m) => `${m.slice(0, 4)}***${m.slice(-4)}`)
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer ***");
}

export function errorText(e) {
  if (!e) return "未知错误";
  if (e instanceof ApiError) return redact(e.detail || e.message);
  return redact(e.message || String(e));
}

export function isAbort(e) {
  return e?.name === "AbortError" || e?.name === "TimeoutError";
}

/** 把调用方 signal 与外层超时合成一个 signal（不覆盖调用方语义）。 */
export function timeoutSignal(timeoutMs, signal) {
  const ms = Math.max(0, Number(timeoutMs) || 0);
  const signals = [];
  if (signal) signals.push(signal);
  if (ms > 0 && typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    signals.push(AbortSignal.timeout(ms));
  }
  if (!signals.length) return undefined;
  if (signals.length === 1) return signals[0];
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  for (const s of signals) {
    if (s.aborted) {
      ctrl.abort();
      break;
    }
    s.addEventListener("abort", onAbort, { once: true });
  }
  return ctrl.signal;
}

export async function apiFetch(url, { method = "GET", headers, body, timeoutMs = 20_000, signal, fetchImpl } = {}) {
  const doFetch = fetchImpl || globalThis.fetch;
  const response = await doFetch(url, {
    method,
    headers,
    body,
    signal: timeoutSignal(timeoutMs, signal),
    redirect: "follow",
  });
  return response;
}

export function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
