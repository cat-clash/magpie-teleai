// tools/_upstream_bench.mjs — 绕开宿主与闸，直接用插件自己的 forwardTeleagent 打上游，
// 对比「上游本身在 N 并发下有多慢」vs「闸把它拖到多慢」。
//
// 用法：node tools/_upstream_bench.mjs [--conc 5] [--gates on|off]

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { forwardTeleagent } from "../src/teleagent-relay.mjs";
import { createLimiter } from "../src/limits.mjs";

const args = process.argv.slice(2);
const argOf = (k, d) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : d;
};
const CONC = Number(argOf("--conc", "5"));
const GATES = argOf("--gates", "on") === "on";

const store = path.join(os.homedir(), ".local", "share", "magpie-teleai", "accounts.json");
const raw = JSON.parse(fs.readFileSync(store, "utf8"));
const bank = raw?.accounts && typeof raw.accounts === "object" ? raw.accounts : {};
const currentId = raw?.current || Object.keys(bank)[0];
const web = bank[currentId] || {};
const token = web.token || web?.metadata?.token;
if (!token) {
  console.log("no token in store; keys:", Object.keys(web || {}).join(","));
  process.exit(1);
}
const deviceId = web?.deviceId || web?.metadata?.deviceId || "bench-device";
const installId = web?.installId || web?.metadata?.installId || "bench-install";

const limiter = createLimiter(
  GATES
    ? { rpm: 30, tpm: 60_000, maxInFlight: 2, minGapMs: 250, jitterMs: 150 }
    : { rpm: 0, tpm: 0, maxInFlight: 100, minGapMs: 0, jitterMs: 0 },
);

const body = JSON.stringify({
  model: "chat-flash",
  messages: [{ role: "user", content: "用两句话介绍你自己" }],
  max_tokens: 64,
  stream: false,
});

const t0 = Date.now();
const lat = [];
const statuses = {};
let calls = 0;

await Promise.all(
  Array.from({ length: CONC }, async () => {
    const s = Date.now();
    try {
      const res = await forwardTeleagent({
        body,
        cred: { token, apiKey: "bench", deviceId, installId, appVersion: "3.0.1" },
        fetchImpl: async (url, init) => {
          calls += 1;
          return fetch(url, init);
        },
        options: { limiter, accountKey: "upstream-bench", retryMax: 0 },
      });
      statuses[res.status] = (statuses[res.status] || 0) + 1;
    } catch (e) {
      statuses[`ERR:${String(e?.message || e).slice(0, 30)}`] = (statuses[`ERR:${String(e?.message || e).slice(0, 30)}`] || 0) + 1;
    }
    lat.push(Date.now() - s);
  }),
);

const total = Date.now() - t0;
lat.sort((a, b) => a - b);
const pick = (p) => lat[Math.min(lat.length - 1, Math.floor((p / 100) * lat.length))];
console.log(
  `闸=${GATES ? "on(250+150j, inflight=2)" : "off"} 并发=${CONC} 上游调用=${calls} 总耗时=${total}ms p50=${pick(50)}ms p95=${pick(95)}ms 状态=${JSON.stringify(statuses)}`,
);
