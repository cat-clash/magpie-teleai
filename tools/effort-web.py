"""网页版线路：effort 对首字延迟的影响（经 magpie 网关，流式）。"""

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
client = httpx.Client(timeout=180.0, trust_env=False)


def run(model, extra, label):
    body = {
        "model": model,
        "messages": [{"role": "user", "content": "Explain quantum entanglement in one sentence."}],
        "max_tokens": 96,
        "stream": True,
        **extra,
    }
    t0 = time.time()
    ttfb = ttft = None
    reasoning_chunks = 0
    with client.stream("POST", GATEWAY, json=body) as r:
        if r.status_code != 200:
            r.read()
            print(f"{label:<24} HTTP {r.status_code}  {r.text[:60]}")
            return
        for line in r.iter_lines():
            if not line.startswith("data:"):
                continue
            payload = line[5:].strip()
            if payload == "[DONE]":
                break
            if ttfb is None:
                ttfb = (time.time() - t0) * 1000
            try:
                delta = json.loads(payload)["choices"][0].get("delta") or {}
            except Exception:
                continue
            if delta.get("reasoning_content"):
                reasoning_chunks += 1
            if (delta.get("content") or "") and ttft is None:
                ttft = (time.time() - t0) * 1000
    total = int((time.time() - t0) * 1000)
    first_text = f"{int(ttft)}ms" if ttft is not None else "无 content"
    print(f"{label:<24} 首chunk={int(ttfb or 0):>6}ms  首字={first_text:>11}  reasoning块={reasoning_chunks:>3}  总={total}ms")


for model in ("teleai/chat-pro", "teleai/chat-flagship", "teleai/chat-lite"):
    run(model, {}, f"{model.split('/')[-1]} 默认")
    run(model, {"reasoning_effort": "low"}, f"{model.split('/')[-1]} effort=low")
