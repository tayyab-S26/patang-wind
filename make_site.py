#!/usr/bin/env python3
"""Build the club site (birmingham-kite-club.pages.dev) from docs/: the wind forecast as the
home page with a 'Beaches' tab next to Forecast / Wind map, and the beaches map at /beaches.
Also makes the site installable on a phone (PWA): manifest, kite icons, a small service worker."""
import os, shutil, struct, zlib
os.makedirs("site", exist_ok=True)
w = open("docs/prototype.html", encoding="utf-8").read()
anchor = '<button class="nb" data-s="live">Wind map</button>'
tab = ('<a class="nb" href="/beaches" style="text-decoration:none;display:inline-flex;'
       'align-items:center">Beaches</a>')
if anchor in w:
    w = w.replace(anchor, anchor + tab, 1)
else:  # page layout changed: fall back to a floating button so the map stays reachable
    btn = ('<a href="/beaches" style="position:fixed;right:14px;bottom:14px;z-index:99999;background:#e0245e;'
           'color:#fff;font:700 14px system-ui,sans-serif;padding:10px 14px;border-radius:999px;'
           'text-decoration:none;box-shadow:0 2px 10px rgba(0,0,0,.25)">Beaches map</a>')
    i = w.rfind("</body>")
    w = w[:i] + btn + w[i:] if i >= 0 else w + btn
b = open("docs/beaches.html", encoding="utf-8").read()

# ---- install on phone (PWA) ----
THEME = "#1f6fd1"
HEAD = ('<link rel="manifest" href="/manifest.json">'
        f'<meta name="theme-color" content="{THEME}">'
        '<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png">'
        '<link rel="apple-touch-icon" href="/apple-touch-icon.png">'
        '<meta name="apple-mobile-web-app-capable" content="yes">'
        '<meta name="mobile-web-app-capable" content="yes">'
        '<meta name="apple-mobile-web-app-title" content="Kite Club">'
        '<meta name="apple-mobile-web-app-status-bar-style" content="default">')
REG = ("<script>if('serviceWorker' in navigator){addEventListener('load',function(){"
       "navigator.serviceWorker.register('/sw.js').catch(function(){})})}</script>")

def pwa(page):
    if 'rel="manifest"' not in page:
        i = page.find("</head>")
        page = page[:i] + HEAD + page[i:] if i >= 0 else HEAD + page
    if "/sw.js" not in page:
        i = page.rfind("</body>")
        page = page[:i] + REG + page[i:] if i >= 0 else page + REG
    return page

def png(path, n, pad):
    """Kite (patang) icon drawn in pure Python, so the build needs no image library.
    pad = share of the edge kept clear (maskable icons need a safe zone)."""
    hexrgb = lambda h: tuple(int(h[i:i + 2], 16) for i in (1, 3, 5))
    sky, rani, saffron, white = hexrgb(THEME), hexrgb("#e0245e"), hexrgb("#f5a300"), (255, 255, 255)
    c = n / 2; r = n * (0.5 - pad) * 0.78          # kite half-size
    cy = c - r * 0.32
    rows = []
    for y in range(n):
        row = bytearray([0])
        for x in range(n):
            dx, dy = x + .5 - c, y + .5 - cy
            col = sky
            if abs(dx) + abs(dy) <= r:               # diamond kite
                col = rani if dy < 0 else saffron
                if abs(dx) < n * .012 or abs(dy) < n * .012:   # spars
                    col = white
            else:                                    # tail: two bows below the kite
                for k, ty in enumerate((cy + r * 1.22, cy + r * 1.5)):
                    if abs(dx) * .9 + abs(y + .5 - ty) * 1.6 < n * .045 and abs(dx) > n * .006:
                        col = saffron if k == 0 else rani
                if 0 < dy - r < r * .62 and abs(dx) < n * .007:
                    col = white
            row += bytes(col)
        rows.append(bytes(row))
    raw = zlib.compress(b"".join(rows), 9)
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    open(path, "wb").write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", n, n, 8, 2, 0, 0, 0))
                           + chunk(b"IDAT", raw) + chunk(b"IEND", b""))

png("site/icon-192.png", 192, .08)
png("site/icon-512.png", 512, .08)
png("site/icon-maskable-512.png", 512, .18)
png("site/apple-touch-icon.png", 180, .1)
open("site/manifest.json", "w", encoding="utf-8").write("""{
  "name": "Birmingham Kite Club",
  "short_name": "Kite Club",
  "description": "Wind forecast and beaches for the club",
  "start_url": "/",
  "scope": "/",
  "display": "standalone",
  "background_color": "#ffffff",
  "theme_color": "%s",
  "icons": [
    {"src": "/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any"},
    {"src": "/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any"},
    {"src": "/icon-maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable"}
  ],
  "shortcuts": [{"name": "Beaches", "url": "/beaches", "icons": [{"src": "/icon-192.png", "sizes": "192x192"}]}]
}
""" % THEME)
# Network first, so the forecast is always the newest; the last copy shows when there is no signal.
open("site/sw.js", "w", encoding="utf-8").write("""const C = 'kite-club-v1';
self.addEventListener('install', e => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET' || new URL(r.url).origin !== location.origin) return;
  e.respondWith(fetch(r).then(res => {
    if (res.ok) { const copy = res.clone(); caches.open(C).then(c => c.put(r, copy)); }
    return res;
  }).catch(() => caches.match(r).then(m => m || caches.match('/'))));
});
""")
open("site/_headers", "w", encoding="utf-8").write(
    "/sw.js\n  Cache-Control: no-cache\n/manifest.json\n  Content-Type: application/manifest+json\n")

open("site/index.html", "w", encoding="utf-8").write(pwa(w))
open("site/beaches.html", "w", encoding="utf-8").write(pwa(b))
print("site built:", sorted(os.listdir("site")), "tab" if anchor in w else "floating button")
