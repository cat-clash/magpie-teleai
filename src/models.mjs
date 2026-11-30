// src/models.mjs — 模型目录：静态表打底，在线 /v1/models 覆盖，健康快照隐藏死模型。
//
// 静态表的意义：GET /v1/models 需要 Key，GUI 首次渲染、`magpie provider test` 早期
// 都可能拿不到鉴权态；没有静态兜底，界面会空白一片（qiniu/free-pool 两个插件的共同教训）。

import { MODELS_URL, STATIC_MODELS } from "./config.mjs";
import { apiFetch } from "./http.mjs";

/** 平铺一个模型条目的最终形状（magpie 认这些字段）。 */
export function modelEntry(id, entry = {}, { priceInput = 0, priceOutput = 0 } = {}) {
  const limit = entry.limit || {};
  const context = Number(limit.context) || 32_768;
  const output = Number(limit.output) || Math.min(8_192, context);
  const modalities = entry.modalities || { input: ["text"], output: ["text"] };
  const out = {
    name: entry.name || id,
    limit: { context, output },
    reasoning: entry.reasoning === true,
    tool_call: entry.tool_call !== false,
    modalities: {
      input: Array.isArray(modalities.input) && modalities.input.length ? [...modalities.input] : ["text"],
      output: Array.isArray(modalities.output) && modalities.output.length ? [...modalities.output] : ["text"],
    },
    attachment: entry.attachment === true,
  };
  if (priceInput > 0 || priceOutput > 0) {
    out.cost = { input: priceInput, output: priceOutput, cache: { read: 0, write: 0 } };
  }
  if (entry.status) out.status = entry.status;
  return out;
}

/** 静态模型表（永不联网）。 */
export function staticModelTable({ priceInput = 0, priceOutput = 0, live = {} } = {}) {
  const table = {};
  const ids = new Set([...Object.keys(STATIC_MODELS), ...Object.keys(live || {})]);
  for (const id of ids) {
    const entry = { ...(STATIC_MODELS[id] || {}), ...(live?.[id] || {}) };
    table[id] = modelEntry(id, entry, { priceInput, priceOutput });
  }
  return table;
}

/**
 * 解析上游 /v1/models。TeleAI 是 OpenAI 兼容形状 {object:"list",data:[{id,…}]}，
 * 但也容忍裸数组 / {models:[…]}（中转站常见）。
 */
export function parseLiveModels(json, { priceInput = 0, priceOutput = 0 } = {}) {
  const list = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
  const table = {};
  for (const item of list) {
    const id = typeof item === "string" ? item : String(item?.id || item?.model || "").trim();
    if (!id) continue;
    const context = Number(item?.context_length ?? item?.context_window ?? item?.limit?.context ?? 0) || 0;
    const output = Number(item?.max_tokens ?? item?.limit?.output ?? 0) || 0;
    table[id] = modelEntry(
      id,
      {
        name: String(item?.name || item?.display_name || id),
        limit: { context: context || STATIC_MODELS[id]?.limit?.context || 32_768, output: output || STATIC_MODELS[id]?.limit?.output || 8_192 },
        reasoning: item?.reasoning === true || STATIC_MODELS[id]?.reasoning === true,
        tool_call: item?.tool_call !== false,
        modalities: item?.modalities || STATIC_MODELS[id]?.modalities,
      },
      { priceInput, priceOutput },
    );
  }
  return table;
}

/** 拉在线模型表；401/403 时去掉 Authorization 再试一次，仍失败则返回 undefined。 */
export async function fetchLiveModels({ apiKey, base = MODELS_URL, signal, fetchImpl, priceInput = 0, priceOutput = 0 }) {
  const attempt = async (headers) => {
    const res = await apiFetch(base, { method: "GET", headers, timeoutMs: 15_000, signal, fetchImpl });
    if (!res.ok) throw Object.assign(new Error(`models HTTP ${res.status}`), { status: res.status });
    return parseLiveModels(await res.json(), { priceInput, priceOutput });
  };
  if (apiKey) {
    try {
      return await attempt({ authorization: `Bearer ${apiKey}` });
    } catch (e) {
      if (![401, 403].includes(Number(e?.status))) {
        /* 其它错误继续走匿名兜底 */
      }
    }
  }
  try {
    return await attempt({});
  } catch {
    return undefined;
  }
}

/** 把健康快照里的死模型标成 deprecated（构造新对象，别原地改缓存）。 */
export function applyHealth(table, dead = []) {
  if (!table || !dead.length) return table;
  const out = { ...table };
  for (const id of dead) if (out[id]) out[id] = { ...out[id], status: "deprecated" };
  return out;
}

export function activeCount(table) {
  return Object.values(table || {}).filter((m) => m?.status !== "deprecated").length;
}

export { MODELS_URL };
