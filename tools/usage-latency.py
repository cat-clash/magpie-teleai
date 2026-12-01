"""usage.jsonl 里 teleai 请求的真实延迟分布：定位慢在哪些模型/时段。"""

import json
import os
import statistics
import sys
from collections import defaultdict
from datetime import datetime, timezone, timedelta

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

PATH = os.path.join(os.path.expanduser("~"), ".config", "magpie", "usage.jsonl")
HOURS = int(sys.argv[1]) if len(sys.argv) > 1 else 48
cutoff = datetime.now(timezone.utc) - timedelta(hours=HOURS)

rows = []
with open(PATH, encoding="utf-8", errors="replace") as f:
    for line in f:
        line = line.strip()
        if not line:
            continue
        try:
            j = json.loads(line)
        except Exception:
            continue
        prov = str(j.get("provider") or "")
        if not prov.startswith("teleai"):
            continue
        ts = j.get("at") or j.get("time") or j.get("ts")
        try:
            when = datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
            if when.tzinfo is None:
                when = when.replace(tzinfo=timezone.utc)
        except Exception:
            when = None
        if when and when < cutoff:
            continue
        rows.append(
            {
                "when": when,
                "model": str(j.get("model") or "?"),
                "status": j.get("status"),
                "ms": j.get("ms") or j.get("durationMs") or 0,
            }
        )

print(f"teleai 记录（近 {HOURS} 小时）: {len(rows)} 条")
if not rows:
    sys.exit(0)

by_model = defaultdict(list)
for r in rows:
    by_model[r["model"]].append(r)

print(f"\n{'模型':<28}{'次数':>5}{'成功':>5}{'中位ms':>9}{'p90ms':>8}{'最慢ms':>8}")
for m, rs in sorted(by_model.items(), key=lambda kv: -len(kv[1])):
    ms = sorted(int(x["ms"] or 0) for x in rs)
    ok = sum(1 for x in rs if str(x["status"]) == "200")
    p90 = ms[min(len(ms) - 1, int(0.9 * len(ms)))]
    print(f"{m:<28}{len(rs):>5}{ok:>5}{int(statistics.median(ms)):>9}{p90:>8}{max(ms):>8}")

slow = [r for r in rows if int(r["ms"] or 0) > 8000]
print(f"\n慢于 8 秒的请求: {len(slow)} 条")
for r in slow[-12:]:
    t = r["when"].astimezone(timezone(timedelta(hours=8))).strftime("%m-%d %H:%M:%S") if r["when"] else "?"
    print(f"  {t}  {r['model']:<26} status={r['status']}  {int(r['ms'])}ms")

recent = rows[-15:]
print("\n最近 15 条：")
for r in recent:
    t = r["when"].astimezone(timezone(timedelta(hours=8))).strftime("%m-%d %H:%M:%S") if r["when"] else "?"
    print(f"  {t}  {r['model']:<26} {r['status']}  {int(r['ms'])}ms")
