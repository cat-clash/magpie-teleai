// src/cdp.mjs — 浏览器登录（免装桌面端）：拉一个临时 profile 的 Chrome/Edge，
// 用 CDP 的 Network.getAllCookies 把 teleai 域下的 token 捞回来。
//
// 为什么不用 Cookie 数据库：Chromium 的 Cookies 是 DPAPI + AES-GCM(v10) 加密，还要跨平台
// 处理钥匙串，改一个字段就要跟上游版本赛跑；CDP 是浏览器自己吐明文，稳得多。
//
// 为什么自己写 WebSocket：magpie 插件要求零运行时依赖（宿主是 Bun/Node 内置），
// 不能 `npm i ws`。这里只实现用得到的三件事：客户端握手、带掩码的文本帧、读服务端帧。
//
// 安全边界：
//   · 临时 profile 用完即删，不碰用户日常 profile；
//   · token 只写进插件自己的 accounts.json（不留浏览器侧）；
//   · 浏览器存活判据是「CDP 还能连通」，不是子进程 exit 事件（子进程会被复用/分离）。

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { T_LOGIN } from "./teleagent.mjs";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** 常见浏览器位置（按优先级）。 */
export function findBrowsers(env = process.env) {
  const home = env.USERPROFILE || env.HOME || tmpdir();
  const programFiles = env["ProgramFiles"] || "C:\\Program Files";
  const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const localApp = env["LOCALAPPDATA"] || join(home, "AppData", "Local");
  const list = [
    { name: "Edge", path: join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe") },
    { name: "Edge", path: join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe") },
    { name: "Chrome", path: join(programFiles, "Google", "Chrome", "Application", "chrome.exe") },
    { name: "Chrome", path: join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe") },
    { name: "Chrome", path: join(localApp, "Google", "Chrome", "Application", "chrome.exe") },
    { name: "Brave", path: join(programFiles, "BraveSoftware", "Brave-Browser", "Application", "brave.exe") },
    { name: "Chromium", path: "/usr/bin/chromium" },
    { name: "Chromium", path: "/usr/bin/chromium-browser" },
    { name: "Chrome", path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
    { name: "Edge", path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" },
  ];
  return list.filter((b) => {
    try {
      return existsSync(b.path);
    } catch {
      return false;
    }
  });
}

/** 从浏览器 stderr 里解析 DevTools 端口与 ws 地址。 */
export function parseDevtoolsLine(line) {
  const text = String(line || "");
  const full = text.match(/DevTools listening on (ws:\/\/\S+)/);
  if (!full) return undefined;
  const wsUrl = full[1].trim();
  const portMatch = wsUrl.match(/^ws:\/\/([^:/]+):(\d+)/);
  return { wsUrl, host: portMatch?.[1] || "127.0.0.1", port: Number(portMatch?.[2]) || 0 };
}

// ---- 极简 WebSocket 客户端 ---------------------------------------------------
export function encodeFrame(payload, { mask = true, opcode = 0x1 } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const len = data.length;
  const headerLen = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const head = Buffer.alloc(headerLen);
  head[0] = 0x80 | opcode; // FIN + opcode
  let offset = 2;
  if (len < 126) {
    head[1] = len | (mask ? 0x80 : 0);
  } else if (len < 65536) {
    head[1] = 126 | (mask ? 0x80 : 0);
    head.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    head[1] = 127 | (mask ? 0x80 : 0);
    head.writeUInt32BE(0, 2);
    head.writeUInt32BE(len, 6);
    offset = 10;
  }
  if (!mask) return Buffer.concat([head, data]);
  const maskKey = randomBytes(4);
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) masked[i] = data[i] ^ maskKey[i % 4];
  return Buffer.concat([head.subarray(0, offset), maskKey, masked]);
}

/** 从缓冲区里切出一帧（不够一帧返回 undefined，把剩余留在 buffer 上）。 */
export function decodeFrame(buf) {
  if (!buf || buf.length < 2) return undefined;
  const b0 = buf[0];
  const b1 = buf[1];
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return undefined;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 10) return undefined;
    len = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  if (masked) offset += 4;
  if (buf.length < offset + len) return undefined;
  let payload = Buffer.from(buf.subarray(offset, offset + len));
  if (masked) {
    // 客户端帧带掩码：还原真 payload
    const maskKey = buf.subarray(offset - 4, offset);
    for (let i = 0; i < len; i += 1) payload[i] = payload[i] ^ maskKey[i % 4];
  }
  return { opcode, payload, frameLength: offset + len, fin: (b0 & 0x80) !== 0, masked };
}

export function wsAccept(key) {
  return createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
}

/** 建立 CDP 连接：返回 { call(method, params), close(), onClose }。 */
export function connectCdp(wsUrl, { timeoutMs = 15_000 } = {}) {
  const url = new URL(wsUrl);
  const key = randomBytes(16).toString("base64");
  const socket = connect({ host: url.hostname, port: Number(url.port) || 80 });
  let buffer = Buffer.alloc(0);
  let upgraded = false;
  let nextId = 1;
  const pending = new Map();
  const waiters = [];
  let closed = false;

  const failAll = (err) => {
    for (const [, w] of pending) w.reject(err);
    pending.clear();
    for (const w of waiters.splice(0)) w.reject(err);
  };

  const handleMessage = (text) => {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(Object.assign(new Error(msg.error.message || "CDP error"), { cdp: msg.error }));
      else resolve(msg.result);
      return;
    }
    for (const w of waiters.splice(0)) w.resolve(msg);
  };

  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (!upgraded) {
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      const head = buffer.subarray(0, end).toString("latin1");
      if (!/101/.test(head.split("\r\n")[0])) {
        socket.destroy();
        failAll(new Error(`CDP 握手失败：${head.split("\r\n")[0]}`));
        return;
      }
      upgraded = true;
      buffer = buffer.subarray(end + 4);
    }
    for (;;) {
      const frame = decodeFrame(buffer);
      if (!frame) break;
      buffer = buffer.subarray(frame.frameLength);
      if (frame.opcode === 0x1) handleMessage(frame.payload.toString("utf8"));
      if (frame.opcode === 0x9) socket.write(encodeFrame(frame.payload, { opcode: 0xa }));
      if (frame.opcode === 0x8) {
        socket.destroy();
        break;
      }
    }
  });

  socket.on("error", (e) => failAll(e));
  socket.on("close", () => {
    closed = true;
    failAll(new Error("CDP 连接已关闭"));
  });

  socket.setTimeout(timeoutMs, () => {
    socket.destroy();
    failAll(new Error("CDP 超时"));
  });

  socket.on("connect", () => {
    const request =
      `GET ${url.pathname}${url.search} HTTP/1.1\r\n` +
      `Host: ${url.host}\r\n` +
      "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`;
    socket.write(request);
  });

  return {
    get closed() {
      return closed;
    },
    call(method, params = {}, { timeout = 10_000, sessionId } = {}) {
      if (closed) return Promise.reject(new Error("CDP 连接已关闭"));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP 调用超时：${method}`));
        }, timeout);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
        // flatten 会话：browser 级 ws 上按 sessionId 路由到具体 target（新版 Chrome /json/list 可能不带页面 ws）
        const msg = sessionId ? { id, method, params, sessionId } : { id, method, params };
        socket.write(encodeFrame(JSON.stringify(msg)));
      });
    },
    onEvent({ timeout = 10_000 } = {}) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("等待 CDP 事件超时")), timeout);
        waiters.push({
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
      });
    },
    close() {
      try {
        socket.write(encodeFrame("", { opcode: 0x8 }));
        socket.destroy();
      } catch {
        /* 已断 */
      }
    },
  };
}

// ---- cookie 提取 -------------------------------------------------------------
const TOKEN_COOKIE_ORDER = ["operationToken", "operToken", "accessToken", "x-token"];

/** 从 CDP 的 getAllCookies 结果里挑出 teleai 域 token（同名取域最具体/path 最深）。 */
export function pickTeleaiCookies(cookies) {
  const list = Array.isArray(cookies) ? cookies : [];
  const relevant = list.filter((c) => /(^|\.)teleai\.com\.cn$/.test(String(c?.domain || "").replace(/^\./, ".")));
  const found = {};
  for (const name of TOKEN_COOKIE_ORDER) {
    const hits = relevant.filter((c) => c?.name === name && String(c?.value || "").trim());
    if (!hits.length) continue;
    hits.sort((a, b) => (b.path || "").length - (a.path || "").length || String(b.domain || "").length - String(a.domain || "").length);
    found[name] = String(hits[0].value).trim();
  }
  return found;
}

export function pickSsoFromCookies(found) {
  for (const name of TOKEN_COOKIE_ORDER) {
    const value = found[name];
    if (!value) continue;
    if (String(value).split(".").length === 3) return { name, token: value };
  }
  return undefined;
}

/**
 * 浏览器登录：拉起临时 profile → 等用户登录 → 捞 cookie → 关浏览器删 profile。
 * @returns {{ok:true, token:string, cookieName:string, portalToken?:string} | {ok:false, error:string}}
 */
export async function browserLogin({ url = T_LOGIN, timeoutMs = 180_000, pollMs = 1_000, env = process.env, log = () => {} } = {}) {
  const browsers = findBrowsers(env);
  if (!browsers.length) return { ok: false, error: "本机没找到 Chrome / Edge / Brave：请改用「粘贴 token」登录（F12 → Application → Cookies）" };

  const browser = browsers[0];
  const profileDir = join(tmpdir(), `magpie-teleai-profile-${Date.now()}`);
  log(`使用 ${browser.name}：${browser.path}`);
  const child = spawn(
    browser.path,
    [
      `--user-data-dir=${profileDir}`,
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-features=Translate",
      url,
    ],
    { stdio: ["ignore", "pipe", "pipe"], detached: false },
  );

  let wsUrl = "";
  const deadline = Date.now() + timeoutMs;
  const stderr = [];
  child.stderr?.on("data", (chunk) => {
    const text = chunk.toString("utf8");
    stderr.push(text);
    if (!wsUrl) {
      const parsed = parseDevtoolsLine(text);
      if (parsed) wsUrl = parsed.wsUrl;
    }
  });

  const cleanup = () => {
    try {
      child.kill();
    } catch {
      /* 已退出 */
    }
    try {
      rmSync(profileDir, { recursive: true, force: true });
    } catch {
      /* 文件占用时留给系统清理 */
    }
  };

  while (!wsUrl && Date.now() < deadline) {
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!wsUrl) {
    cleanup();
    return { ok: false, error: `浏览器没上报 CDP 端口（可能是版本太旧或被策略拦住）。stderr：${stderr.join("").slice(-200)}` };
  }

  const cdp = connectCdp(wsUrl, { timeoutMs: 20_000 });
  try {
    await cdp.call("Network.enable", {});
    while (Date.now() < deadline) {
      const { cookies } = await cdp.call("Network.getAllCookies", {});
      const found = pickTeleaiCookies(cookies);
      const sso = pickSsoFromCookies(found);
      if (sso) {
        const portalToken = found.operationToken || found.operToken;
        cdp.close();
        cleanup();
        return { ok: true, token: sso.token, cookieName: sso.name, ...(portalToken ? { portalToken } : {}) };
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    cdp.close();
    cleanup();
    return { ok: false, error: "等待登录超时：没在 teleai 域下找到 token cookie" };
  } catch (e) {
    cdp.close();
    cleanup();
    return { ok: false, error: `浏览器登录失败：${String(e?.message || e).slice(0, 200)}` };
  }
}
