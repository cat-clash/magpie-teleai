// index.mjs — 天翼AI / TeleAI 的 magpie 插件包入口（一个包、两个独立插件）。
//
//   TeleAIPlugin         → teleai         开放平台 API Key（api-maas.teleai.com.cn/v1）
//   TeleAgentWebPlugin   → teleagent-web  网页/桌面登录态（agent.teleai.com.cn，两步 HMAC 签名）
//
// 模式来自 magpie-monkeycode（一个包多个独立 provider 的官方做法）：
//   magpie 把入口里导出的**每个具名函数**都当成一个插件实例；
//   所以这里导出两个工厂 + 一个非函数 `_internal`，两个 provider 各走各的钩子，
//   共用的是同一套「防限流」设施（limits / breaker / 退避重试）。

import {
  CHAT_TIMEOUT_MS,
  DEFAULTS,
  INFER_BASE,
  PROVIDER,
  PROVIDER_NAME,
  PROVIDER_ID_RE,
  SDK,
  VERSION,
} from "./src/config.mjs";
import { errorText, numberOrNull } from "./src/http.mjs";
import { apiKeyOf, forwardChat, isChatPath, isModelsPath, modelsResponse, normalizeRequest, tailOf, targetOf } from "./src/relay.mjs";
import { activeCount, applyHealth, fetchLiveModels, staticModelTable } from "./src/models.mjs";
import { createLimiter, estimateTokens } from "./src/limits.mjs";
import { createBreaker } from "./src/breaker.mjs";
import { createHealthStore } from "./src/health.mjs";
import { keyFingerprint, keyOnlyLogin, looksApiKey, parseCredentialBlob } from "./src/auth.mjs";
import { buildUsage, hasAnyUsage, usageError } from "./src/usage.mjs";
import {
  loadStore,
  parseToken,
  pickSsoToken,
  readDesktopDeviceMeta,
  resolveRelayKey,
  tokenFingerprint,
  upsertAccount,
} from "./src/credentials.mjs";
import { deriveDeviceIds } from "./src/sign.mjs";
import {
  applyDefaultEffort,
  prepareChatBody,
  teleagentModelTable,
  TELEAGENT_MODEL_IDS,
  T_BASE,
  T_CHAT_PATH,
  T_LOGIN,
  T_APP_VERSION,
} from "./src/teleagent.mjs";
import { forwardTeleagent } from "./src/teleagent-relay.mjs";
import { claimDaily, fetchDailyTask, fetchPoints, fetchUserCenter } from "./src/portal.mjs";
import { refreshToken } from "./src/refresh.mjs";
import { browserLogin } from "./src/cdp.mjs";

const WEB_PROVIDER = "teleagent-web";
const WEB_BASE = `${T_BASE}/superCowork/sapi/api/v1`;

// ---- options（两个插件共用一张表，各读各的字段） -----------------------------
function numOption(value, fallback, [min, max], { int = true } = {}) {
  const n = numberOrNull(value);
  if (n === null) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  return int ? Math.trunc(clamped) : clamped;
}
function strOption(value, fallback, max = 400) {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : fallback;
}

