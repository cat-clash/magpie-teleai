// tools/_append.mjs — 把一段 md 追加到目标文件（幂等：目标里已有 marker 就跳过）。
// 单独成文件的原因：PowerShell 5.1 会把 `node -e "..."` 里的双引号吃掉（实测踩过），
// 所以任何非平凡 JS 都写成文件再跑，不要塞进命令行。
//
// 用法：node tools/_append.mjs <target.md> <fragment.md> <marker>

import { readFileSync, writeFileSync } from "node:fs";

const [target, fragment, marker] = process.argv.slice(2);
if (!target || !fragment || !marker) {
  console.error("用法: node tools/_append.mjs <target> <fragment> <marker>");
  process.exit(2);
}

const current = readFileSync(target, "utf8");
if (current.includes(marker)) {
  console.log(`跳过：${target} 已含 marker「${marker}」`);
  process.exit(0);
}
const add = readFileSync(fragment, "utf8");
writeFileSync(target, `${current.replace(/\s*$/, "\n")}${add}`, "utf8");
console.log(`已追加 ${Buffer.byteLength(add)} 字节到 ${target}（marker=${marker}）`);
