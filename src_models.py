#!/usr/bin/env python3
"""How many of the seven free weather models call a full day, and how often that came true.

Tayyab, 10 Dec 2026: "yes add it" (a line on each beach-day: "4 of 7 models agree", with its track record).
Track record = study_models.py: each model's forecast 1-5 days ahead vs the wind MEASURED at the nearest
coastal station, 9 beaches, Oct 2024 -> Dec 2026. agree_rates.json holds, per days-ahead, how often a day
was really a full day when 0, 1, 2, 3 or 4+ models called it. Rebuild it with:  python3 src_models.py rates

Same rule as the board and the study: good hour = 11-18 mph mean, gust <= 26, offshore; daylight game hours;
ECMWF and JMA are judged on speed + direction only because that is how the study could score them.
One Open-Meteo request per beach (all seven models in it), free, no key.
"""
import collections, json, os, sys, time, urllib.request

import daylight

ROOT = os.path.dirname(os.path.abspath(__file__))
CFG = json.load(open(os.path.join(ROOT, "config.json")))
TH = CFG["thresholds"]
MODELS = {"gfs_seamless": "XCWeather (GFS)", "ukmo_seamless": "Met Office", "ecmwf_ifs025": "European",
          "icon_seamless": "German", "meteofrance_seamless": "French", "gem_seamless": "Canadian",
          "jma_seamless": "Japanese"}
NOGUST = {"ecmwf_ifs025", "jma_seamless"}
RATES = os.path.join(ROOT, "agree_rates.json")
UA = {"User-Agent": "patang-wind-planner/1.0 (hobby; github pages)"}


def _get(url, tries=4):
    for i in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
                return json.load(r)
        except Exception:
            time.sleep(5 * (i + 1))
    raise RuntimeError("models service did not answer")


def angd(a, b):
    return abs((a - b + 180) % 360 - 180)


def good(w, g, d, face, use_gust):
    if w is None or d is None:
        return False
    if use_gust and (g is None or g > TH["gust_max"]):
        return False
    return TH["mean_min"] <= w <= TH["mean_max"] and angd((d + 180) % 360, face) <= TH["offshore_arc"]


def beach(site):
    """{date: {'k': models calling a full day, 'of': models with a forecast that day, 'yes': [names]}}."""
    H = _get("https://api.open-meteo.com/v1/forecast?latitude=%s&longitude=%s&hourly=wind_speed_10m,wind_gusts_10m,"
             "wind_direction_10m&wind_speed_unit=mph&timezone=Europe/London&forecast_days=16&models=%s"
             % (site["lat"], site["lon"], ",".join(MODELS)))["hourly"]
    face = site["face_deg"]
    t = H["time"]
    out = collections.defaultdict(lambda: {"k": 0, "of": 0, "yes": []})
    for m, name in MODELS.items():
        w, g, d = (H.get("%s_%s" % (v, m), [None] * len(t)) for v in ("wind_speed_10m", "wind_gusts_10m", "wind_direction_10m"))
        byday = collections.defaultdict(list)
        for i, tt in enumerate(t):
            byday[tt[:10]].append((int(tt[11:13]), w[i], g[i], d[i]))
        for date, hrs in byday.items():
            a, b, need = daylight.window(date, site["lat"], site["lon"])
            inw = [x for x in hrs if a <= x[0] <= b]
            if sum(x[1] is not None for x in inw) < (b - a):          # this model does not reach this day
                continue
            n = sum(good(x[1], x[2], x[3], face, m not in NOGUST) for x in inw)
            o = out[date]
            o["of"] += 1
            if n >= need:
                o["k"] += 1
                o["yes"].append(name)
    return dict(out)


def rates():
    try:
        return json.load(open(RATES))
    except Exception:
        return {}


def rate_for(r, lead, k):
    """(share that came true, days behind it) for k models agreeing at this many days ahead, or None past 5 days."""
    L = str(max(1, lead))
    if L not in r.get("by_lead", {}):
        return None
    v = r["by_lead"][L].get(str(min(k, 4)))
    return v


def pull(sites):
    res = {}
    for s in sites:
        try:
            res[s["name"]] = beach(s)
        except Exception as e:
            print("models skipped for", s["name"], e)
        time.sleep(1)
    return res


def build_rates():
    """agree_rates.json from study/models_rows.json (written by study_models.py)."""
    rows = json.load(open(os.path.join(ROOT, "study", "models_rows.json")))
    labs = ["GFS", "ECMWF", "UKMO", "ICON", "MeteoFrance", "GEM", "JMA"]
    out = {"note": "share of days that were really full days, by how many of the 7 models called a full day; "
                   "measured at 9 beaches' nearest coastal stations", "beaches": sorted({r["b"] for r in rows}),
           "period": [min(r["d"] for r in rows), max(r["d"] for r in rows)], "base_rate": None, "by_lead": {}}
    out["base_rate"] = round(100 * sum(r["act"] for r in rows) / len(rows))
    for L in range(1, 6):
        grp = collections.defaultdict(lambda: [0, 0])
        for r in rows:
            ks = ["%s%d" % (lab, L) for lab in labs if "%s%d" % (lab, L) in r]
            if len(ks) < 5:
                continue
            k = min(4, sum(r[x] >= r["need"] for x in ks))
            grp[k][0] += r["act"]; grp[k][1] += 1
        out["by_lead"][str(L)] = {str(k): [round(100 * a / n), n] for k, (a, n) in sorted(grp.items())}
    json.dump(out, open(RATES, "w"), indent=1)
    return out


if __name__ == "__main__":
    if sys.argv[1:] == ["rates"]:
        print(json.dumps(build_rates(), indent=1))
    else:
        s = [x for x in CFG["sites"] if x["name"] == (sys.argv[1] if len(sys.argv) > 1 else "Skegness")][0]
        for d, v in sorted(beach(s).items()):
            print(d, v)
