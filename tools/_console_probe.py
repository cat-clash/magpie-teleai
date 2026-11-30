"""看 TeleAI 控制台是否已登录 + 抓模型清单（不碰 cookie，只读页面）。

用 Playwright connect_over_cdp 连到用户真实 profile 的 Chrome，
打开 console.teleai.com.cn，打印标题/URL/页面上的模型名，并截图。
"""

import os
import sys

from playwright.sync_api import sync_playwright

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

PORT = sys.argv[1] if len(sys.argv) > 1 else "9377"
URL = sys.argv[2] if len(sys.argv) > 2 else "https://console.teleai.com.cn/"
OUT = os.environ.get("TEMP", "/tmp")

with sync_playwright() as p:
    browser = p.chromium.connect_over_cdp(f"http://127.0.0.1:{PORT}")
    ctx = browser.contexts[0]
    page = ctx.pages[0] if ctx.pages else ctx.new_page()
    try:
        page.goto(URL, wait_until="domcontentloaded", timeout=60000)
    except Exception as e:
        print("goto warn:", str(e)[:80])
    page.wait_for_timeout(5000)
    print("url:", page.url)
    print("title:", page.title())
    body = page.inner_text("body")
    print("body_len:", len(body))
    print("body_head:", body[:300].replace("\n", " | "))
    shot = os.path.join(OUT, "teleai-console.png")
    page.screenshot(path=shot, full_page=False)
    print("screenshot:", shot)
    browser.close()
