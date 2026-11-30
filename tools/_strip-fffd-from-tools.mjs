// tools/_strip-fffd-from-tools.mjs — 工具源码里不要出现字面 U+FFFD（会把自己扫进体检报告），
// 用文本 "U+FFFD" 代替。只处理 magpie-teleai/tools/*.mjs 与 src/*.mjs 的注释/字符串。

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dirs = [join(import.meta.dirname, "..", "src"), join(import.meta.dirname)];
let changed = 0;

for (const dir of dirs) {
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".mjs")) continue;
    const file = join(dir, name);
    const text = readFileSync(file, "utf8");
    if (!text.includes("\uFFFD")) continue;
    const out = text.replace(/\uFFFD/g, "U+FFFD");
    writeFileSync(file, out, "utf8");
    changed += 1;
    console.log(`replaced literal U+FFFD in ${name}`);
  }
}

console.log(`done: ${changed} file(s)`);
