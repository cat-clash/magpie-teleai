import json
import os
import sys
import time

from playwright.sync_api import sync_playwright

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

PROFILE = os.path.join(os.environ.get("TEMP", "/tmp"), "teleai-login-prof")
TMP = os.environ.get("TEMP", "/tmp")
TARGET = sys.argv[1] if len(sys.argv) > 1 else "https://agent.teleai.com.cn/teleagent"
WAIT_S = int(sys.argv[2]) if len(sys.argv) > 2 else 25

with sync_playwright() as p:
    ctx = p.chromium.launch_persistent_context(
        PROFILE, channel="chrome", headless=False,
        args=["--no-first-run", "--no-default-browser-check"],
        viewport={"width": 1280, "height": 900},
    )
    page = ctx.pages[0] if ctx.pages else ctx.new_page()
    page.goto(TARGET, wait_until="domcontentloaded", timeout=90000)
    page.wait_for_timeout(WAIT_S * 1000)
    print("url:", page.url)
    print("title:", page.title())

    cookies = [c for c in ctx.cookies() if "teleai.com.cn" in c.get("domain", "")]
    print("cookies:", [(c["domain"], c["name"], len(c["value"] or "")) for c in cookies])

    for name in ("x-token", "accessToken", "operationToken", "operToken"):
        for c in cookies:
            if c["name"] == name:
                v = c["value"] or ""
                print("TOKEN?", name, "dom=%s" % c["domain"], "dots=%d" % v.count("."), "len=%d" % len(v))
                if v.count(".") == 2 and len(v) > 60:
                    out = os.path.join(TMP, "teleai-login.json")
                    with open(out, "w", encoding="utf-8") as f:
                        json.dump({"name": name, "token": v, "domain": c["domain"],
                                   "cookies": {x["name"]: x["value"] for x in cookies}}, f, ensure_ascii=False, indent=2)
                    print("SAVED", out)

    try:
        keys = page.evaluate(
            "() => ({local: Object.entries(localStorage).map(([k,v]) => [k, String(v).length]),"
            " session: Object.entries(sessionStorage).map(([k,v]) => [k, String(v).length])})"
        )
        print("storage:", json.dumps(keys, ensure_ascii=False))
    except Exception as e:
        print("storage fail:", e)

    shot = os.path.join(TMP, "teleai-after-login.png")
    page.screenshot(path=shot)
    print("screenshot:", shot)
    time.sleep(2)
    ctx.close()