// options 全部在这里收口；通过 `_internal.readOptions` 暴露给测试（**不**作顶层导出：
// 顶层导出的每个函数都会被宿主当成一个插件实例，readOptions 不是插件）。
function readOptions(raw = {}) {
  const o = raw && typeof raw === "object" ? raw : {};
  const providerId = strOption(o.providerId, DEFAULTS.providerId, 40);
  return {
    providerId: PROVIDER_ID_RE.test(providerId) ? providerId : PROVIDER,
    webProviderId: strOption(o.webProviderId, WEB_PROVIDER, 40),
    inferBase: strOption(o.inferBase, INFER_BASE).replace(/\/+$/, ""),
    maxConcurrency: numOption(o.maxConcurrency, DEFAULTS.maxConcurrency, [1, 1000]),
    maxInFlight: numOption(o.maxInFlight, DEFAULTS.maxInFlight, [1, 100]),
    rpm: numOption(o.rpm, DEFAULTS.rpm, [0, 100_000]),
    tpm: numOption(o.tpm, DEFAULTS.tpm, [0, 100_000_000]),
    tpd: numOption(o.tpd, DEFAULTS.tpd, [0, 10_000_000_000]),
    pacingMinMs: numOption(o.pacingMinMs, DEFAULTS.pacingMinMs, [0, 60_000]),
    pacingJitterMs: numOption(o.pacingJitterMs, DEFAULTS.pacingJitterMs, [0, 60_000]),
    retryMax: numOption(o.retryMax, DEFAULTS.retryMax, [0, 5]),
    retryBaseMs: numOption(o.retryBaseMs, DEFAULTS.retryBaseMs, [0, 60_000]),
    busyRetryBaseMs: numOption(o.busyRetryBaseMs, DEFAULTS.busyRetryBaseMs, [0, 120_000]),
    retryOnNetworkError: o.retryOnNetworkError !== false,
    retryAfterCap: numOption(o.retryAfterCap, DEFAULTS.retryAfterCap, [30, 3_600]),
    breakerThreshold: numOption(o.breakerThreshold, DEFAULTS.breakerThreshold, [0, 100]),
    breakerCooldownMs: numOption(o.breakerCooldownMs, DEFAULTS.breakerCooldownMs, [1_000, 28_800_000]),
    liveModelList: o.liveModelList !== false,
    defaultEffort: (() => {
      const raw = String(o.defaultEffort ?? DEFAULTS.defaultEffort ?? "").trim().toLowerCase();
      if (["", "off", "none", "0", "false"].includes(raw)) return "";
      return ["low", "medium", "high"].includes(raw) ? raw : DEFAULTS.defaultEffort;
    })(),
    modelListTtlMs: numOption(o.modelListTtlMs, DEFAULTS.modelListTtlMs, [60_000, 86_400_000]),
    keyLabel: strOption(o.keyLabel, "", 40),
    // 网页版独立闸（更保守：实测 2 并发 / 20 次每分钟是「账号存活参数」不是性能上限）
    webMaxInFlight: numOption(o.webMaxInFlight, 2, [1, 8]),
    webRpm: numOption(o.webRpm, 20, [0, 600]),
    webAppVersion: strOption(o.webAppVersion, T_APP_VERSION, 20),
    relayApiKey: strOption(o.relayApiKey, "", 200),
    browserLoginTimeoutMs: numOption(o.browserLoginTimeoutMs, 180_000, [30_000, 600_000]),
  };
}

function makeGates(opts, { maxInFlight, rpm }) {
  return {
    limiter: createLimiter({ rpm, tpm: opts.tpm, tpd: opts.tpd, maxInFlight, minGapMs: opts.pacingMinMs, jitterMs: opts.pacingJitterMs }),
    breaker: createBreaker({ threshold: opts.breakerThreshold, cooldownMs: opts.breakerCooldownMs }),
  };
}

function json401(message) {
  return new Response(JSON.stringify({ error: { message, type: "authentication_error", code: "sign_in_required" } }), {
    status: 401,
    headers: { "content-type": "application/json; charset=utf-8", "x-magpie-sign-in": "expired" },
  });
}

function modelOf(body) {
  if (!body || typeof body !== "string") return "";
  try {
    return String(JSON.parse(body)?.model || "");
  } catch {
    return "";
  }
}

/**
 * 给开放平台请求体补默认思考档（客户端没指定时）。
 * 上游默认档会先跑长 reasoning，实测 low 能把首字从数秒压到几百毫秒。
 */
function withDefaultEffort(body, effort) {
  if (!effort || typeof body !== "string" || !body.trim()) return body;
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  if (!parsed || typeof parsed !== "object") return body;
  const changes = applyDefaultEffort(parsed, effort);
  return changes.length ? JSON.stringify(parsed) : body;
}

