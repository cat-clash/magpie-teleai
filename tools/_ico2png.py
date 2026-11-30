import sys
from PIL import Image

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

src = sys.argv[1]
dst = sys.argv[2]

im = Image.open(src)
print("format:", im.format, "sizes:", getattr(im, "info", {}).get("sizes"))
# ICO 里挑最大的一张
best = None
for size in sorted(im.info.get("sizes", [(im.width, im.height)])):
    try:
        im.size = size
        frame = im.convert("RGBA")
    except Exception:
        continue
    if best is None or frame.width > best.width:
        best = frame
if best is None:
    best = im.convert("RGBA")
best.save(dst, "PNG")
print("saved:", dst, best.size, "bytes:", __import__("os").path.getsize(dst))
