"""首 token 延迟（TTFB）实测：通过 magpie 网关流式请求，记录每个 chunk 到达时间。

判定「不出字」是插件缓冲还是上游先吐 reasoning：
  · 第一个 chunk 到达时间 = 用户看到「开始响应」的时间
  · 第一个含 content 的 chunk = 用户真正看到字的时间
  · 若 content 迟迟不到而 reasoning 先到 → 上游思考、不是插件问题
"""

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
MODELS = sys.argv[1:] or [
    "teleai/xing-vl2.0",
    "teleai/xing4.0-29b-a4b",
    "teleai/telechat3-438b-a24b",
    "teleai/chat-lite",
    "teleai/chat-pro",
    "teleai/chat-flagship",
]

print(f"{'model':<28}{'首个chunk':>10}{'首字(content)':>14}{'总耗时':>9}  {'字符数':>6}")
for model in MODELS:
    body = {
        "model": model,
        "messages": [{"role": "user", "content": "用一句话说明什么是量子纠缠"}],
        "max_tokens": 120,
        "stream": True,
    }
    t0 = time.time()
    first_chunk = None
    first_text = None
    chars = 0
    events = 0
    try:
        with httpx.stream("POST", GATEWAY, json=body, timeout=180.0, trust_env=False) as r:
            if r.status_code != 200:
                r.read()
                print(f"{model:<28}{'HTTP ' + str(r.status_code):>10}  {r.text[:60]}")
                continue
            for line in r.iter_lines():
                if not line or not line.startswith("data:"):
                    continue
                payload = line[5:].strip()
                if payload == "[DONE]":
                    break
                events += 1
                if first_chunk is None:
                    first_chunk = int((time.time() - t0) * 1000)
                try:
                    delta = json.loads(payload)["choices"][0].get("delta") or {}
                except Exception:
                    continue
                piece = delta.get("content") or ""
                if piece:
                    chars += len(piece)
                    if first_text is None:
                        first_text = int((time.time() - t0) * 1000)
        total = int((time.time() - t0) * 1000)
        fc = f"{first_chunk}ms" if first_chunk is not None else "-"
        ft = f"{first_text}ms" if first_text is not None else "无 content"
        print(f"{model:<28}{fc:>10}{ft:>14}{total:>8}ms  {chars:>6}  (SSE {events})")
    except Exception as e:
        print(f"{model:<28}ERR {int((time.time()-t0)*1000)}ms {str(e)[:50]}")