// ==============================================================================
// 插件一：teleai —— 开放平台 API Key
// ==============================================================================
function makeKeyPlugin(options) {
  const opts = readOptions(options);
  const provider = opts.providerId;
  const gates = makeGates(opts, { maxInFlight: opts.maxInFlight, rpm: opts.rpm });
  const health = createHealthStore({ threshold: 3 });
  const liveCache = new Map();

  const config = async (cfg) => {
    if (!cfg || typeof cfg !== "object") return;
    cfg.provider = cfg.provider && typeof cfg.provider === "object" ? cfg.provider : {};
    const slot = (cfg.provider[provider] = cfg.provider[provider] && typeof cfg.provider[provider] === "object" ? cfg.provider[provider] : {});
    slot.name ??= PROVIDER_NAME;
    slot.npm ??= SDK;
    slot.api ??= opts.inferBase;
    slot.models = { ...staticModelTable(), ...(slot.models || {}) };
  };

  const authorizeKey = async (inputs, { signal } = {}) => {
    const result = await keyOnlyLogin(
      { apiKey: inputs?.apiKey || inputs?.key || inputs?.password, keyLabel: inputs?.keyLabel || opts.keyLabel, label: inputs?.label },
      { provider, inferBase: opts.inferBase, signal },
    );
    if (result.type !== "success") return { type: "failed", error: result.error };
    return { type: "success", key: result.key, provider, accountId: result.accountId, metadata: result.metadata };
  };

  const loader = async (getAuth) => ({
    baseURL: opts.inferBase,
    apiKey: "",
    headers: {},
    async fetch(input, init) {
      const { url, method, headers } = normalizeRequest(input, init);
      const tail = tailOf(url);
      if (method === "GET" && isModelsPath(tail)) return modelsResponse(staticModelTable());

      let auth;
      try {
        auth = await getAuth();
      } catch {
        return json401("账号凭据已失效，请重新登录天翼AI");
      }
      const apiKey = apiKeyOf(auth);
      if (!apiKey) return json401("这个账号没有可用的 API Key，请重新登录");

      let body = init?.body ?? undefined;
      if (body && typeof body === "object" && !(body instanceof Uint8Array) && typeof body !== "string") body = JSON.stringify(body);
      if (body instanceof Uint8Array) body = new TextDecoder().decode(body);
      // 开放平台同样默认压一档思考：没指定 effort 时补 reasoning_effort（可配/可关）
      body = withDefaultEffort(body, opts.defaultEffort);

      return forwardChat({
        url: targetOf(tail, opts.inferBase),
        method,
        headers,
        body,
        apiKey,
        signal: init?.signal,
        timeoutMs: CHAT_TIMEOUT_MS,
        options: {
          limiter: gates.limiter,
          breaker: gates.breaker,
          accountKey: `key:${keyFingerprint(apiKey)}`,
          retryMax: opts.retryMax,
          retryBaseMs: opts.retryBaseMs,
          busyRetryBaseMs: opts.busyRetryBaseMs,
          retryOnNetworkError: opts.retryOnNetworkError,
          retryAfterCap: opts.retryAfterCap,
          estTokens: estimateTokens(body),
          onModelResult: (ok, status, code) => {
            const model = modelOf(body);
            if (model) health.record(model, ok, { status, code });
          },
        },
      });
    },
  });

  const auth = {
    provider,
    maxConcurrency: opts.maxConcurrency,
    methods: [
      {
        type: "api",
        label: "天翼AI 开放平台 API Key",
        labels: { en: "TeleAI open platform API key" },
        placeholder: "console.teleai.com.cn 创建的 Key",
        prompts: [
          {
            type: "password",
            key: "apiKey",
            message: "粘贴天翼AI 开放平台 API Key（console → 系统管理 → API Key）",
            placeholder: "sk-… / 长串 Key",
            validate: (v) => (looksApiKey(v) ? undefined : "Key 不能为空、不能含空格"),
          },
          { type: "text", key: "keyLabel", message: "备注（可留空）", placeholder: "例如 主力 / 备用" },
        ],
        authorize: authorizeKey,
      },
    ],
    loader,
    async usage(getAuth) {
      let authValue;
      try {
        authValue = await getAuth();
      } catch {
        return usageError("账号凭据已失效，请重新登录", { signIn: "expired" });
      }
      const apiKey = apiKeyOf(authValue);
      if (!apiKey) return usageError("这个账号没有 API Key", { signIn: "expired" });
      const usage = buildUsage({
        account: { label: String(authValue?.metadata?.keyLabel || keyFingerprint(apiKey)) },
        snapshot: gates.limiter.snapshot(`key:${keyFingerprint(apiKey)}`),
        limits: gates.limiter.limits,
        breaker: gates.breaker.stats(),
      });
      return hasAnyUsage(usage) ? usage : usageError("暂无本地用量数据（发一次请求后出现）");
    },
    async import(texts) {
      const chunks = Array.isArray(texts) ? texts : [texts];
      const parsed = parseCredentialBlob(chunks.filter(Boolean).join("\n"), { max: 200 });
      const results = [];
      for (const entry of parsed.entries) {
        const r = await authorizeKey({ apiKey: entry.apiKey, keyLabel: entry.label });
        results.push(r.type === "success" ? r : { type: "failed", error: `${entry.label ? `${entry.label}：` : ""}${r.error}` });
      }
      for (const err of parsed.errors) results.push({ type: "failed", error: err.reason });
      return results;
    },
    importFrom: "每行一把天翼AI 开放平台 Key（也支持 `备注<TAB>Key` 或整段 JSON）",
    importFroms: { en: "One TeleAI open-platform key per line (label<TAB>key or JSON also works)" },
  };

  const providerHook = {
    id: provider,
    async models(current) {
      const base = current?.models && typeof current.models === "object" ? current.models : staticModelTable();
      let table = base;
      if (opts.liveModelList) {
        const hit = liveCache.get("all");
        if (hit && Date.now() - hit.at < opts.modelListTtlMs) {
          table = { ...base, ...hit.table };
        } else {
          const live = await fetchLiveModels({ apiKey: "", base: `${opts.inferBase}/models` });
          if (live) {
            liveCache.set("all", { at: Date.now(), table: live });
            table = { ...base, ...live };
          }
        }
      }
      return applyHealth(table, health.snapshot().dead);
    },
  };

  return {
    config,
    auth,
    provider: providerHook,
    diagnostics: {
      snapshot() {
        return {
          provider,
          version: VERSION,
          options: { ...opts },
          gates: gates.limiter.stats(),
          breaker: gates.breaker.stats(),
          health: health.snapshot(),
          models: { static: activeCount(staticModelTable()), liveCached: liveCache.size > 0 },
        };
      },
    },
  };
}

