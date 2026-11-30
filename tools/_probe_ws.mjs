// 探针：打印 CDP /json/list 的原始 ws URL（Chrome 158 可能给不带端口的地址）
import net from "node:net";

function httpGet(port, pathname) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1", () => {
      s.write(`GET ${pathname} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
    });
    let buf = "";
    const t = setTimeout(() => { s.destroy(); reject(new Error("timeout")); }, 4000);
    s.on("data", (c) => {
      buf += c.toString("utf8");
      const i = buf.indexOf("\r\n\r\n");
      if (i < 0) return;
      const head = buf.slice(0, i);
      const m = /content-length:\s*(\d+)/i.exec(head);
      const body = buf.slice(i + 4);
      if (m && body.length < Number(m[1])) return;
      clearTimeout(t);
      s.destroy();
      resolve(m ? body.slice(0, Number(m[1])) : body);
    });
    s.on("error", (e) => { clearTimeout(t); reject(e); });
  });
}

const port = Number(process.argv[2] || 9333);
const raw = await httpGet(port, "/json/list");
const list = JSON.parse(raw);
for (const t of list) console.log(t.type, "|", t.webSocketDebuggerUrl);
