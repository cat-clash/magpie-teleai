import json
import os
import sys

from playwright.sync_api import sync_playwright

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

PORT = sys.argv[1] if len(sys.argv) > 1 else "9355"
endpoint = "http://127.0.0.1:%s" % PORT

with sync_playwright() as p:
    browser = p.chromium.connect_over_cdp(endpoint)
    print("connected:", browser.version)
    found = {}
    for ctx in browser.contexts:
        for c in ctx.cookies():
            host = c.get("domain", "").lstrip(".")
            if "teleai.com.cn" not in host:
                continue
            found[c["name"]] = c["value"]
            v = c["value"] or ""
            print("  %-24s %-30s len=%d %s" % (c["domain"], c["name"], len(v), (v[:16] + "...") if v else "(empty)"))
    dest = os.path.join(os.environ.get("TEMP", "/tmp"), "teleai-cookies-raw.json")
    with open(dest, "w", encoding="utf-8") as f:
        json.dump(found, f, ensure_ascii=False, indent=2)
    print("saved:", dest, "| keys:", sorted(found))
    browser.close()
