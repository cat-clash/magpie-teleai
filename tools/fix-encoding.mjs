// tools/fix-encoding.mjs — 编码体检的**修复器**：只做可逆、确定性的修复，其余如实上报。
//
// 可自动修：
//   1. UTF-8 BOM      → 去掉（写回无 BOM 字节）
//   2. 非法 UTF-8     → 若整段能用 GBK(cp936) 无损解码 → 重编码为 UTF-8（无 BOM）
//   3. U+FFFD         → 白名单文件跳过；其余只上报（内容可能是真丢字节，不能瞎补）
//
// 只上报不修：
//   4. mojibake（GBK 误读产物）→ 反向编码需要 iconv，Node 内置无 GBK 编码器，只上报
//   5. vendor 白名单（第三方库/备份）→ 不上报也不修
//
// 用法：node tools/fix-encoding.mjs [dir...]
// 退出码：0 全部可修且已修 / 1 有上报项（不可自动修）→ CI 可接
// 每次运行把「修了什么/还有什么」写进 tools/encoding-fix-report.txt（追加）。

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { appendFileSync } from "node:fs";

const REPORT_FILE = join(import.meta.dirname, "encoding-fix-report.txt");
const ARGS = process.argv.slice(2).map((p) => resolve(p));
// 支持传目录（整树）或单文件；不传 = 当前目录
const TARGETS = ARGS.length ? ARGS : [resolve(".")];

const SKIP_DIRS = new Set(["node_modules", ".git", "_ref", ".local", "dist", "build", ".cache"]);
const TEXT_EXT = /\.(mjs|cjs|js|ts|json|jsonc|md|txt|yml|yaml|ps1|sh|cmd|bat|html|css|svg)$/i;
const MAX_BYTES = 8 * 1024 * 1024;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

const MOJIBAKE_STRONG = ["锛", "銆", "鈥", "鏂", "鐨", "璁", "鍜", "骞", "寰", "鎴", "鍦", "闄", "缂", "鍑", "鏄", "鍚"];
// 与 check-encoding.mjs 同一份白名单：内容本身就在讨论 U+FFFD / 代码里本来就有 "U+FFFD" 字面量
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
// 第三方产物（Chrome 扩展目录、vendor 库、仓库快照）：不上报也不修
const VENDOR_HINTS = ["_chrome_profile", "maas_assets", "katex.min", "node_modules", "repos/", "llms-full.txt", "_dsh-purge-inspect/package"];
// 调试/抓取/转储产物：内容本来就是残缺字节流或 PS 重定向 dump，只上报不修、不判失败
const DEBUG_HINTS = [
  "_re/", "_audit/", "_marvis_backup", "temp/", "sse_out",
  "host.txt", "hostcore.txt", "ph.txt", "host.js.txt", "plugin-host.txt",
  "ts_diag", "raw_config.txt", "raw_free", "_tiger_inbox_scan", "login-bundle",
  "encoding-fix-report.txt", "snap_R1.json", "snap_R2.json", "call_00_",
  "events.json", "iproyal_probe.json", "thordata_register.json", "thordata_dashboard.json",
];
// UTF-16/32 BOM：这类文件内容是完好的，只是编码不对，直接转 UTF-8（无 BOM）
const UTF16LE_BOM = Buffer.from([0xff, 0xfe]);
const UTF16BE_BOM = Buffer.from([0xfe, 0xff]);

function isDebug(rel) {
  return DEBUG_HINTS.some((h) => rel.includes(h));
}

