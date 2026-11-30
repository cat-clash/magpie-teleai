// tools/_smoke.mjs — 直接实例化两个插件并把 config 钩子跑一遍（不联网），
// 用来确认「宿主为什么没把 provider 写进 providers.json」：是工厂抛错，还是钩子形状不对。

import { TeleAIPlugin, TeleAgentWebPlugin } from "../index.mjs";

const cfg = { provider: {} };
const keyPlugin = await TeleAIPlugin({}, {});
const webPlugin = await TeleAgentWebPlugin({}, {});

console.log("key factory ok:", typeof keyPlugin.config === "function", "provider:", keyPlugin.provider?.id);
console.log("web factory ok:", typeof webPlugin.config === "function", "provider:", webPlugin.provider?.id);

await keyPlugin.config(cfg);
await webPlugin.config(cfg);

console.log("cfg.provider keys:", Object.keys(cfg.provider).join(", "));
for (const [id, slot] of Object.entries(cfg.provider)) {
  console.log(`  ${id}: name=${slot.name} npm=${slot.npm} api=${slot.api} models=${Object.keys(slot.models || {}).length}`);
}

// provider.models 钩子（宿主会调）
const keyModels = await keyPlugin.provider.models(undefined, { auth: undefined });
console.log("key models hook:", Object.keys(keyModels).length, Object.keys(keyModels).slice(0, 4).join(","));
const webModels = await webPlugin.provider.models(undefined, { auth: undefined });
console.log("web models hook:", Object.keys(webModels).length, Object.keys(webModels).join(","));

// auth 形状检查（宿主读这些字段）
for (const [label, plugin] of [["teleai", keyPlugin], ["teleagent-web", webPlugin]]) {
  const a = plugin.auth;
  console.log(`${label} auth:`, {
    provider: a.provider,
    maxConcurrency: a.maxConcurrency,
    methods: a.methods.map((m) => `${m.type}:${m.label}`).join(" | "),
    hasLoader: typeof a.loader === "function",
    hasUsage: typeof a.usage === "function",
    hasRefresh: typeof a.refresh === "function",
    hasCheckin: typeof a.checkin === "function",
  });
}
