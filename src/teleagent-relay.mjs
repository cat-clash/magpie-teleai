// src/teleagent-relay.mjs — teleagent-web 的出站路径：每次尝试都**重签**（nonce/ts 一次性），
// 期间过三道闸、熔断、退避重试，最后按错误字典分档交给宿主。
//
// 为什么必须重签：上游按 (token, installId, ts, nonce) + body hash 验签，重放旧签名会被判
// `40104 invalid signature`；这也意味着**重试不能复用上一次的请求头**。

import { jsonResponse, timeoutSignal } from "./http.mjs";
import { estimateTokens } from "./limits.mjs";
import { buildChatRequest, classifyTeleagent, errorText, T_CHAT_PATH } from "./teleagent.mjs";
import { backoffMs } from "./relay.mjs";

const TRANSIENT = new Set([408, 425, 429, 500, 502, 503, 504]);

/**
 * @param {object} p
 * @param {string} p.body     已归一（prepareChatBody）的请求体字符串
 * @param {object} p.cred     { token, apiKey, deviceId, installId, appVersion }
 * @param {object} p.options  { limiter, breaker, accountKey, retryMax, retryBaseMs, busyRetryBaseMs,
 *                              retryAfterCap, retryOnNetworkError, onModelResult, now, sleep, timeoutMs }
 */
export async function forwardTeleagent({ body, cred, fetchImpl, signal, options = {} }) {
  const doFetch = fetchImpl || globalThis.fetch;
  const bucket = String(options.accountKey || "*");
  const limiter = options.limiter;
  const breaker = options.breaker;
  const retryMax = Math.max(0, Math.trunc(Number(options.retryMax ?? 1)));
  const cap = Number(options.retryAfterCap ?? 900);
  const now = options.now || Date.now;
  const doSleep = options.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const estTokens = options.estTokens ?? estimateTokens(body);
  const timeoutMs = Number(options.timeoutMs) || 300_000;

  if (breaker) {
    const waitMs = breaker.blockedFor(bucket);
    if (waitMs > 0) {
      const secs = Math.max(1, Math.round(waitMs / 1000));
      return jsonResponse(
        {
          error: {
            message: `这个账号刚被 TeleAgent 连续拒绝，插件已本地熔断（约 ${secs} 秒后自动探测；换账号更快）。`,
            type: "rate_limit_error",
            code: "breaker_open",
          },
        },
        { status: 429, headers: { "retry-after": String(secs), "x-magpie-retry-after": String(secs) } },
      );
    }
  }

  for (let attempt = 0; ; attempt += 1) {
    const attemptsLeft = attempt < retryMax;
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
    const done = (actual) => {
      try {
        release?.(actual);
      } catch {
        /* 记账失败不影响请求 */
      }
    };

    let request;
    try {
      request = buildChatRequest({ body, ...cred, nowMs: now() });
    } catch (e) {
      done(0);
      return jsonResponse(
        { error: { message: `签名失败：${errorText(e)}（多半是 token 不是三段式 JWT，请重新登录）`, type: "magpie_error", code: "sign_failed" } },
        { status: 500, headers: { "x-magpie-sign-in": "expired" } },
      );
    }

    let response;
    try {
      response = await doFetch(request.url, {
        method: "POST",
        headers: request.headers,
        body: request.body,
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
      if (attemptsLeft && options.retryOnNetworkError !== false) {
        await doSleep(backoffMs({ attempt, status: 0, baseMs: options.retryBaseMs ?? 800, busyBaseMs: options.busyRetryBaseMs ?? 4000 }));
        continue;
      }
      if (breaker) breaker.record(bucket, false, "network");
      return jsonResponse(
        { error: { message: `连不上 TeleAgent：${String(e?.message || e).slice(0, 200)}`, type: "api_connection_error", code: "upstream_unreachable" } },
        { status: 502 },
      );
    }

    if (response.ok) {
      if (breaker) breaker.record(bucket, true);
      try {
        options.onModelResult?.(true);
      } catch {
        /* 旁路 */
      }
      const ctype = String(response.headers.get("content-type") || "");
      if (ctype.includes("application/json") && typeof response.clone === "function") {
        response
          .clone()
          .text()
          .then((text) => {
            let actual = 0;
            try {
              actual = Number(JSON.parse(text)?.usage?.total_tokens) || 0;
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

    let text = "";
    try {
      text = await response.text();
    } catch {
      text = "";
    }
    done(0);
    const verdict = classifyTeleagent(response.status, text, { retryAfterCap: cap });

    if (breaker) {
      if (verdict.class === "account") breaker.record(bucket, false, String(response.status));
      else if (verdict.class === "model" || verdict.class === "request" || verdict.class === "protocol") breaker.record(bucket, true);
    }
    if (verdict.class === "model") {
      try {
        options.onModelResult?.(false, response.status, verdict.body?.error?.code);
      } catch {
        /* 旁路 */
      }
    }

    if (TRANSIENT.has(response.status) && attemptsLeft) {
      const retryAfterS = Number(String(verdict.headers?.["retry-after"] || 0));
      await doSleep(backoffMs({ attempt, status: response.status, retryAfterS, baseMs: options.retryBaseMs ?? 800, busyRetryBaseMs: options.busyRetryBaseMs ?? 4000 }));
      continue;
    }

    if (verdict.pass) {
      const outHeaders = new Headers(response.headers);
      if (verdict.signIn) outHeaders.set("x-magpie-sign-in", verdict.signIn);
      return new Response(text, { status: response.status, statusText: response.statusText, headers: outHeaders });
    }
    const headers = { ...(verdict.headers || {}) };
    if (verdict.signIn) headers["x-magpie-sign-in"] = verdict.signIn;
    return jsonResponse(verdict.body, { status: verdict.status, headers });
  }
}

export { T_CHAT_PATH };
