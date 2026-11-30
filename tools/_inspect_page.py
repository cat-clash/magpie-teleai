import json
import os
import sys

from playwright.sync_api import sync_playwright

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

PORT = sys.argv[1] if len(sys.argv) > 1 else "9366"
endpoint = "http://127.0.0.1:%s" % PORT
out_dir = os.path.join(os.environ.get("TEMP", "/tmp"))

with sync_playwright() as p:
    browser = p.chromium.connect_over_cdp(endpoint)
    ctx = browser.contexts[0]
    page = ctx.pages[0] if ctx.pages else ctx.new_page()
    if "teleai" not in page.url:
        page.goto("https://agent.teleai.com.cn/teleagent-space", wait_until="domcontentloaded", timeout=60000)
    page.wait_for_timeout(4000)
    print("url:", page.url)
    print("title:", page.title())

    for base in ("https://agent.teleai.com.cn", "https://console.teleai.com.cn", "https://www.teleai.com.cn"):
        ck = ctx.cookies([base])
        names = [(c["name"], len(c["value"])) for c in ck]
        print(base, "->", names)

    # 页面里的 localStorage / sessionStorage 键（只看名字与长度，不打印值）
    try:
        keys = page.evaluate(
            "() => ({local: Object.entries(localStorage).map(([k,v]) => [k, String(v).length]),"
            " session: Object.entries(sessionStorage).map(([k,v]) => [k, String(v).length])})"
        )
        print("storage keys:", json.dumps(keys, ensure_ascii=False))
    except Exception as e:
        print("storage read fail:", e)

    shot = os.path.join(out_dir, "teleagent-space.png")
    page.screenshot(path=shot, full_page=False)
    print("screenshot:", shot)
    browser.close()
