// tools/_login_via_cdp.mjs — 用「带调试端口的独立 Chrome」完成天翼登录并把 token 喂给 magpie。
//
// 为什么不用插件自带 browserLogin：它拉临时 profile（无登录态，要人工扫码），
// 且 --remote-debugging-port=0 的端口从 stderr 抓，本机不稳。
// 这里改为：固定端口 + 复制现有 Default profile 的 cookie（v20 加密随 Local State 一起搬，
// 同机同用户可解）→ 大概率直接带着登录态；不行就留窗口给人工登录。
//
// 用法：node tools/_login_via_cdp.mjs [--port 9333] [--wait 180]

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { pickTeleaiCookies, pickSsoFromCookies, connectCdp } from "../src/cdp.mjs";

const args = process.argv.slice(2);
const argOf = (k, d) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : d;
};
const PORT = Number(argOf("--port", "9333"));
const WAIT_S = Number(argOf("--wait", "180"));

const LOGIN_URL =
  "https://agent.teleai.com.cn/meter/teleagent-login/middle?redirect_url=https%3A%2F%2Fagent.teleai.com.cn%2Fteleagent";
const UD = path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "User Data");
const CHROME = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
].find((p) => fs.existsSync(p));
if (!CHROME) {
  console.log("no chrome");
  process.exit(1);
}

function portBusy(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1");
    s.once("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => resolve(false));
    s.setTimeout(1500, () => {
      s.destroy();
      resolve(false);
    });
  });
}

// 按 Content-Length 判完整（陷阱 #20：CDP HTTP 不关连接）
function httpGetJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1", () => {
      s.write(`GET ${pathname} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
    });
    let buf = "";
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error("timeout"));
    }, 5000);
    s.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const i = buf.indexOf("\r\n\r\n");
      if (i < 0) return;
      const head = buf.slice(0, i);
      const m = /content-length:\s*(\d+)/i.exec(head);
      const body = buf.slice(i + 4);
      let take = 0;
      if (m) take = Number(m[1]);
      if ((m && body.length >= take) || (!m && body.trim().length > 0)) {
        clearTimeout(timer);
        s.destroy();
        const text = m ? body.slice(0, take) : body;
        try {
          resolve(JSON.parse(text));
        } catch (e) {
          reject(e);
        }
      }
    });
    s.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

async function main() {
  let port = PORT;
  while (await portBusy(port)) port += 1;

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "teleai-cdp-"));
  // 搬登录态：Local State（含 DPAPI 包着的 key）+ Default 的 Cookies。同机同用户可解 v20。
  // Chrome 在跑时文件被锁（EBUSY）→ 用共享读句柄逐块拷。
  const copyLocked = (src, dst) => {
    const fd = fs.openSync(src, "r");
    try {
      const out = fs.openSync(dst, "w");
      try {
        const buf = Buffer.alloc(1 << 20);
        for (;;) {
          const n = fs.readSync(fd, buf, 0, buf.length, null);
          if (n <= 0) break;
          fs.writeSync(out, buf, 0, n);
        }
      } finally {
        fs.closeSync(out);
      }
    } finally {
      fs.closeSync(fd);
    }
  };
  try {
    copyLocked(path.join(UD, "Local State"), path.join(profile, "Local State"));
    fs.mkdirSync(path.join(profile, "Default", "Network"), { recursive: true });
    copyLocked(
      path.join(UD, "Default", "Network", "Cookies"),
      path.join(profile, "Default", "Network", "Cookies"),
    );
    console.log("copied login state from Default profile");
  } catch (e) {
    console.log("copy skipped:", e.message);
  }

  const child = spawn(
    CHROME,
    [
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`,
      "--remote-allow-origins=*",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-features=Translate",
      LOGIN_URL,
    ],
    { stdio: ["ignore", "ignore", "ignore"] },
  );
  console.log(`chrome pid=${child.pid} port=${port}`);

  let ver = null;
  for (let i = 0; i < 60 && !ver; i += 1) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      ver = await httpGetJson(port, "/json/version");
    } catch {
      /* retry */
    }
  }
  if (!ver) {
    console.log("CDP never answered");
    child.kill();
    process.exit(1);
  }
  console.log("cdp up:", ver.Browser);

  const targets = await httpGetJson(port, "/json/list");
  console.log("targets:", targets.map((t) => `${t.type}:${String(t.url).slice(0, 60)} ws=${Boolean(t.webSocketDebuggerUrl)}`).join(" | "));
  // Chrome 158 的页面级 wsUrl 可能不带端口（连过去落到 :80）→ 一律用 browser 级 ws + flatten session。
  if (!ver.webSocketDebuggerUrl) {
    console.log("no browser ws url");
    child.kill();
    process.exit(1);
  }
  const rawWs = String(ver.webSocketDebuggerUrl || "");
  console.log("browser ws:", rawWs);
  // Chrome 158 给的 wsUrl 不带端口（connectCdp 会落到 :80 → ECONNREFUSED）。
  // 一律按已知 port 重建，只保留 pathname。
  let wsPath = rawWs.replace(/^ws:\/\/[^/]*/i, "");
  if (!wsPath.startsWith("/")) wsPath = "/devtools/browser";
  const wsUrl = `ws://127.0.0.1:${port}${wsPath}`;
  console.log("using ws:", wsUrl);
  const cdp = connectCdp(wsUrl, { timeoutMs: 20_000 });
  const { targetInfos } = await cdp.call("Target.getTargets", {});
  const t = targetInfos.find((x) => x.type === "page" && /teleai/.test(x.url)) || targetInfos.find((x) => x.type === "page");
  if (!t) {
    console.log("no page target at all");
    child.kill();
    process.exit(1);
  }
  const att = await cdp.call("Target.attachToTarget", { targetId: t.targetId, flatten: true });
  const sessionId = att.sessionId;
  const call = (method, params = {}) => cdp.call(method, params, { sessionId });
  await call("Network.enable", {});
  const deadline = Date.now() + WAIT_S * 1000;
  let result = null;
  let lastSeen = "";
  while (Date.now() < deadline) {
    const { cookies } = await call("Network.getAllCookies", {});
    const found = pickTeleaiCookies(cookies);
    const names = Object.keys(found).sort().join(",");
    if (names !== lastSeen) {
      console.log("teleai cookies:", names || "(none)");
      lastSeen = names;
    }
    const sso = pickSsoFromCookies(found);
    if (sso) {
      result = {
        token: sso.token,
        cookieName: sso.name,
        portalToken: found.operationToken || found.operToken,
        all: found,
      };
      break;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  cdp.close();
  child.kill();
  try {
    fs.rmSync(profile, { recursive: true, force: true });
  } catch {
    /* ignore */
  }

  if (!result) {
    console.log("TIMEOUT: no teleai token cookie");
    process.exit(2);
  }
  const dest = path.join(os.tmpdir(), "teleai-login.json");
  fs.writeFileSync(dest, JSON.stringify(result, null, 2), "utf8");
  console.log(`GOT token via ${result.cookieName}: ${result.token.slice(0, 10)}... len=${result.token.length}`);
  console.log(
    "portalToken:",
    result.portalToken ? `${result.portalToken.slice(0, 10)}... len=${result.portalToken.length}` : "(none)",
  );
  console.log("saved:", dest);
}

main().catch((e) => {
  console.log("fatal:", e.message);
  process.exit(1);
});