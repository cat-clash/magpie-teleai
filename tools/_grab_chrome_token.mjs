// tools/_grab_chrome_token.mjs — 从本机 Chrome Default profile 解密 teleai 域 cookie。
// 只读：拷贝 Cookies / Local State 到临时目录再解，不动浏览器原文件。
// 输出：token 摘要（前 12 字符 + 长度）与完整值写入 %TEMP%\teleai-cookies.json（不进 stdout）。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

const UD = path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "User Data");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "teleai-ck-"));
fs.copyFileSync(path.join(UD, "Default", "Network", "Cookies"), path.join(tmp, "Cookies"));
fs.copyFileSync(path.join(UD, "Local State"), path.join(tmp, "Local State"));

const UNPROTECT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Security",
  "$w = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())",
  "$c = [System.Security.Cryptography.ProtectedData]::Unprotect($w, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Console]::Out.Write([Convert]::ToBase64String($c))",
].join("\n");

function unprotect(buf) {
  const ps = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const out = execFileSync(ps, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", UNPROTECT], {
    input: buf.toString("base64"), encoding: "utf8", windowsHide: true, timeout: 15000,
  });
  return Buffer.from(out.trim(), "base64");
}

const envelope = JSON.parse(fs.readFileSync(path.join(tmp, "Local State"), "utf8"));
const wrapped = Buffer.from(envelope.os_crypt.encrypted_key, "base64");
if (wrapped.subarray(0, 5).toString("ascii") !== "DPAPI") throw new Error("key format");
const key = unprotect(wrapped.subarray(5));

const db = new DatabaseSync(path.join(tmp, "Cookies"), { readOnly: true });
const rows = db.prepare("SELECT host_key,name,hex(encrypted_value) AS eh,value FROM cookies WHERE host_key LIKE '%teleai%'").all();
db.close();

const out = {};
for (const r of rows) {
  let plain = r.value || "";
  if (!plain && r.eh) {
    const b = Buffer.from(r.eh, "hex");
    try {
      if (b.subarray(0, 3).toString("ascii") === "v10") {
        const d = crypto.createDecipheriv("aes-256-gcm", key, b.subarray(3, 15));
        d.setAuthTag(b.subarray(-16));
        let p = Buffer.concat([d.update(b.subarray(15, -16)), d.final()]);
        // v24+：明文前 32 字节是域名 SHA256，剥掉
        if (p.length > 32) {
          const hostHash = crypto.createHash("sha256").update(r.host_key.replace(/^\./, "")).digest();
          if (p.subarray(0, 32).equals(hostHash)) p = p.subarray(32);
          else {
            const dotHash = crypto.createHash("sha256").update(r.host_key).digest();
            if (p.subarray(0, 32).equals(dotHash)) p = p.subarray(32);
          }
        }
        plain = p.toString("utf8");
      } else {
        plain = unprotect(b).toString("utf8");
      }
    } catch (e) {
      plain = "";
      console.log(`decrypt fail ${r.host_key} ${r.name}: ${e.message}`);
    }
  }
  out[`${r.host_key}|${r.name}`] = plain;
  const brief = plain ? `${plain.slice(0, 12)}… len=${plain.length}` : "(empty)";
  const prefix = r.eh ? Buffer.from(r.eh, "hex").subarray(0, 3).toString("ascii") : "-";
  console.log(`${r.host_key.padEnd(22)} ${r.name.padEnd(32)} [${prefix}] ${brief}`);
}
key.fill(0);
const dest = path.join(os.tmpdir(), "teleai-cookies.json");
fs.writeFileSync(dest, JSON.stringify(out, null, 2), "utf8");
console.log("saved:", dest);
fs.rmSync(tmp, { recursive: true, force: true });
