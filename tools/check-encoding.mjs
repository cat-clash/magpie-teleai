// tools/check-encoding.mjs — 编码体检：BOM / 非法 UTF-8 / GBK-mojibake 三重扫描。
//
// 起因（2026-12-01 实测）：本机 `pwsh` 实际是 Windows PowerShell 5.1，ACP=936，
// `Get-Content | Set-Content -Encoding utf8` 会把 UTF-8 中文读成 GBK 再写成
// 「mojibake + ef bb bf」。Node 的 ESM 解析器遇到 BOM 直接报 Invalid or unexpected token。
//
// 用法：
//   node tools/check-encoding.mjs                # 扫当前仓库
//   node tools/check-encoding.mjs ../other       # 扫指定目录
// 退出码：0 干净 / 1 有问题（CI 可直接用）

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(process.argv[2] || ".");
const ARGS = process.argv.slice(2).map((p) => resolve(p));
// 兼容传目录或单文件（旧版传文件会「扫描 0 个」假通过，已修）
const TARGETS = ARGS.length ? ARGS : [ROOT];
const SKIP_DIRS = new Set(["node_modules", ".git", "_ref", ".local", "dist", "build", ".cache"]);
const TEXT_EXT = /\.(mjs|cjs|js|ts|json|jsonc|md|txt|yml|yaml|ps1|sh|cmd|bat|html|css|svg)$/i;
const MAX_BYTES = 4 * 1024 * 1024;

// 典型 GBK→UTF-8 误解码产物。
// 注意：`浣`（浣熊）、`涓`（涓滴）等字在正常中文里也会出现，所以靠「同一文件出现 ≥3 次」判问题，
// 且把最容易被误判的字排除掉（实测 magpie-raccoon 的「商汤小浣熊」就被误报过一次）。
const MOJIBAKE = [
  "锛", "銆", "鈥", "鏂", "鐨", "璁", "鍜", "骞", "寰", "鎴", "鍦", "闄", "缂", "鍑", "鏄", "鍚", "涓枃", "鎺",
];

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

// 白名单：文件内容**本身就在讨论** U+FFFD / 乱码，或代码里**本来就有** "U+FFFD" 字面量
// （lone-surrogate 兜底、乱码诊断文档、抓包 bundle），不算损坏
const ALLOW_FFFD = new Set([
  "KNOWN_ISSUES.md",
  "magpie-marvis-final/docs/mojibake-diagnosis.md",
  "_audit/1111/docs/mojibake-diagnosis.md",
  "api-registrar/dash_js/_intlify_Bn0PPQ7Q_js.js",
  "api-registrar/or_chunks/0c0hxoamwjsbw.js",
  "api-registrar/or_chunks/3je91mn1zq-ek.js",
  "api-registrar/zcode-research/pe.064.js",
  "api-registrar/zcode-research/pe.071.js",
  "api-registrar/zcode-research/pe.072.js",
  "api-registrar/zcode-research/pe.094.js",
  "api-registrar/zcode-research/pe.098.js",
  "api-registrar/_scout_hero_main.js",
]);
// 第三方产物（Chrome 扩展目录、vendor 库、仓库快照）：BOM/怪字符只提示不算失败
const VENDOR_HINTS = ["_chrome_profile", "maas_assets", "katex.min", "repos/", "llms-full.txt", "_dsh-purge-inspect/package"];
// 调试/抓取/转储产物：内容本来就是残缺字节流或 PS 重定向 dump，只提示不算失败
const DEBUG_HINTS = [
  "_re/", "_audit/", "_marvis_backup", "temp/", "sse_out",
  "host.txt", "hostcore.txt", "ph.txt", "host.js.txt", "plugin-host.txt",
  "ts_diag", "raw_config.txt", "raw_free", "_tiger_inbox_scan", "login-bundle",
  "encoding-fix-report.txt", "snap_R1.json", "snap_R2.json", "call_00_",
  "events.json", "iproyal_probe.json", "thordata_register.json", "thordata_dashboard.json",
];

function isVendor(rel) {
  return VENDOR_HINTS.some((h) => rel.includes(h));
}
function isDebug(rel) {
  return DEBUG_HINTS.some((h) => rel.includes(h));
}

function targetsOf(arg) {
  try {
    if (statSync(arg).isFile()) return [arg];
  } catch {
    /* 不存在 */
  }
  const out = [];
  walk(arg, out);
  return out;
}

function walk(dir, out = []) {
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      walk(join(dir, e.name), out);
    } else if (e.isFile() && TEXT_EXT.test(e.name)) {
      out.push(join(dir, e.name));
    }
  }
  return out;
}

const problems = [];
const files = [];

for (const root of TARGETS) {
  for (const file of targetsOf(root)) {
    if (files.includes(file)) continue;
    files.push(file);
  }
}

for (const file of files) {
  let buf;
  try {
    if (statSync(file).size > MAX_BYTES) continue;
    buf = readFileSync(file);
  } catch {
    continue;
  }
  const rel = relative(ROOT, file).replace(/\\/g, "/");
  const vendor = isVendor(rel);
  const debug = isDebug(rel);

  if (buf.subarray(0, 3).equals(BOM)) {
    problems.push({ file: rel, kind: "bom", detail: "文件以 UTF-8 BOM 开头（PS 5.1 的 -Encoding utf8 会加）", vendor, debug });
  }

  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    problems.push({ file: rel, kind: "invalid-utf8", detail: "不是合法 UTF-8（多半被按 GBK 写过）", vendor, debug });
    continue;
  }

  if (text.includes("\uFFFD") && !ALLOW_FFFD.has(rel)) {
    problems.push({ file: rel, kind: "replacement-char", detail: "含 U+FFFD 替换字符（解码时丢过字节）", vendor, debug });
  }

  const hits = MOJIBAKE.filter((m) => text.includes(m));
  if (hits.length) {
    // 单次出现可能是引用的真实中文（比如本文件自己的注释），三次以上才判问题
    const counts = hits.map((m) => ({ m, n: text.split(m).length - 1 }));
    const strong = counts.filter((c) => c.n >= 3);
    if (strong.length) {
      problems.push({
        file: rel,
        kind: "mojibake",
        detail: `疑似 GBK-mojibake：${strong.map((c) => `${c.m}×${c.n}`).join(", ")}`,
        vendor,
        debug,
      });
    }
  }
}

const real = problems.filter((p) => !p.vendor && !p.debug);
const vendor = problems.filter((p) => p.vendor);
const debug = problems.filter((p) => p.debug && !p.vendor);

if (!real.length) {
  console.log(`✓ 编码体检通过：扫描 ${files.length} 个文本文件，无 BOM / 无非法 UTF-8 / 无 mojibake`);
  if (vendor.length) console.log(`ℹ 第三方产物（Chrome 扩展/vendor）${vendor.length} 处提示，不影响判定`);
  if (debug.length) console.log(`ℹ 调试/抓取产物 ${debug.length} 处提示，不影响判定`);
  process.exit(0);
}

console.error(`✗ 编码体检发现 ${real.length} 处问题（另有 vendor ${vendor.length} / debug ${debug.length} 处提示）：`);
for (const p of real) console.error(`  [${p.kind}] ${p.file} — ${p.detail}`);
console.error("\n先跑修复器：node tools/fix-encoding.mjs .（BOM 剥离 / GBK→UTF-8 / UTF-16→UTF-8 自动修，其余上报人工）");
process.exit(1);
