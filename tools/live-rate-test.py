"""真机速率测试：通过 magpie 网关（127.0.0.1:3425）打 teleagent-web，量延迟/状态/限流。

分批：
  1) 单发 3 次 —— 冷启动延迟
  2) 顺序 5 次 —— 节奏闸在真实往返下的表现
  3) 并发 3 —— 并发闸（插件默认 maxInFlight=2）

只发短请求（max_tokens=24），不打印任何凭据。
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
MODEL = sys.argv[1] if len(sys.argv) > 1 else "teleagent-web/chat-flash"
BODY = {
    "model": MODEL,
    "messages": [{"role": "user", "content": "用一句话说明 1+1 等于几"}],
    "max_tokens": 24,
    "stream": False,
}

client = httpx.Client(timeout=90.0, trust_env=False)


def one(tag):
    t0 = time.time()
    try:
        r = client.post(GATEWAY, json=BODY)
        ms = int((time.time() - t0) * 1000)
        text = ""
        try:
            data = r.json()
            text = (
                data.get("choices", [{}])[0].get("message", {}).get("content", "")
                or data.get("error", {}).get("message", "")
            )
        except Exception:
            text = r.text[:120]
        return {"tag": tag, "status": r.status_code, "ms": ms, "text": str(text)[:60]}
    except Exception as e:
        ms = int((time.time() - t0) * 1000)
        return {"tag": tag, "status": "ERR", "ms": ms, "text": str(e)[:60]}


def show(rows, label):
    print(f"\n=== {label} ===")
    for r in rows:
        print(f"  [{r['status']}] {r['ms']:>5}ms  {r['text']}")
    ok = [r for r in rows if r["status"] == 200]
    print(f"  成功 {len(ok)}/{len(rows)}", end="")
    if ok:
        lat = [r["ms"] for r in ok]
        print(f" · 中位 {int(statistics.median(lat))}ms · min {min(lat)}ms · max {max(lat)}ms")
    else:
        print()


print("model:", MODEL)
show([one(f"cold{i+1}") for i in range(3)], "1) 单发 3 次（冷启动）")

t0 = time.time()
seq = [one(f"seq{i+1}") for i in range(5)]
total = int((time.time() - t0) * 1000)
show(seq, f"2) 顺序 5 次（总耗时 {total}ms）")
print(f"  → 平均间隔约 {total // 5}ms/请求")

t0 = time.time()
with concurrent.futures.ThreadPoolExecutor(max_workers=3) as ex:
    conc = list(ex.map(lambda i: one(f"conc{i+1}"), range(3)))
total = int((time.time() - t0) * 1000)
show(conc, f"3) 并发 3（总耗时 {total}ms）")
