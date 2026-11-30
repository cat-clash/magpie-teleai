import test from "node:test";
import assert from "node:assert/strict";

import { TeleAIPlugin, TeleAgentWebPlugin, _internal } from "../index.mjs";
import { PROVIDER } from "../src/config.mjs";
const WEB_PROVIDER = _internal.WEB_PROVIDER;

test("入口只导出两个工厂 + 非函数 _internal（导出函数都会被宿主当插件实例）", async () => {
  const mod = await import("../index.mjs");
  const functions = Object.keys(mod).filter((k) => typeof mod[k] === "function");
  assert.deepEqual(functions.sort(), ["TeleAIPlugin", "TeleAgentWebPlugin"]);
  assert.ok(typeof _internal === "object");
});

test("teleai 插件实例形状：config/auth/provider/diagnostics", async () => {
  const plugin = await TeleAIPlugin({}, {});
  assert.equal(typeof plugin.config, "function");
  assert.equal(plugin.auth.provider, PROVIDER);
  assert.ok(Array.isArray(plugin.auth.methods) && plugin.auth.methods.length >= 1);
  assert.equal(plugin.auth.methods[0].type, "api");
  assert.equal(typeof plugin.auth.loader, "function");
  assert.equal(typeof plugin.auth.usage, "function");
  assert.equal(plugin.provider.id, PROVIDER);
  assert.equal(typeof plugin.provider.models, "function");
  assert.equal(typeof plugin.diagnostics.snapshot, "function");
});

test("teleagent-web 插件实例形状：config/auth/provider/checkin/diagnostics", async () => {
  const plugin = await TeleAgentWebPlugin({}, {});
  assert.equal(typeof plugin.config, "function");
  assert.equal(plugin.auth.provider, WEB_PROVIDER);
  assert.equal(plugin.auth.methods.length, 2, "浏览器登录 + 粘贴 token");
  assert.equal(typeof plugin.auth.refresh, "function");
  assert.equal(typeof plugin.auth.checkin, "function");
  assert.equal(typeof plugin.auth.loader, "function");
  assert.equal(plugin.provider.id, WEB_PROVIDER);
  assert.equal(typeof plugin.provider.models, "function");
});

test("config 钩子：只补缺，不重置用户改过的字段", async () => {
  const plugin = await TeleAIPlugin({}, {});
  const cfg = {
    provider: {
      teleai: { name: "我改过的名字", api: "https://custom.example/v1", models: { "TeleChat3-438B-A24B": { name: "自定义" } } },
    },
  };
  await plugin.config(cfg);
  const slot = cfg.provider.teleai;
  assert.equal(slot.name, "我改过的名字", "用户名字必须保留");
  assert.equal(slot.api, "https://custom.example/v1", "用户 api 必须保留");
  assert.equal(slot.npm, "@ai-sdk/openai-compatible");
  assert.ok(slot.models["TeleChat3-438B-A24B"]);
  assert.equal(slot.models["TeleChat3-438B-A24B"].name, "自定义", "用户模型字段优先");
  assert.ok(slot.models["xing4.0-29b-a4b"], "默认表新增项要自动补进来（上游真实 id 全小写）");
});

test("模型 id 归一：console 展示名 → 上游真实小写 id", async () => {
  const { canonicalModelId } = await import("../src/config.mjs");
  assert.equal(canonicalModelId("TeleChat3-438B-A24B"), "telechat3-438b-a24b");
  assert.equal(canonicalModelId("xing-vl2.0"), "xing-vl2.0", "视觉模型已在静态表");
  assert.equal(canonicalModelId("Xing4.0-29B-A4B"), "xing4.0-29b-a4b");
  assert.equal(canonicalModelId("不认识的模型"), "不认识的模型", "不认识的原样返回，不误伤");
});

test("config 钩子：全新 provider 时全量给齐", async () => {
  const plugin = await TeleAgentWebPlugin({}, {});
  const cfg = { provider: {} };
  await plugin.config(cfg);
  const slot = cfg.provider[WEB_PROVIDER];
  assert.ok(slot.name && slot.npm && slot.api && slot.models);
  assert.ok(slot.models["chat-pro"] && slot.models["chat-nano"]);
});

test("readOptions 夹紧：越界回落默认/夹到上限", () => {
  const opts = _internal.readOptions({ rpm: 1e9, tpm: -5, retryMax: 99, pacingMinMs: -1, breakerCooldownMs: 0, providerId: "BAD ID!" });
  assert.equal(opts.rpm, 100_000, "rpm 夹到上限");
  assert.equal(opts.tpm, 0, "tpm 负值夹到 0（=关）");
  assert.equal(opts.retryMax, 5);
  assert.equal(opts.pacingMinMs, 0);
  assert.equal(opts.breakerCooldownMs, 1000, "冷却夹到下限 1s");
  assert.equal(opts.providerId, "teleai", "非法 providerId 回落默认");
  assert.ok(opts.webMaxInFlight >= 1 && opts.webMaxInFlight <= 8);
});
