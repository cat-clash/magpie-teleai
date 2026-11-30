// tools/_cdp_up.mjs — 拉起带调试端口的 Chrome（拷贝已登录 profile），等 CDP 就绪后退出，
// 把 Chrome 留在后台跑，供 Playwright 用 connect_over_cdp 读 cookie（Playwright 走 Chrome 自己解密 v20）。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const argOf = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const PORT = Number(argOf("--port", "9333"));
const UD = path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "User Data");
const CHROME = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
].find((p) => fs.existsSync(p));
const URL_ = "https://agent.teleai.com.cn/teleagent-space";

function httpGet(port, pathname) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1", () => s.write(`GET ${pathname} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`));
    let buf = "";
    const t = setTimeout(() => { s.destroy(); reject(new Error("timeout")); }, 4000);
    s.on("data", (c) => {
      buf += c.toString("utf8");
      const i = buf.indexOf("\r\n\r\n");
      if (i < 0) return;
      const m = /content-length:\s*(\d+)/i.exec(buf.slice(0, i));
      const body = buf.slice(i + 4);
      if (m && body.length < Number(m[1])) return;
      clearTimeout(t); s.destroy();
      resolve(m ? body.slice(0, Number(m[1])) : body);
    });
    s.on("error", (e) => { clearTimeout(t); reject(e); });
  });
}

const profile = path.join(os.tmpdir(), "teleai-cdp-prof");
fs.rmSync(profile, { recursive: true, force: true });
fs.mkdirSync(path.join(profile, "Default", "Network"), { recursive: true });
for (const [src, dst] of [
  [path.join(UD, "Local State"), path.join(profile, "Local State")],
  [path.join(UD, "Default", "Network", "Cookies"), path.join(profile, "Default", "Network", "Cookies")],
]) {
  try { fs.copyFileSync(src, dst); console.log("copied", path.basename(src)); }
  catch (e) { console.log("copy fail", path.basename(src), e.message); }
}

const child = spawn(CHROME, [
  `--user-data-dir=${profile}`,
  `--remote-debugging-port=${PORT}`,
  "--remote-allow-origins=*",
  "--no-first-run", "--no-default-browser-check",
  URL_,
], { stdio: "ignore", detached: true });
child.unref();
console.log("chrome pid", child.pid, "port", PORT);

for (let i = 0; i < 60; i += 1) {
  await new Promise((r) => setTimeout(r, 500));
  try {
    const v = JSON.parse(await httpGet(PORT, "/json/version"));
    console.log("CDP ready:", v.Browser);
    process.exit(0);
  } catch { /* retry */ }
}
console.log("CDP never answered");
process.exit(1);
