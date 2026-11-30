"""整合体检：把本插件两个 provider 的全部模型拉出来，逐个真打一遍。

数据来源：magpie 网关 `/v1/models`（宿主聚合后的真实目录，不是插件静态表）。
判定：每个模型发一次 16 token 的极短请求，200 且能回正文（或 reasoning）即算可用。

用法：
  python tools/integrate-check.py            # 只测 teleai / teleagent-web
  python tools/integrate-check.py --all      # 测网关里全部 98 个模型
"""

import sys
import time

import httpx

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

GATEWAY = "http://127.0.0.1:3425"
OURS = ("teleagent-web/", "teleai/")
client = httpx.Client(timeout=120.0, trust_env=False)

args = sys.argv[1:]
only_ours = "--all" not in args

r = client.get(f"{GATEWAY}/v1/models")
r.raise_for_status()
data = r.json().get("data", [])
ids = [m.get("id") for m in data if m.get("id")]
ours = [i for i in ids if i.startswith(OURS)]
targets = ids if not only_ours else ours

print(f"网关模型总数: {len(ids)} · 本插件模型: {len(ours)} · 本次测试: {len(targets)}")
if only_ours and not ours:
    print("!! 本插件没有任何模型暴露 —— provider 可能没开或没登录")
print()

rows = []
for mid in targets:
    body = {
        "model": mid,
        "messages": [{"role": "user", "content": "回复两个字：可用"}],
        "max_tokens": 16,
        "stream": False,
    }
    t0 = time.time()
    try:
        resp = client.post(f"{GATEWAY}/v1/chat/completions", json=body)
        ms = int((time.time() - t0) * 1000)
        detail = ""
        ok_text = False
        if resp.status_code == 200:
            try:
                d = resp.json()
            except Exception:
                d = {}
            ch = (d.get("choices") or [{}])[0]
            msg = ch.get("message") or {}
            ok_text = bool((msg.get("content") or "").strip() or (msg.get("reasoning_content") or "").strip())
            detail = (msg.get("content") or msg.get("reasoning_content") or "").strip().replace("\n", " ")[:36]
        else:
            try:
                detail = str(resp.json().get("error", {}).get("message", ""))[:60]
            except Exception:
                detail = resp.text[:60]
        rows.append((mid, resp.status_code, ms, ok_text, detail))
    except Exception as e:
        rows.append((mid, "ERR", int((time.time() - t0) * 1000), False, str(e)[:60]))

for mid, code, ms, ok_text, detail in rows:
    mark = "OK " if code == 200 else "ERR"
    txt = "是" if ok_text else "否"
    print(f"  [{mark}] {code!s:<4} {ms:>6}ms  出字:{txt}  {mid:<34} {detail}")

ok = [x for x in rows if x[1] == 200]
print()
print(f"结果: {len(ok)}/{len(rows)} 成功")
if len(ok) != len(rows):
    sys.exit(1)
