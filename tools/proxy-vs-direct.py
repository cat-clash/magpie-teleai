"""代理 vs 直连 对首字延迟的影响（交错 3 轮取中位）。

同一请求分别走 直连 / 7897 代理，比较 TTFB。
"""

import json
import statistics
import sys
import time

import httpx

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

KEY = sys.argv[1]
MODEL = sys.argv[2] if len(sys.argv) > 2 else "xing-vl2.0"
ROUNDS = int(sys.argv[3]) if len(sys.argv) > 3 else 3
URL = "https://api-maas.teleai.com.cn/v1/chat/completions"

direct = httpx.Client(timeout=120.0, trust_env=False)
proxied = httpx.Client(timeout=120.0, trust_env=False, proxy="http://127.0.0.1:7897")

res = {"direct": [], "proxy": []}
first = {"direct": [], "proxy": []}

for _ in range(ROUNDS):
    for name, cli in (("direct", direct), ("proxy", proxied)):
        body = {
            "model": MODEL,
            "messages": [{"role": "user", "content": "Explain quantum entanglement in one sentence."}],
            "max_tokens": 96,
            "stream": True,
        }
        t0 = time.time()
        try:
            with cli.stream(
                "POST", URL, json=body,
                headers={"Authorization": f"Bearer {KEY}", "Content-Type": "application/json"},
            ) as r:
                if r.status_code != 200:
                    r.read()
                    print(f"[{name}] HTTP {r.status_code}")
                    continue
                ttfb = ttft = None
                for line in r.iter_lines():
                    if not line.startswith("data:"):
                        continue
                    p = line[5:].strip()
                    if p == "[DONE]":
                        break
                    if ttfb is None:
                        ttfb = (time.time() - t0) * 1000
                    try:
                        d = json.loads(p)["choices"][0].get("delta") or {}
                    except Exception:
                        continue
                    if (d.get("content") or "") and ttft is None:
                        ttft = (time.time() - t0) * 1000
            if ttfb:
                res[name].append(ttfb)
            if ttft:
                first[name].append(ttft)
        except Exception as e:
            print(f"[{name}] {str(e)[:60]}")

print(f"\nmodel={MODEL} 轮数={ROUNDS}")
print(f"{'路径':<10}{'TTFB中位':>12}{'范围':>20}{'首字中位':>12}")
for n in ("direct", "proxy"):
    a, b = res[n], first[n]
    if not a:
        print(f"{n:<10}（无数据）")
        continue
    print(f"{n:<10}{str(int(statistics.median(a)))+'ms':>12}{f'{int(min(a))}–{int(max(a))}ms':>20}{str(int(statistics.median(b)))+'ms' if b else '-':>12}")
