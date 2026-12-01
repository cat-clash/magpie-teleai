"""上游首字延迟（TTFB）多轮实测：交错测试，排除冷启动噪声。

用法：python tools\ttfb-upstream.py <model> [轮数]
只打 api-maas（开放平台），直连不走代理。
"""

import json
import os
import statistics
import sys
import time

import httpx

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

KEY = sys.argv[3] if len(sys.argv) > 3 else os.environ.get("TELEAI_KEY", "")
MODEL = sys.argv[1] if len(sys.argv) > 1 else "xing-vl2.0"
ROUNDS = int(sys.argv[2]) if len(sys.argv) > 2 else 3
URL = "https://api-maas.teleai.com.cn/v1/chat/completions"
PROMPT = "Explain quantum entanglement in one sentence."

VARIANTS = {
    "default": {},
    "low": {"reasoning_effort": "low"},
    "high": {"reasoning_effort": "high"},
    "thinking=off": {"enable_thinking": False},
}

if not KEY:
    print("缺 Key：python tools\\ttfb-upstream.py <model> <rounds> <key>")
    sys.exit(1)

client = httpx.Client(timeout=120.0, trust_env=False)
results = {k: [] for k in VARIANTS}
first_text = {k: [] for k in VARIANTS}

for r in range(ROUNDS):
    for name, extra in VARIANTS.items():
        body = {
            "model": MODEL,
            "messages": [{"role": "user", "content": PROMPT}],
            "max_tokens": 120,
            "stream": True,
            **extra,
        }
        t0 = time.time()
        try:
            with client.stream(
                "POST", URL, json=body,
                headers={"Authorization": f"Bearer {KEY}", "Content-Type": "application/json"},
            ) as resp:
                if resp.status_code != 200:
                    resp.read()
                    print(f"  [{name}] HTTP {resp.status_code}: {resp.text[:80]}")
                    continue
                ttfb = None
                ttft = None
                for line in resp.iter_lines():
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
                    if (delta.get("content") or "") and ttft is None:
                        ttft = (time.time() - t0) * 1000
            if ttfb is not None:
                results[name].append(ttfb)
            if ttft is not None:
                first_text[name].append(ttft)
        except Exception as e:
            print(f"  [{name}] 第{r+1}轮异常: {str(e)[:60]}")

print(f"\nmodel={MODEL} 轮数={ROUNDS}")
print(f"{'方案':<16}{'首chunk中位':>14}{'首chunk范围':>22}{'首字中位':>12}")
for name in VARIANTS:
    a = results[name]
    b = first_text[name]
    if not a:
        print(f"{name:<16}{'（无数据）':>14}")
        continue
    rng = f"{int(min(a))}–{int(max(a))}ms"
    med = int(statistics.median(a))
    medt = f"{int(statistics.median(b))}ms" if b else "无 content"
    print(f"{name:<16}{str(med)+'ms':>14}{rng:>22}{medt:>12}")
