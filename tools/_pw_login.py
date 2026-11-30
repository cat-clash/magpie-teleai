import json
import os
import sys
import tempfile
import time

from playwright.sync_api import sync_playwright

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

LOGIN_URL = (
    "https://agent.teleai.com.cn/meter/teleagent-login/middle"
    "?redirect_url=https%3A%2F%2Fagent.teleai.com.cn%2Fteleagent"
)
WAIT_S = int(sys.argv[1]) if len(sys.argv) > 1 else 300
out = os.path.join(os.environ.get("TEMP", "/tmp"), "teleai-login.json")
profile = os.path.join(tempfile.gettempdir(), "teleai-pw-profile")

def dump(ctx):
    found = {}
    for c in ctx.cookies():
        host = c.get("domain", "").lstrip(".")
        if "teleai.com.cn" in host and c.get("value"):
            found[c["name"]] = c["value"]
    return found

def is_jwt(v):
    return isinstance(v, str) and v.count(".") == 2 and len(v) > 40

with sync_playwright() as p:
    ctx = p.chromium.launch_persistent_context(
        profile,
        channel="chrome",
        headless=False,
        args=["--no-first-run", "--no-default-browser-check", "--disable-features=Translate"],
    )
    page = ctx.pages[0] if ctx.pages else ctx.new_page()
    page.goto(LOGIN_URL, wait_until="domcontentloaded", timeout=60000)
    print("opened:", page.url, flush=True)
    print("请在弹出的 Chrome 窗口里完成天翼账号登录（扫码 / 手机号都行）", flush=True)

    deadline = time.time() + WAIT_S
    last = None
    result = None
    while time.time() < deadline:
        found = dump(ctx)
        names = sorted(found)
        if names != last:
            print("teleai cookies:", ", ".join("%s(%d)" % (n, len(found[n])) for n in names) or "(none)", flush=True)
            last = names
        for name in ("operationToken", "x-token", "accessToken", "operToken"):
            if is_jwt(found.get(name)):
                result = {"token": found[name], "cookieName": name, "all": found, "url": page.url}
                break
        if result:
            break
        time.sleep(2)

    if result:
        with open(out, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False, indent=2)
        print("GOT token via %s: %s... len=%d" % (result["cookieName"], result["token"][:10], len(result["token"])), flush=True)
        print("saved:", out, flush=True)
    else:
        print("TIMEOUT: no teleai JWT cookie", flush=True)
    ctx.close()

sys.exit(0 if result else 2)
