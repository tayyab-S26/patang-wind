#!/usr/bin/env python3
"""Build the club site (birmingham-kite-club.pages.dev) from docs/: the wind forecast as the
home page with a 'Beaches' tab next to Forecast / Wind map, and the beaches map at /beaches."""
import os, shutil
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
open("site/index.html", "w", encoding="utf-8").write(w)
shutil.copy("docs/beaches.html", "site/beaches.html")
print("site built:", sorted(os.listdir("site")), "tab" if anchor in w else "floating button")
