// src/errors.mjs — 上游错误信封解析 + 分档（决定宿主是「换号」还是「换模型」）。
//
// TeleAI 开放平台走的是 EOP 网关，错误体**不是** OpenAI 形状：
//   {"path":"/aipaas/lm/api/plan/v1/chat/completions","code":"10011022","method":"POST",
//    "success":false,"errorType":"REQUEST_REJECTED","requestId":"…","httpStatus":401,
//    "message":"协议入口 API Key 无效","timestamp":1796059176715}
// 响应头同时给：X-Error-Code / X-Error-Message(URL 编码) / Trace-Id / X-Eop-Request-Id。
// 所以两个形状都要认，OpenAI 兼容层（有的中转站会包一层）也不能漏。

export const TELEAI_CODE = {
  KEY_EMPTY: "10011021",
  KEY_INVALID: "10011022",
};

const CLIP = 240;

function clip(text, n = CLIP) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function decodeHeader(value) {
  const raw = String(value || "");
  if (!raw) return "";
  try {
    return decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    return raw;
  }
}

/**
 * 解析任意上游错误体 → { code, message, errorType, requestId, traceId, shape }
 * @param {number} status
 * @param {string} text   响应正文（可能为空）
 * @param {Headers|Record<string,string>} [headers]
 */