function isVendor(rel) {
  return VENDOR_HINTS.some((h) => rel.includes(h));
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

let fixed = 0;
let reported = 0;
const details = [];
const visited = new Set();

function report(rel, kind, detail, { fixable } = {}) {
  if (isVendor(rel)) {
    details.push(`  [vendor-skip] ${rel} — ${detail}`);
    return;
  }
  if (isDebug(rel)) {
    details.push(`  [debug-skip] ${rel} — ${detail}（调试/抓取产物，只记录）`);
    return;
  }
  reported += 1;
  details.push(`  [${kind}] ${rel} — ${detail}${fixable ? "（已修）" : "（无法自动修，需人工）"}`);
}

function targetsOf(arg) {
  try {
    if (statSync(arg).isFile()) return [{ file: arg, rel: relative(resolve(arg), arg).replace(/\\/g, "/") || arg }];
  } catch {
    /* 不存在 */
  }
  const out = [];
  walk(arg, out);
  return out.map((file) => ({ file, rel: relative(arg, file).replace(/\\/g, "/") }));
}

for (const root of TARGETS) {
  for (const { file, rel } of targetsOf(root)) {
    if (visited.has(file)) continue;
    visited.add(file);
    let buf;
    try {
      if (statSync(file).size > MAX_BYTES) continue;
      buf = readFileSync(file);
    } catch {
      continue;
    }
    const hadBom = buf.subarray(0, 3).equals(BOM);
    const isUtf16le = buf.subarray(0, 2).equals(UTF16LE_BOM);
    const isUtf16be = buf.subarray(0, 2).equals(UTF16BE_BOM);
    if (isUtf16le || isUtf16be) {
      // UTF-16 带 BOM：内容完好，只是编码不对 → 转 UTF-8（无 BOM）
      try {
        const text16 = new TextDecoder(isUtf16le ? "utf-16le" : "utf-16be", { fatal: true }).decode(buf.subarray(2));
        writeFileSync(file, Buffer.from(text16, "utf8"));
        fixed += 1;
        report(rel, "utf16→utf8", `UTF-16${isUtf16le ? "LE" : "BE"} 转码为 UTF-8（无 BOM）`, { fixable: true });
      } catch {
        report(rel, "invalid-utf16", "UTF-16 解码失败，只能人工处理");
      }
      continue;
    }
    let text;
    let utf8Ok = true;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(hadBom ? 3 : 0));
    } catch {
      utf8Ok = false;
      try {
        text = new TextDecoder("gbk", { fatal: true }).decode(buf.subarray(hadBom ? 3 : 0));
      } catch {
        report(rel, "invalid-utf8", "GBK 也解不开，只能人工处理");
        continue;
      }
    }

    let changed = false;
    let out = buf;
    if (hadBom) {
      out = buf.subarray(3);
      changed = true;
    }
    if (!utf8Ok) {
      // 整段 GBK 解码成功 → 重编码为 UTF-8（无 BOM）
      out = Buffer.from(text, "utf8");
      changed = true;
    }
    if (text.includes("\uFFFD") && !ALLOW_FFFD.has(rel)) {
      report(rel, "replacement-char", "含 U+FFFD（真丢过字节，无法自动补）");
      continue;
    }
    const moji = MOJIBAKE_STRONG.filter((m) => text.split(m).length - 1 >= 3);
    if (moji.length) {
      report(rel, "mojibake", `疑似 GBK 误读产物：${moji.join(",")}`);
      continue;
    }
    if (changed) {
      writeFileSync(file, out);
      fixed += 1;
      report(rel, hadBom ? "bom" : "gbk→utf8", hadBom ? "去掉 UTF-8 BOM" : "GBK 重编码为 UTF-8", { fixable: true });
    }
  }
}

const summary = `[${new Date().toISOString()}] 修复 ${fixed} 个文件；仍上报 ${reported} 项\n${details.join("\n")}\n`;
appendFileSync(REPORT_FILE, summary);
console.log(`✓ 修复 ${fixed} 个文件（BOM 剥离 / GBK→UTF-8）`);
if (reported) {
  console.error(`✗ 仍有 ${reported} 项需人工处理（见 tools/encoding-fix-report.txt）：`);
  console.error(details.join("\n"));
  process.exit(1);
} else {
  console.log("✓ 本次扫描范围内全部可自动修的问题已清零");
  process.exit(0);
}
