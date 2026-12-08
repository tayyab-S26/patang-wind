#!/usr/bin/env python3
"""Build the club site (birmingham-kite-club.pages.dev) from docs/: the wind forecast as the
home page with a 'Beaches' tab next to Forecast / Wind map, and the beaches map at /beaches.
Also makes the site installable on a phone (PWA): manifest, kite icons, a small service worker."""
import json, os, shutil, struct, zlib
os.makedirs("site", exist_ok=True)
w = open("docs/prototype.html", encoding="utf-8").read()
anchor = '<button class="nb" data-s="live">Wind map</button>'
tab = ''.join('<a class="nb" href="/%s" style="text-decoration:none;display:inline-flex;align-items:center">%s</a>'
              % (path, label) for path, label in (("beaches", "Beaches"), ("club", "Club")))
if anchor in w:
    w = w.replace(anchor, anchor + tab, 1)
else:  # page layout changed: fall back to a floating button so the map stays reachable
    btn = ('<a href="/beaches" style="position:fixed;right:14px;bottom:14px;z-index:99999;background:#e0245e;'
           'color:#fff;font:700 14px system-ui,sans-serif;padding:10px 14px;border-radius:999px;'
           'text-decoration:none;box-shadow:0 2px 10px rgba(0,0,0,.25)">Beaches map</a>')
    i = w.rfind("</body>")
    w = w[:i] + btn + w[i:] if i >= 0 else w + btn
# app name is UKFA (his call, 7 Dec): forecast page title + header
import re as _re
w = _re.sub(r'<div class="brand"><svg[^>]*>.*?</svg>', '<div class="brand"><img src="/icon-192.png" alt="UKFA" style="width:30px;height:30px;border-radius:7px;margin-right:8px;vertical-align:middle">', w, count=1, flags=_re.S)
w = w.replace("<title>Patang Wind — beach planner</title>", "<title>UKFA forecast</title>", 1).replace("<h1>Patang Wind</h1>", "<h1>UKFA</h1>", 1)
b = open("docs/beaches.html", encoding="utf-8").read()
# the beaches page header: a Club link beside its "Wind forecast" link
b = b.replace('>Wind forecast</a>', '>Wind forecast</a><a class="wf" href="/club" style="margin-left:8px">Club</a>', 1)
club = open("club_page.html", encoding="utf-8").read()

