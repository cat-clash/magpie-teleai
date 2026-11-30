"""并发梯度压测：看 teleagent-web 在 N 并发下的成功率、延迟分布、429/重试。

梯度：1 → 3 → 5 → 8（每级都记 p50/p95、状态码分布、总耗时）
每请求 max_tokens=64，"stream": false。不打印凭据。
"""

import concurrent.futures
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

GATEWAY = "http://127.0.0.1:3425/v1/chat/completions"
PROVIDER = sys.argv[1] if len(sys.argv) > 1 else "teleagent-web"
MODEL = sys.argv[2] if len(sys.argv) > 2 else "chat-flash"
MODEL = f"{PROVIDER}/{MODEL}"
client = httpx.Client(timeout=120.0, trust_env=False)
BODY = {
    "model": MODEL,
    "messages": [{"role": "user", "content": "用两句话介绍你自己"}],
    "max_tokens": 64,
    "stream": False,
}


def one(_i):
    t0 = time.time()
    try:
        r = client.post(GATEWAY, json=BODY)
        ms = int((time.time() - t0) * 1000)
        code = r.status_code
        err = ""
        if code != 200:
            try:
                err = str(r.json().get("error", {}).get("message", ""))[:70]
            except Exception:
                err = r.text[:70]
        return {"status": code, "ms": ms, "err": err}
    except Exception as e:
        return {"status": "ERR", "ms": int((time.time() - t0) * 1000), "err": str(e)[:70]}


def pct(vals, p):
    if not vals:
        return 0
    s = sorted(vals)
    return s[min(len(s) - 1, int(p / 100 * len(s)))]


def run(n):
    t0 = time.time()
    with concurrent.futures.ThreadPoolExecutor(max_workers=n) as ex:
        rows = list(ex.map(one, range(n)))
    total = int((time.time() - t0) * 1000)
    ok = [r for r in rows if r["status"] == 200]
    lat = [r["ms"] for r in rows]
    codes = {}
    for r in rows:
        codes[r["status"]] = codes.get(r["status"], 0) + 1
    print(f"  并发 {n:>2}: 成功 {len(ok)}/{n} · 总耗时 {total:>6}ms · p50 {pct(lat,50):>5}ms · p95 {pct(lat,95):>5}ms · 状态 {codes}")
    for r in rows:
        if r["status"] != 200:
            print(f"       ✗ {r['status']} {r['ms']}ms {r['err']}")
    return {"n": n, "ok": len(ok), "total": total, "p50": pct(lat, 50), "p95": pct(lat, 95)}


print("model:", MODEL)
rows = [run(n) for n in (1, 3, 5, 8)]
print("\n汇总：", json.dumps(rows, ensure_ascii=False))
