import json
import os
import sys

from playwright.sync_api import sync_playwright

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

PROFILE = os.path.join(os.environ.get("TEMP", "/tmp"), "teleai-login-prof")
TMP = os.environ.get("TEMP", "/tmp")
TOKEN_ORDER = ["x-token", "accessToken", "operationToken", "operToken"]

with sync_playwright() as p:
    ctx = p.chromium.launch_persistent_context(
        PROFILE, channel="chrome", headless=False,
        args=["--no-first-run", "--no-default-browser-check"],
        viewport={"width": 1280, "height": 900},
    )
    print("pages:", [pg.url for pg in ctx.pages])
    cookies = [c for c in ctx.cookies() if "teleai.com.cn" in c.get("domain", "")]
    for c in cookies:
        print("  %-22s %-32s len=%d" % (c["domain"], c["name"], len(c["value"] or "")))

    got = None
    for name in TOKEN_ORDER:
        for c in cookies:
            v = c["value"] or ""
            if c["name"] == name and v.count(".") == 2 and len(v) > 60:
                got = {"name": name, "token": v, "domain": c["domain"],
                       "cookies": {x["name"]: x["value"] for x in cookies}}
                break
        if got:
            break

    if got:
        out = os.path.join(TMP, "teleai-login.json")
        with open(out, "w", encoding="utf-8") as f:
            json.dump(got, f, ensure_ascii=False, indent=2)
        print("GOT", got["name"], "len=%d" % len(got["token"]), "->", out)
    else:
        print("no 3-segment token yet")
    ctx.close()