export function parseUpstreamError(status, text, headers) {
  const head = (name) => {
    if (!headers) return "";
    if (typeof headers.get === "function") return String(headers.get(name) || "");
    const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? String(headers[key] ?? "") : "";
  };
  const traceId = head("trace-id") || head("x-eop-request-id");
  const headerCode = head("x-error-code");
  const headerMessage = decodeHeader(head("x-error-message"));

  const parsed = text && typeof text === "string" ? safeJson(text) : undefined;
  if (parsed && typeof parsed === "object") {
    // OpenAI 形状
    if (parsed.error && typeof parsed.error === "object") {
      return {
        shape: "openai",
        code: String(parsed.error.code || headerCode || ""),
        message: String(parsed.error.message || headerMessage || ""),
        errorType: String(parsed.error.type || ""),
        requestId: String(parsed.error.request_id || traceId || ""),
        traceId,
        status,
      };
    }
    // EOP 网关形状
    if ("success" in parsed || "errorType" in parsed || "httpStatus" in parsed) {
      return {
        shape: "teleai",
        code: String(parsed.code || headerCode || ""),
        message: String(parsed.message || headerMessage || ""),
        errorType: String(parsed.errorType || ""),
        requestId: String(parsed.requestId || traceId || ""),
        traceId,
        path: String(parsed.path || ""),
        status: Number(parsed.httpStatus) || status,
      };
    }
  }
  return {
    shape: "text",
    code: headerCode,
    message: headerMessage || clip(text),
    errorType: "",
    requestId: traceId,
    traceId,
    status,
  };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const BILLING_RE = /欠费|余额不足|额度不足|已用尽|停用|已暂停|账户异常|billing|suspended|arrears|overdue|insufficient|quota exceeded/i;
const MODEL_MISSING_RE = /模型不存在|模型未开通|模型不支持|无此模型|不存在该模型|model[_ ]not[_ ]found|no such model|is not available|unsupported model|invalid model/i;
const RATE_RE = /限流|频率|请求过多|太快|rate limit|too many requests|throttl/i;

/**
 * 非 2xx 的处置裁决。
 * @returns {{pass:true, signIn?:string, errorClass:string} |
 *           {pass:false, status:number, body:object, headers:Record<string,string>, signIn?:string, errorClass:string}}
 */
export function classifyResponse(status, text, options = {}) {
  const info = options.info || parseUpstreamError(status, text, options.headers);
  const cap = Math.min(3600, Math.max(30, Number(options.retryAfterCap) || 900));
  const headerRetry = Number(options.retryAfterSeconds) || 0;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const raw = `${info.message || ""} ${text || ""}`;

  const rateLimited = (retryAfter, code, message) => ({
    pass: false,
    status: 429,
    errorClass: "account",
    body: { error: { message, type: "rate_limit_error", code } },
    headers: { "retry-after": String(Math.min(cap, Math.max(5, Math.round(retryAfter)))) },
  });

  // 401：先分清「插件没把 Key 带上」和「Key 本身失效」
  if (status === 401) {
    const pluginBug = info.code === TELEAI_CODE.KEY_EMPTY || /api key 不能为空|missing (api )?key|no api key/i.test(raw);
    if (pluginBug) {
      return {
        pass: false,
        status: 500,
        errorClass: "plugin",
        body: { error: { message: `插件没能把 API Key 附到请求上（${info.code || "missing_key"}）`, type: "magpie_error", code: "missing_credential" } },
        headers: {},
      };
    }
    return { pass: true, signIn: "expired", errorClass: "account" };
  }

  // 429：上游限流。有 retry-after 用上游的（夹到 cap），没有就 60 秒
  if (status === 429 || RATE_RE.test(raw) === true && status >= 400 && status < 500 && !MODEL_MISSING_RE.test(raw)) {
    const retryAfter = headerRetry > 0 ? headerRetry : 60;
    const trace = info.requestId || info.traceId ? `（requestId: ${info.requestId || info.traceId}）` : "";
    return rateLimited(
      retryAfter,
      "account_rate_limited",
      `天翼AI 触发限流（按 Key 计，换 Key 有效），${Math.min(cap, Math.max(5, Math.round(retryAfter)))} 秒后可重试。原始错误：${clip(info.message || text)}${trace}`,
    );
  }

  // 模型级：判 404，别让宿主以为账号坏了（账号级与模型级混判是 BUG #2 的根因）。
  // 必须排在「欠费/未开通」之前：「模型未开通」是模型级，「账户未开通」才是账号级。
  if (MODEL_MISSING_RE.test(raw) && status >= 400 && status < 500) {
    return {
      pass: false,
      status: 404,
      errorClass: "model",
      signIn: "kept",
      body: {
        error: {
          message: `上游没有这个模型或未对你开通：${clip(info.message || text)}`,
          type: "not_available_error",
          code: info.code || "model_not_found",
        },
      },
      headers: {},
    };
  }

  // 余额/欠费/停用：改写成 429，让宿主换号（裸 403 会被当「账号被拒」而直接报错）
  if (BILLING_RE.test(raw) && status >= 400 && status < 500) {
    return {
      pass: false,
      status: 429,
      errorClass: "account",
      body: {
        error: {
          message: `天翼AI 账号处于受限状态（欠费/额度用尽/未开通），换号或充值后重试。原始错误：${clip(info.message || text)}`,
          type: "insufficient_quota",
          code: "arrears",
        },
      },
      headers: { "retry-after": String(Math.min(cap, 600)) },
    };
  }

  // 5xx：上游抖动，不当作账号失败；relay 层已在重试链里消化，走到这里是重试耗尽
  if (status >= 500) {
    return {
      pass: false,
      status,
      errorClass: "upstream",
      body: {
        error: {
          message: `天翼AI 上游故障（HTTP ${status}），已重试仍失败。原始错误：${clip(info.message || text)}`,
          type: "api_error",
          code: info.code || "upstream_error",
        },
      },
      headers: headerRetry > 0 ? { "retry-after": String(Math.min(cap, headerRetry)) } : { "retry-after": "30" },
    };
  }

  // 其余 4xx（参数错误、内容审核…）：原样给用户，不切号
  return { pass: true, errorClass: "request" };
}

/** 该状态码是否值得同账号重试（还没产出任何内容，重发不会双倍计费）。 */
export function isTransient(status) {
  return status === 408 || status === 425 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

/** 从响应头取 retry-after（秒）。支持数字与 HTTP-date。 */
export function retryAfterSeconds(headers, nowMs = Date.now()) {
  if (!headers) return 0;
  const get = (name) => (typeof headers.get === "function" ? headers.get(name) : headers[name]);
  const raw = get("retry-after");
  if (raw === undefined || raw === null || raw === "") return 0;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0) return n;
  const at = Date.parse(String(raw));
  if (Number.isFinite(at)) return Math.max(0, Math.round((at - nowMs) / 1000));
  return 0;
}

export function errorClassOf(status, verdict) {
  if (verdict?.errorClass) return verdict.errorClass;
  if (status === 401) return "account";
  if (status === 404) return "model";
  if (status >= 500) return "upstream";
  return "request";
}