# ---- install on phone (PWA) ----
THEME = "#1f6fd1"
HEAD = ('<link rel="manifest" href="/manifest.json">'
        f'<meta name="theme-color" content="{THEME}">'
        '<link rel="icon" type="image/png" sizes="48x48" href="/favicon.png">'
        '<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png">'
        '<link rel="apple-touch-icon" href="/apple-touch-icon.png">'
        '<meta name="apple-mobile-web-app-capable" content="yes">'
        '<meta name="mobile-web-app-capable" content="yes">'
        '<meta name="apple-mobile-web-app-title" content="UKFA">'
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

# UKFA logo icons (made from assets/ukfa_logo_1024.jpg); the drawn kite is only a fallback if they are missing
for name, n, pad in (("icon-192.png", 192, .08), ("icon-512.png", 512, .08), ("icon-maskable-512.png", 512, .18), ("apple-touch-icon.png", 180, .1)):
    if os.path.exists("assets/" + name):
        shutil.copy("assets/" + name, "site/" + name)
    else:
        png("site/" + name, n, pad)
if os.path.exists("assets/favicon-48.png"):
    shutil.copy("assets/favicon-48.png", "site/favicon.png")
    shutil.copy("assets/ukfa_logo_1024.jpg", "site/ukfa-logo.jpg")
open("site/manifest.json", "w", encoding="utf-8").write("""{
  "name": "UKFA - UK Kite Flying Association",
  "short_name": "UKFA",
  "description": "Wind forecast and beaches for the club",
  "start_url": "/",
  "scope": "/",
  "display": "standalone",
  "background_color": "#020818",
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
open("site/sw.js", "w", encoding="utf-8").write("""const C = 'kite-club-v3';
self.addEventListener('install', e => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
// A push carries no text: ask the club app what it is about, then show it.
self.addEventListener('push', e => {
  e.waitUntil(fetch('/api/pending', {credentials: 'same-origin', cache: 'no-store'})
    .then(r => r.json()).catch(() => ({title: 'UKFA', body: 'Open the app', url: '/club'}))
    .then(p => self.registration.showNotification(p.title || 'UKFA', {
      body: p.body || '', icon: '/icon-192.png', badge: '/icon-192.png', data: {url: p.url || '/club'}, tag: p.url || 'kc'})));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/club';
  e.waitUntil(self.clients.matchAll({type: 'window', includeUncontrolled: true}).then(list => {
    for (const c of list) { if ('focus' in c) { c.navigate(url).catch(() => {}); return c.focus(); } }
    return self.clients.openWindow(url);
  }));
});
self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET' || new URL(r.url).origin !== location.origin) return;
  if (new URL(r.url).pathname.startsWith('/api/')) return;   // never cache members' data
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
open("site/club.html", "w", encoding="utf-8").write(pwa(club))

# Google Play app (Trusted Web Activity, id club.ukfa.app): this file lets the app open the site full screen with no
# browser bar. Fingerprints = our upload key + Google Play's app-signing key (Play's added 8 Dec 2026).
ANDROID_FINGERPRINTS = [
    "8F:9D:CB:6C:EF:42:6B:CA:F4:10:DE:8C:5C:B1:85:98:09:12:9D:56:0C:57:AD:9C:53:18:CE:FD:B0:2C:0A:77",
    "83:7B:DB:B1:E7:E0:EC:81:E2:21:BF:62:ED:0B:2A:97:B8:B0:8D:42:27:E4:D7:4B:65:F7:8D:69:1F:75:BA:AB",   # Google Play app signing
]
os.makedirs("site/.well-known", exist_ok=True)
open("site/.well-known/assetlinks.json", "w", encoding="utf-8").write(json.dumps([{
    "relation": ["delegate_permission/common.handle_all_urls"],
    "target": {"namespace": "android_app", "package_name": "club.ukfa.app", "sha256_cert_fingerprints": ANDROID_FINGERPRINTS},
}], indent=1))
with open("site/_headers", "a", encoding="utf-8") as f:
    f.write("/.well-known/assetlinks.json\n  Content-Type: application/json\n")

# Privacy page (App Store and Google Play need a public link to it)
PRIVACY = """<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>UKFA app privacy</title><link rel="icon" href="/favicon.png">
<style>body{font:16px/1.55 -apple-system,system-ui,Segoe UI,Roboto,sans-serif;max-width:720px;margin:0 auto;padding:24px 18px 60px;
background:#020818;color:#e8edf7}h1{font-size:26px;margin:8px 0 4px}h2{font-size:18px;margin:26px 0 6px;color:#f3c969}
a{color:#8ec5ff}.muted{color:#9aa7bd}li{margin:4px 0}</style></head><body>
<p><a href="/club">&larr; Back to the app</a></p>
<h1>UKFA app privacy</h1><p class="muted">UK Kite Flying Association (UKFA). Last updated 8 December 2026.</p>
<p>The UKFA app is the club app for UKFA members: the wind forecast for our beaches, game days, and a short survey after
each game about how the wind really was. The app is published on the App Store and Google Play by Strategzilla LLC on
UKFA's behalf.</p>
<h2>What we keep</h2><ul>
<li><b>Your account:</b> your name, mobile number and the area you drive from.</li>
<li><b>Game days:</b> whether you are going, whether you flew, and your answers about the wind and rain, plus any note you type.</li>
<li><b>Membership form</b> (only if you fill it in): full name, email, home address and postcode, an emergency contact,
how long you have flown kites, an optional safety note, and whether UKFA may post photos of you.</li>
<li><b>Notifications:</b> the address Apple or Google gives your phone so we can send you notifications.</li>
<li><b>Sign-in:</b> a cookie that keeps you signed in on your phone.</li></ul>
<p>We do not use advertising, analytics or tracking of any kind, and we never sell or share your details.</p>
<h2>Why we keep it</h2><ul>
<li>To run the club: approve members, tell you about game days and ask how the wind was.</li>
<li>To make the wind forecast better: your wind answers teach the forecast for each beach.</li>
<li>To keep the register of members the law requires of a company limited by guarantee.</li></ul>
<h2>Who can see it</h2><ul>
<li>Club admins see members' names, numbers, areas and membership details.</li>
<li>Other members see the club's top flyers list (the name you joined with and how many games you have flown) and how many people are going to a game day.</li>
<li>Our host, Cloudflare, stores the data. Apple and Google deliver notifications.</li></ul>
<h2>Deleting your account</h2>
<p>In the app, open <b>Club</b> and tap <b>Delete my account</b> at the bottom. Your account, phones, sign-ins and
messages are deleted straight away. Your wind answers stay, without your name, because they teach the forecast.
If the committee admitted you as a UKFA member, your name, address and the dates you joined and left stay on the
register of members, as company law requires; your email, emergency contact and safety note are deleted.</p>
<h2>Contact</h2><p>Questions or requests about your data: <a href="mailto:appsupport@strategzilla.com">appsupport@strategzilla.com</a>.</p>
</body></html>"""
open("site/privacy.html", "w", encoding="utf-8").write(PRIVACY)
# UKFA Articles + Safety Code that members agree to in the club app (served at /rules)
shutil.copy("ukfa_rules.html", "site/rules.html")

# ---- the club app's server part and its data ----
# Pages Functions live in ./functions next to where wrangler runs; /api/* goes to club_api.js.
os.makedirs("functions/api", exist_ok=True)
shutil.copy("club_api.js", "functions/api/[[route]].js")
# what the server reads to find game days: NOTAMs near our beaches (it keeps only ours, by permission number)
try:
    rich = json.load(open("rich.json", encoding="utf-8"))
    notams = [{k: it.get(k) for k in ("beach", "ref", "text", "from", "to")} for it in rich.get("notam", {}).get("items", [])]
except Exception:
    notams = []
# every kite NOTAM in the UK (public data) for the admin log of other groups' permissions
try:
    kite = json.load(open("kite_notams.json", encoding="utf-8"))
except Exception:
    kite = {"ok": False, "items": []}
open("site/club-data.json", "w", encoding="utf-8").write(json.dumps({"notams": notams, "kite": kite}))
if os.path.exists("docs/club/brain.json"):
    shutil.copy("docs/club/brain.json", "site/brain.json")
else:
    open("site/brain.json", "w", encoding="utf-8").write(json.dumps(
        {"beaches": {}, "all_beaches": [s["name"] for s in json.load(open("config.json"))["sites"]]}))
# nudge the club app: pick up new game days, send game-day notices and after-game surveys.
# (Runs before this build's deploy, so it works from the last deploy's NOTAM list: at most 2 h behind.)
try:
    import urllib.request
    req = urllib.request.Request("https://birmingham-kite-club.pages.dev/api/tick", headers={"User-Agent": "kite-club-build/1.0"})
    print("club tick:", urllib.request.urlopen(req, timeout=60).read().decode()[:300])
except Exception as e:
    print("club tick skipped:", e)
print("site built:", sorted(os.listdir("site")), "tab" if anchor in w else "floating button")
