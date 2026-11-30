// scripts/check.mjs — 发版契约自检（exit 0/1）。test 管行为，这里管「装上去能用」。
//
// 检查项：
//   1. 入口只导出两个工厂 + 非函数 _internal（导出函数都会被宿主当插件实例）
//   2. package.json：magpie 字段、engines、files 白名单
//   3. registry-entry.json：双语 summary
//   4. README / LICENSE / CHANGELOG 存在
//   5. src 无 BOM、无非法 UTF-8、无字面 U+FFFD

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const failures = [];

const check = (ok, message) => {
  console.log(`${ok ? "✓" : "✗"} ${message}`);
  if (!ok) failures.push(message);
};

// 1) 入口导出
const mod = await import(pathToFileURL(join(ROOT, "index.mjs")).href);
const functions = Object.keys(mod).filter((k) => typeof mod[k] === "function");
check(
  functions.sort().join(",") === "TeleAIPlugin,TeleAgentWebPlugin",
  `入口只导出 TeleAIPlugin + TeleAgentWebPlugin（实际：${functions.join(",")}）`,
);
check(typeof mod._internal === "object", "_internal 是对象（不是函数）");

// 2) package.json
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
check(pkg.name === "magpie-teleai", `包名 magpie-teleai（实际 ${pkg.name}）`);
check(typeof pkg.magpie?.name === "string" && pkg.magpie.name.length > 0, "magpie.name 存在");
check(Number.isInteger(pkg.magpie?.maxConcurrency) && pkg.magpie.maxConcurrency >= 1, "magpie.maxConcurrency 合法");
check(Array.isArray(pkg.magpie?.panels) && pkg.magpie.panels.length === 0, "magpie.panels 为空数组（不挂面板）");
check(/^(>=|>|\^|~|=\s*)?2[23]\./.test(pkg.engines?.node || ""), "engines.node >= 22.x");
for (const f of pkg.files || []) {
  check(existsSync(join(ROOT, f)), `files 白名单存在：${f}`);
}

// 3) registry-entry.json
const entry = JSON.parse(readFileSync(join(ROOT, "registry-entry.json"), "utf8"));
check(typeof entry.summary?.zh === "string" && entry.summary.zh.length > 10, "registry summary.zh 存在");
check(typeof entry.summary?.en === "string" && entry.summary.en.length > 10, "registry summary.en 存在");
check(Array.isArray(entry.providers) && entry.providers.includes("teleai") && entry.providers.includes("teleagent-web"), "registry providers 双 provider");

// 4) 必备文档
for (const f of ["README.md", "LICENSE", "CHANGELOG.md"]) {
  check(existsSync(join(ROOT, f)), `文档存在：${f}`);
}

// 5) 编码：src/index 不许有 BOM / 非法 UTF-8 / 字面 U+FFFD
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const targets = ["index.mjs", "src", "tests"].flatMap((t) => {
  const p = join(ROOT, t);
  if (statSync(p).isFile()) return [p];
  return readdirSync(p)
    .filter((n) => n.endsWith(".mjs"))
    .map((n) => join(p, n));
});
for (const file of targets) {
  const buf = readFileSync(file);
  if (buf.subarray(0, 3).equals(BOM)) {
    check(false, `${file.replace(ROOT, "")} 带 BOM`);
    continue;
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    if (text.includes("\uFFFD")) check(false, `${file.replace(ROOT, "")} 含字面 U+FFFD`);
  } catch {
    check(false, `${file.replace(ROOT, "")} 非法 UTF-8`);
  }
}

console.log(failures.length ? `\n✗ ${failures.length} 项不通过` : "\n✓ 发版契约全部通过");
process.exit(failures.length ? 1 : 0);
