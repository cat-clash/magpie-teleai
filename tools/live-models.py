"""模型矩阵：teleagent-web 的 5 个模型各打一次，量延迟与是否出字。"""

import json
import sys
import time

import httpx

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

GATEWAY = "http://127.0.0.1:3425/v1/chat/completions"
PROVIDER = sys.argv[1] if len(sys.argv) > 1 else "teleagent-web"
MODELS = sys.argv[2].split(",") if len(sys.argv) > 2 else ["chat-flash", "chat-lite", "chat-nano", "chat-pro", "chat-flagship"]
client = httpx.Client(timeout=180.0, trust_env=False)

print(f"{'model':<24} {'状态':<6} {'耗时':>7}  {'出字':<4} 内容")
for m in MODELS:
    body = {
        "model": f"{PROVIDER}/{m}",
        "messages": [{"role": "user", "content": "回答两个字：你好"}],
        "max_tokens": 64,
        "stream": False,
    }
    t0 = time.time()
    try:
        r = client.post(GATEWAY, json=body)
        ms = int((time.time() - t0) * 1000)
        try:
            data = r.json()
        except Exception:
            data = {}
        ch = (data.get("choices") or [{}])[0]
        msg = ch.get("message") or {}
        text = (msg.get("content") or "").strip()
        reason = (msg.get("reasoning_content") or "").strip()
        shown = text or (f"[reasoning] {reason[:40]}" if reason else "")
        err = "" if r.status_code == 200 else str(data.get("error", {}).get("message", r.text[:50]))[:50]
        print(f"{m:<16} {r.status_code:<6} {ms:>6}ms  {'是' if text else '否':<4} {(shown or err)[:60]}")
    except Exception as e:
        ms = int((time.time() - t0) * 1000)
        print(f"{m:<16} {'ERR':<6} {ms:>6}ms  -    {str(e)[:60]}")
