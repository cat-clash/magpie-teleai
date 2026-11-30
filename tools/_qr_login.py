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
OUT = os.path.join(TMP, "teleai-login.json")
WAIT_S = int(sys.argv[1]) if len(sys.argv) > 1 else 600

LOGIN_URL = (
    "https://agent.teleai.com.cn/meter/teleagent-login/middle"
    "?redirect_url=https%3A%2F%2Fagent.teleai.com.cn%2Fteleagent"
)
TOKEN_ORDER = ["x-token", "accessToken", "operationToken", "operToken"]


def pick(ctx):
    cookies = [c for c in ctx.cookies() if "teleai.com.cn" in c.get("domain", "")]
    for name in TOKEN_ORDER:
        for c in cookies:
            v = c.get("value") or ""
            if c["name"] == name and v.count(".") == 2 and len(v) > 60:
                return {"name": name, "token": v, "domain": c["domain"],
                        "cookies": {x["name"]: x["value"] for x in cookies}}, cookies
    return None, cookies


with sync_playwright() as p:
    ctx = p.chromium.launch_persistent_context(
        PROFILE, channel="chrome", headless=False,
        args=["--no-first-run", "--no-default-browser-check"],
        viewport={"width": 1280, "height": 900},
    )
    page = ctx.pages[0] if ctx.pages else ctx.new_page()
    page.goto(LOGIN_URL, wait_until="domcontentloaded", timeout=90000)
    print("opened:", page.url, flush=True)

    deadline = time.time() + WAIT_S
    last_sig = ""
    saved = False
    while time.time() < deadline:
        try:
            url = page.url
        except Exception:
            url = "(page closed)"
        got, cookies = pick(ctx)
        sig = "%s | %s" % (url[:90], ",".join(sorted(c["name"] for c in cookies)))
        if sig != last_sig:
            print("state:", sig, flush=True)
            last_sig = sig
        if got:
            with open(OUT, "w", encoding="utf-8") as f:
                json.dump(got, f, ensure_ascii=False, indent=2)
            print("GOT %s len=%d saved=%s" % (got["name"], len(got["token"]), OUT), flush=True)
            saved = True
            break
        time.sleep(2)

    if not saved:
        print("TIMEOUT 未拿到 token；当前 cookie:", [c["name"] for c in pick(ctx)[1]], flush=True)
        try:
            page.screenshot(path=os.path.join(TMP, "teleai-login-timeout.png"))
        except Exception:
            pass
    time.sleep(3)
    ctx.close()
