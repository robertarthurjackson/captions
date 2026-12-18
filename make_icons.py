#!/usr/bin/env python3
"""Generates site/icons/*.png (stdlib only): a white speech bubble with three yellow text lines on black."""
import zlib, struct, os
def png(path, n, pad):
    def px(x, y):
        l, r, t, b = pad, n - pad, int(n * .22), int(n * .68)
        rad = (r - l) * .12
        inside = l <= x < r and t <= y < b
        for cx, cy in ((l + rad, t + rad), (r - rad, t + rad), (l + rad, b - rad), (r - rad, b - rad)):
            if abs(x - cx) > 0 and ((x < l + rad or x > r - rad) and (y < t + rad or y > b - rad)):
                if (x - cx) ** 2 + (y - cy) ** 2 > rad ** 2 and abs(x - cx) < rad * 1.01 and abs(y - cy) < rad * 1.01:
                    inside = False
        tail = b <= y < b + (b - t) * .25 and l + (r - l) * .2 <= x < l + (r - l) * .2 + (b + (b - t) * .25 - y) * .9
        if inside or tail:
            lh = (b - t) / 7
            for i, w in enumerate((.8, .65, .45)):
                y0 = t + lh * (1.2 + i * 1.7)
                if y0 <= y < y0 + lh and l + (r - l) * .1 <= x < l + (r - l) * (.1 + w * .8):
                    return (0, 0, 0)
            return (255, 255, 255)
        return (0, 0, 0)
    raw = b"".join(b"\x00" + bytes(c for x in range(n) for c in px(x, y)) for y in range(n))
    ch = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
    open(path, "wb").write(b"\x89PNG\r\n\x1a\n" + ch(b"IHDR", struct.pack(">IIBBBBB", n, n, 8, 2, 0, 0, 0)) + ch(b"IDAT", zlib.compress(raw, 9)) + ch(b"IEND", b""))
d = os.path.join(os.path.dirname(os.path.abspath(__file__)), "site", "icons")
os.makedirs(d, exist_ok=True)
png(d + "/icon-192.png", 192, 22); png(d + "/icon-512.png", 512, 58)
png(d + "/apple-touch-icon.png", 180, 20); png(d + "/maskable-512.png", 512, 120)
