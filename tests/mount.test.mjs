import test from "node:test";
import assert from "node:assert/strict";

import { TeleAIPlugin, _internal } from "../index.mjs";
import { PROVIDER } from "../src/config.mjs";
const WEB_PROVIDER = _internal.WEB_PROVIDER;

test("入口只导出 1 个工厂 + 非函数 _internal（一张卡 = 一个 provider）", async () => {
  const mod = await import("../index.mjs");
  const functions = Object.keys(mod).filter((k) => typeof mod[k] === "function");
  assert.deepEqual(functions, ["TeleAIPlugin"], "合并后只暴露一个插件实例，否则 GUI 会长出第二张卡");
  assert.ok(typeof _internal === "object");
});

test("合并插件：一个 provider、两套登录方式、10 个模型", async () => {
  const plugin = await TeleAIPlugin({}, {});
  assert.equal(plugin.auth.provider, PROVIDER);
  assert.equal(plugin.provider.id, PROVIDER);
  const types = plugin.auth.methods.map((m) => m.type).sort();
  assert.deepEqual(types, ["api", "api", "oauth"], "开放平台 Key + 粘贴 token + 浏览器登录");
  const cfg = { provider: {} };
  await plugin.config(cfg);
  const models = Object.keys(cfg.provider[PROVIDER].models);
  assert.equal(models.length, 10, `应为 5 开放平台 + 5 网页版：${models.join(",")}`);
  assert.ok(models.includes("xing-vl2.0") && models.includes("chat-nano"));
  assert.equal(cfg.provider[PROVIDER].name, _internal.UNIFIED_NAME);
  assert.equal(cfg.provider[WEB_PROVIDER], undefined, "不许再冒出第二个 provider");
});

test("模型分流判据：chat-* 走网页版，其余走开放平台", () => {
  assert.equal(_internal.isWebModel("chat-flash"), true);
  assert.equal(_internal.isWebModel("chat-nano"), true);
  assert.equal(_internal.isWebModel("xing4.1-preview"), false);
  assert.equal(_internal.isWebModel("telechat3-438b-a24b"), false);
  assert.equal(_internal.isWebModel(""), false);
});

test("内部工厂仍可单独实例化（测试与回退用）", async () => {
  const web = await _internal.makeWebPlugin({});
  assert.equal(web.auth.provider, WEB_PROVIDER);
  assert.equal(web.auth.methods.length, 2);
  assert.equal(typeof web.auth.checkin, "function");
  const key = await _internal.makeKeyPlugin({});
  assert.equal(key.auth.provider, PROVIDER);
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
  const plugin = await _internal.makeWebPlugin({});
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