// ==============================================================================
// 插件二：teleagent-web —— 网页/桌面登录态
// ==============================================================================
function makeWebPlugin(options) {
  const opts = readOptions(options);
  const provider = opts.webProviderId;
  const gates = makeGates(opts, { maxInFlight: opts.webMaxInFlight, rpm: opts.webRpm });
  const health = createHealthStore({ threshold: 3 });

  const config = async (cfg) => {
    if (!cfg || typeof cfg !== "object") return;
    cfg.provider = cfg.provider && typeof cfg.provider === "object" ? cfg.provider : {};
    const slot = (cfg.provider[provider] = cfg.provider[provider] && typeof cfg.provider[provider] === "object" ? cfg.provider[provider] : {});
    slot.name ??= "TeleAgent 网页版（天翼AI 星辰）";
    slot.npm ??= SDK;
    slot.api ??= WEB_BASE;
    slot.models = { ...teleagentModelTable(), ...(slot.models || {}) };
  };

  const relayKeyOf = () => {
    if (opts.relayApiKey) return { apiKey: opts.relayApiKey, source: "option:relayApiKey" };
    return resolveRelayKey();
  };

  const credOf = (auth) => {
    const token = String(auth?.metadata?.token || auth?.key || "").trim();
    const parsed = token ? parseToken(token) : undefined;
    const accountId = auth?.metadata?.accountId || parsed?.accountId || auth?.accountId || tokenFingerprint(token);
    const stored = loadStore().accounts[tokenFingerprint(token)] || {};
    const derived = deriveDeviceIds(accountId);
    const desktop = readDesktopDeviceMeta();
    return {
      token,
      accountId,
      kind: parsed?.kind,
      deviceId: String(stored.deviceId || desktop?.deviceId || auth?.metadata?.deviceId || derived.deviceId),
      installId: String(stored.installId || desktop?.installId || auth?.metadata?.installId || derived.installId),
      portalToken: String(stored.portalToken || auth?.metadata?.portalToken || token),
      accountName: String(stored.accountName || parsed?.accountName || ""),
    };
  };

  const loader = async (getAuth) => ({
    baseURL: WEB_BASE,
    apiKey: "",
    headers: {},
    async fetch(input, init) {
      const { url, method, headers } = normalizeRequest(input, init);
      const tail = tailOf(url);
      if (method === "GET" && isModelsPath(tail)) return modelsResponse(teleagentModelTable());
      if (!isChatPath(tail)) {
        return new Response(
          JSON.stringify({ error: { message: `teleagent-web 只代理 ${T_CHAT_PATH} 与 /models（不支持 ${tail}）`, type: "invalid_request_error", code: "not_implemented" } }),
          { status: 501, headers: { "content-type": "application/json; charset=utf-8" } },
        );
      }

      let auth;
      try {
        auth = await getAuth();
      } catch {
        return json401("登录态已失效，请重新登录 TeleAgent");
      }
      const cred = credOf(auth);
      if (!cred.token) return json401("这个账号没有 token，请重新登录");

      let raw = init?.body ?? "";
      if (raw instanceof Uint8Array) raw = new TextDecoder().decode(raw);
      if (raw && typeof raw === "object") raw = JSON.stringify(raw);
      const prepared = prepareChatBody(raw, { defaultEffort: opts.defaultEffort });
      if (!prepared.ok) {
        return new Response(JSON.stringify({ error: prepared.error }), {
          status: prepared.status,
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }

      const { apiKey } = relayKeyOf();
      return forwardTeleagent({
        body: prepared.body,
        cred: { ...cred, apiKey, appVersion: opts.webAppVersion },
        signal: init?.signal,
        options: {
          limiter: gates.limiter,
          breaker: gates.breaker,
          accountKey: `web:${cred.accountId}`,
          retryMax: opts.retryMax,
          retryBaseMs: opts.retryBaseMs,
          busyRetryBaseMs: opts.busyRetryBaseMs,
          retryOnNetworkError: opts.retryOnNetworkError,
          retryAfterCap: opts.retryAfterCap,
          onModelResult: (ok, status, code) => health.record(prepared.model, ok, { status, code }),
        },
      });
    },
  });

  const saveAuth = (picked, extra = {}) => {
    const { deviceId, installId } = deriveDeviceIds(picked.accountId);
    const entry = upsertAccount({
      token: picked.token,
      key: picked.key,
      accountId: picked.accountId,
      accountName: picked.accountName,
      kind: picked.kind,
      deviceId,
      installId,
      appVersion: opts.webAppVersion,
      ...(picked.expiresAt ? { expiresAt: picked.expiresAt } : {}),
      ...extra,
    });
    return {
      type: "success",
      key: picked.token,
      provider,
      accountId: picked.accountId || picked.key,
      metadata: { ...entry, token: picked.token, provider, accountId: picked.accountId },
    };
  };

  const authorizePaste = async (inputs) => {
    const picked = pickSsoToken([inputs?.token, inputs?.apiKey, inputs?.key, inputs?.password].filter(Boolean));
    if (!picked) return { type: "failed", error: "没有拿到可用的 token（要三段式 JWT）" };
    return saveAuth(picked);
  };

  const authorizeBrowser = async () => {
    const result = await browserLogin({ url: T_LOGIN, timeoutMs: opts.browserLoginTimeoutMs });
    if (!result.ok) return { type: "failed", error: result.error };
    const picked = parseToken(result.token);
    if (!picked.ok) return { type: "failed", error: picked.error };
    return saveAuth(picked, result.portalToken ? { portalToken: result.portalToken } : {});
  };

  const auth = {
    provider,
    maxConcurrency: opts.webMaxInFlight,
    methods: [
      {
        type: "oauth",
        label: "浏览器登录（推荐）",
        labels: { en: "Sign in with browser" },
        message: "会拉起一个临时浏览器，请登录天翼AI 账号；登录完自动回收 token",
        authorize: authorizeBrowser,
      },
      {
        type: "api",
        label: "粘贴 token",
        labels: { en: "Paste token" },
        placeholder: "F12 → Application → Cookies → agent.teleai.com.cn 的 operationToken",
        prompts: [
          {
            type: "password",
            key: "token",
            message: "粘贴 token（operationToken / x-token，可带 tenant: 前缀）",
            placeholder: "eyJhbGciOi…",
            validate: (v) => (String(v || "").split(".").length === 3 ? undefined : "看起来不是三段式 JWT"),
          },
        ],
        authorize: authorizePaste,
      },
    ],
    loader,
    async refresh(authValue) {
      const cred = credOf(authValue);
      if (!cred.token) return { type: "failed", error: "没有 token 可续期" };
      const r = await refreshToken({ token: cred.token, deviceId: cred.deviceId, appVersion: opts.webAppVersion });
      if (!r.ok) return { type: "failed", error: r.error, ...(r.fatal ? { signIn: "expired" } : {}) };
      const picked = parseToken(r.token);
      return saveAuth(picked || { token: r.token, accountId: cred.accountId, key: tokenFingerprint(r.token) }, r.expiresAt ? { expiresAt: r.expiresAt } : {});
    },
    async usage(getAuth) {
      let authValue;
      try {
        authValue = await getAuth();
      } catch {
        return usageError("登录态已失效，请重新登录", { signIn: "expired" });
      }
      const cred = credOf(authValue);
      const local = buildUsage({
        account: { label: cred.accountName || cred.accountId },
        snapshot: gates.limiter.snapshot(`web:${cred.accountId}`),
        limits: gates.limiter.limits,
        breaker: gates.breaker.stats(),
      });
      local.plan = "TeleAgent · 积分";
      try {
        const points = await fetchPoints({ portalToken: cred.portalToken, accountId: cred.accountId });
        if (points?.balance !== undefined) {
          local.windows = [{ label: "积分余额", used: points.balance, unit: "points", aside: false }, ...(local.windows || [])];
        }
        const task = await fetchDailyTask({ portalToken: cred.portalToken, accountId: cred.accountId }).catch(() => undefined);
        if (task?.visible) {
          local.note = [...(Array.isArray(local.note) ? local.note : []), task.claimedToday ? "今日签到已领" : `今日可领 ${task.claimable} 积分`];
        }
        const center = await fetchUserCenter({ portalToken: cred.portalToken, accountId: cred.accountId }).catch(() => undefined);
        if (center?.planName) local.plan = `TeleAgent · ${center.planName}`;
      } catch (e) {
        const expired = /401|4001|JWT/i.test(errorText(e));
        const fail = usageError(`积分门户读不到（模型通道不受影响）：${errorText(e)}`, expired ? { signIn: "kept" } : {});
        fail.windows = local.windows;
        fail.plan = local.plan;
        return fail;
      }
      return local;
    },
    async checkin(getAuth) {
      let authValue;
      try {
        authValue = await getAuth();
      } catch {
        return { outcome: "failed", message: "未登录" };
      }
      const cred = credOf(authValue);
      if (!cred.portalToken) return { outcome: "ineligible", message: "没有门户 token，无法签到（建议浏览器登录补一次）" };
      const result = await claimDaily({ portalToken: cred.portalToken, accountId: cred.accountId });
      if (!result.done) return { outcome: "failed", message: result.error };
      if (result.claimed) return { outcome: "claimed", credit: result.points, message: `签到成功 +${result.points} 积分` };
      return { outcome: "done", message: result.reason || "今天已经签到过了" };
    },
    async import(texts) {
      const chunks = Array.isArray(texts) ? texts : [texts];
      const results = [];
      const seen = new Set();
      for (const raw of chunks) {
        for (const line of String(raw || "").split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith("#")) continue;
          const r = await authorizePaste({ token: trimmed });
          if (r.type !== "success") {
            results.push({ type: "failed", error: r.error });
            continue;
          }
          if (seen.has(r.key)) continue;
          seen.add(r.key);
          results.push(r);
        }
      }
      return results;
    },
    importFrom: "每行一段 token（operationToken / x-token）",
    importFroms: { en: "One token per line" },
  };

  return {
    config,
    auth,
    provider: {
      id: provider,
      async models(current) {
        const base = current?.models && typeof current.models === "object" ? current.models : teleagentModelTable();
        return applyHealth(base, health.snapshot().dead);
      },
    },
    diagnostics: {
      snapshot() {
        return {
          provider,
          version: VERSION,
          options: { ...opts },
          gates: gates.limiter.stats(),
          breaker: gates.breaker.stats(),
          health: health.snapshot(),
          relayKey: { source: relayKeyOf().source },
          accounts: Object.keys(loadStore().accounts).length,
        };
      },
    },
  };
}

// ==============================================================================
// 合并插件：一张卡、一个 provider、两条线、10 个模型
// ==============================================================================
//
// 为什么要在插件层合并：magpie 的 GUI 一张卡 = 一个 provider，`provider set`
// 没有任何「合卡」键（family 只影响 `magpie visible` 的折叠）。所以要让「天翼AI」
// 只占一行，只能真的只声明一个 provider，把两套上游藏在它的 loader 里：
//
//   · 模型名 chat-*  → 网页版（agent.teleai.com.cn，两步 HMAC 签名，token 登录态）
//   · 其它模型       → 开放平台（api-maas.teleai.com.cn/v1，API Key）
//
// 两种登录方式同挂一张卡（3 个 method），账号可以混着存；网页 token 另有本地
// store 兜底，因此宿主选中的是 Key 账号时，chat-* 请求仍能拿到 token。

const UNIFIED_NAME = "天翼AI 双区（开放平台 + 网页版）";

/** 网页版模型（chat-*）走 agent.teleai.com.cn，其余走开放平台。 */
function isWebModel(model) {
  const id = String(model || "").trim();
  if (!id) return false;
  return TELEAGENT_MODEL_IDS.includes(id) || /^chat-/i.test(id);
}

function makeUnifiedPlugin(options) {
  const opts = readOptions(options);
  const provider = opts.providerId;
  const keyPart = makeKeyPlugin(options);
  const webPart = makeWebPlugin(options);

  // 网页侧凭据兜底：宿主给的账号可能是 API Key，不是三段式 token
  const storeTokenAuth = () => {
    const store = loadStore();
    const accounts = store.accounts && typeof store.accounts === "object" ? store.accounts : {};
    const current = store.current && accounts[store.current] ? store.current : Object.keys(accounts)[0];
    const account = current ? accounts[current] : undefined;
    const token = String(account?.token || "").trim();
    if (!token) return undefined;
    return { key: token, accountId: account.accountId || tokenFingerprint(token), metadata: { ...account, token } };
  };

  const config = async (cfg) => {
    if (!cfg || typeof cfg !== "object") return;
    cfg.provider = cfg.provider && typeof cfg.provider === "object" ? cfg.provider : {};
    const keyCfg = { provider: {} };
    const webCfg = { provider: {} };
    await keyPart.config(keyCfg);
    await webPart.config(webCfg);
    const slot = (cfg.provider[provider] = cfg.provider[provider] && typeof cfg.provider[provider] === "object" ? cfg.provider[provider] : {});
    slot.name ??= UNIFIED_NAME;
    slot.npm ??= SDK;
    slot.api ??= opts.inferBase;
    slot.models = {
      ...(keyCfg.provider[opts.providerId]?.models || {}),
      ...(webCfg.provider[opts.webProviderId]?.models || {}),
      ...(slot.models || {}),
    };
  };

  const loader = async (getAuth) => {
    const keyLoader = await keyPart.auth.loader(getAuth);
    const webLoader = await webPart.auth.loader(async () => {
      let authValue;
      try {
        authValue = await getAuth();
      } catch {
        authValue = undefined;
      }
      const token = String(authValue?.metadata?.token || authValue?.key || "");
      if (token.split(".").length === 3) return authValue;
      return storeTokenAuth() || authValue;
    });
    return {
      baseURL: opts.inferBase,
      apiKey: "",
      headers: {},
      async fetch(input, init) {
        const { url, method } = normalizeRequest(input, init);
        const tail = tailOf(url);
        if (method === "GET" && isModelsPath(tail)) {
          return modelsResponse({ ...staticModelTable(), ...teleagentModelTable() });
        }
        let body = init?.body ?? "";
        if (body instanceof Uint8Array) body = new TextDecoder().decode(body);
        if (body && typeof body === "object") body = JSON.stringify(body);
        return isWebModel(modelOf(body)) ? webLoader.fetch(input, init) : keyLoader.fetch(input, init);
      },
    };
  };

  // 两套登录方式同挂一张卡：authorize 结果统一改写成本 provider
  const wrapMethod = (method) => ({
    ...method,
    authorize: async (inputs, ctx) => {
      const result = await method.authorize(inputs, ctx);
      return result && result.type === "success" ? { ...result, provider } : result;
    },
  });

  const mergeUsage = (parts) => {
    const live = parts.filter((p) => p?.usage && !p.usage.error);
    if (!live.length) return parts.map((p) => p?.usage).find(Boolean);
    const windows = live.flatMap(({ label, usage }) =>
      (usage.windows || []).map((w) => ({ ...w, label: `${label} · ${w.label}` })),
    );
    const notes = live.flatMap(({ label, usage }) => {
      const list = Array.isArray(usage.note) ? usage.note : usage.note ? [usage.note] : [];
      return list.map((n) => `${label}：${n}`);
    });
    return { plan: "天翼AI 双区", windows, ...(notes.length ? { note: notes } : {}) };
  };

  const auth = {
    provider,
    maxConcurrency: Math.max(opts.maxConcurrency, opts.webMaxInFlight),
    methods: [...keyPart.auth.methods.map(wrapMethod), ...webPart.auth.methods.map(wrapMethod)],
    loader,
    async refresh(authValue) {
      const result = await webPart.auth.refresh(authValue);
      return result && result.type === "success" ? { ...result, provider } : result;
    },
    async usage(getAuth) {
      const parts = [];
      for (const [label, part] of [
        ["开放平台", keyPart],
        ["网页版", webPart],
      ]) {
        try {
          parts.push({ label, usage: await part.auth.usage(getAuth) });
        } catch (e) {
          parts.push({ label, usage: usageError(errorText(e)) });
        }
      }
      return mergeUsage(parts);
    },
    async checkin(getAuth) {
      if (!webPart.auth.checkin) return { outcome: "ineligible", message: "当前线路不支持签到" };
      return webPart.auth.checkin(async () => {
        let authValue;
        try {
          authValue = await getAuth();
        } catch {
          authValue = undefined;
        }
        const token = String(authValue?.metadata?.token || authValue?.key || "");
        if (token.split(".").length === 3) return authValue;
        const stored = storeTokenAuth();
        if (stored) return stored;
        // 开放平台 Key 不是门户 JWT：没有网页登录态时明确跳过，绝不拿 Key 调签到接口。
        return { key: "", accountId: authValue?.accountId || "", metadata: {} };
      });
    },
    async import(texts) {
      return keyPart.auth.import(texts);
    },
    importFrom: "每行一把开放平台 API Key（网页版 token 请用「粘贴 token」登录）",
    importFroms: { en: "One open-platform API key per line (paste a token to sign in the web side)" },
  };

  return {
    config,
    auth,
    provider: {
      id: provider,
      async models(current) {
        const base = current?.models && typeof current.models === "object" ? current.models : undefined;
        return { ...staticModelTable(), ...teleagentModelTable(), ...(base || {}) };
      },
    },
    diagnostics: {
      snapshot() {
        return {
          provider,
          version: VERSION,
          merged: true,
          modelCount: { key: Object.keys(staticModelTable()).length, web: Object.keys(teleagentModelTable()).length },
          options: { ...opts },
          accounts: Object.keys(loadStore().accounts || {}).length,
        };
      },
    },
  };
}

export const TeleAIPlugin = async (_ctx = {}, options = {}) => makeUnifiedPlugin(options);

export const _internal = Object.freeze({
  readOptions,
  makeKeyPlugin,
  makeWebPlugin,
  makeUnifiedPlugin,
  isWebModel,
  VERSION,
  PROVIDER,
  WEB_PROVIDER,
  UNIFIED_NAME,
  TELEAGENT_MODEL_IDS,
  staticModelTable,
  teleagentModelTable,
});
