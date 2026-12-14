#!/usr/bin/env python3
"""The club brain: learn how each beach really flies from what members felt after a game.

Two jobs, both run by build_all.py on every build:

  snapshot()  keeps the day's hourly forecast for every beach (docs/club/fc/YYYY-MM.json),
              so a survey answered tonight can be matched to what the forecast said.
  learn()     reads the anonymous survey answers from the club app (/api/feedback.json:
              beach, date, 2-hour slot, "too light / good / too strong / onshore", count),
              matches each to the forecast for those hours, and works out per beach how many
              mph the felt wind ran above or below the forecast.

A beach's correction is only switched on (active) when there are enough answers and it
really makes the forecast agree better with members, so a handful of odd reports can't
move the call. build.py reads docs/club/brain.json and shifts that beach's wind by the
offset before scoring an hour. The club page shows the same file to members.
"""
import collections, datetime, json, math, os, urllib.request

ROOT = os.path.dirname(os.path.abspath(__file__))
CLUB = os.path.join(ROOT, "docs", "club")
FEEDBACK = "https://birmingham-kite-club.pages.dev/api/feedback.json"
TH = json.load(open(os.path.join(ROOT, "config.json")))["thresholds"]
MIN_SLOTS, MIN_GAMES, MIN_GAIN = 8, 2, 0.10   # when a beach's correction is trusted
WIND = {"none": "light", "light": "light", "good": "good", "strong": "strong", "gusty": "strong"}


def _save(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, separators=(",", ":"), sort_keys=True)
    os.replace(tmp, path)


def snapshot():
    """Bank today's and tomorrow's hourly forecast per beach from rich.json (made by _prototype_data.py).
    Rows are [hour, mean mph, gust mph, direction from, ...]; det = XC (GFS), detm = Met Office."""
    try:
        rich = json.load(open(os.path.join(ROOT, "rich.json"), encoding="utf-8"))
    except Exception as e:
        return "no rich.json (%s)" % e
    today = datetime.date.today()
    n = 0
    for site in rich.get("sites", []):
        for d in site.get("d", []):
            ld = d.get("ld")
            if ld not in (0, 1) or not (d.get("det") or d.get("detm")):
                continue
            date = (today + datetime.timedelta(days=ld)).isoformat()
            path = os.path.join(CLUB, "fc", date[:7] + ".json")
            try:
                book = json.load(open(path, encoding="utf-8"))
            except Exception:
                book = {}
            key = "d0" if ld == 0 else "d1"     # d0 = on the day (newest run), d1 = the evening before
            rows = {"xc": [r[:6] for r in d.get("det") or []], "met": [r[:6] for r in d.get("detm") or []],
                    "face": site.get("face")}
            book.setdefault(date, {}).setdefault(site["n"], {})[key] = rows
            _save(path, book)
            n += 1
    return "%d beach-days banked" % n


def _forecast_for(beach, date, slot, width=2):
    """Mean wind, gust and direction the forecast gave for this beach over [slot, slot+width)."""
    try:
        book = json.load(open(os.path.join(CLUB, "fc", date[:7] + ".json"), encoding="utf-8"))
    except Exception:
        return None
    e = book.get(date, {}).get(beach)
    if not e:
        return None
    snap = e.get("d0") or e.get("d1")
    ms, gs, xs, ys = [], [], 0.0, 0.0
    for model in ("xc", "met"):
        for r in snap.get(model) or []:
            if slot <= r[0] < slot + width and r[1] is not None and r[2] is not None:
                ms.append(r[1]); gs.append(r[2])
                if r[3] is not None:
                    xs += math.cos(math.radians(r[3])); ys += math.sin(math.radians(r[3]))
    if not ms:
        return None
    dirn = math.degrees(math.atan2(ys, xs)) % 360 if (xs or ys) else None
    return {"m": sum(ms) / len(ms), "g": sum(gs) / len(gs), "d": dirn, "face": snap.get("face")}


def _rain_for(beach, date):
    """Forecast rain (mm, both models averaged) over the flying hours 8am-6pm for that beach-day."""
    try:
        book = json.load(open(os.path.join(CLUB, "fc", date[:7] + ".json"), encoding="utf-8"))
    except Exception:
        return None
    e = book.get(date, {}).get(beach)
    snap = e and (e.get("d0") or e.get("d1"))
    if not snap:
        return None
    tot = []
    for model in ("xc", "met"):
        rows = [r for r in snap.get(model) or [] if len(r) > 5 and 8 <= r[0] < 18 and r[5] is not None]
        if rows:
            tot.append(sum(r[5] for r in rows))
    return sum(tot) / len(tot) if tot else None


def _call(m, g):
    if m < TH["mean_min"]:
        return "light"
    if m > TH["mean_max"] or g > TH["gust_max"]:
        return "strong"
    return "good"


def _offshore(d, face):
    if d is None or face is None:
        return None
    toward = (d + 180) % 360            # the wind blows TOWARD this bearing
    diff = abs((toward - face + 180) % 360 - 180)
    return diff <= TH["offshore_arc"]


def learn(feedback=None):
    if feedback is None:
        try:
            req = urllib.request.Request(FEEDBACK, headers={"User-Agent": "kite-club-build/1.0"})
            with urllib.request.urlopen(req, timeout=30) as r:
                feedback = json.load(r)
        except Exception as e:
            return "feedback not reachable (%s), brain kept as it was" % e
    beaches = collections.defaultdict(lambda: {"pts": [], "games": set(), "onshore": 0, "onshore_vs_off": 0,
                                               "unmatched": 0, "felt": collections.Counter(), "meas": []})
    for row in feedback.get("slots", []):
        b = beaches[row["beach"]]
        n = int(row.get("n") or 1)
        b["felt"][row["verdict"]] += n
        f = _forecast_for(row["beach"], row["date"], int(row["slot"]))
        if f is None:
            b["unmatched"] += n
            continue
        b["games"].add(row["date"])
        if row["verdict"] == "onshore":
            b["onshore"] += n
            if _offshore(f["d"], f["face"]):
                b["onshore_vs_off"] += n
            continue
        if row["verdict"] in WIND:
            b["pts"].append((f["m"], f["g"], WIND[row["verdict"]], n))

    # the hour-by-hour wind form (from 14 Dec 2026): a member's own numbers for one hour. Each hour is matched to the
    # forecast for that hour and turned into the same "too light / good / too strong" call the forecast makes, so it
    # teaches the beach's offset exactly like a tapped answer; the raw numbers are kept to show how far off it was.
    for row in feedback.get("hourly", []):
        b = beaches[row["beach"]]
        wind, gust = float(row["wind"]), float(row["gust"])
        f = _forecast_for(row["beach"], row["date"], int(row["hour"]), 1)
        if f is None:
            b["unmatched"] += 1
            continue
        b["games"].add(row["date"])
        b["felt"][_call(wind, gust)] += 1
        b["pts"].append((f["m"], f["g"], _call(wind, gust), 1))
        b["meas"].append((wind, gust, f["m"], f["g"]))

    rain = collections.defaultdict(lambda: {"games": 0, "said_wet_forecast_dry": 0, "said_dry_forecast_wet": 0, "agree": 0})
    for g in feedback.get("games", []):
        said_dry = int(g.get("rain_dry") or 0)
        said_wet = int(g.get("rain_light") or 0) + int(g.get("rain_stopped") or 0)
        if not (said_dry or said_wet):
            continue
        mm = _rain_for(g["beach"], g["date"])
        if mm is None:
            continue
        r = rain[g["beach"]]; r["games"] += 1
        felt_wet, fc_wet = said_wet > said_dry, mm >= TH.get("wet_mm", 0.5) * TH.get("wet_hours", 3)
        if felt_wet == fc_wet:
            r["agree"] += 1
        elif felt_wet:
            r["said_wet_forecast_dry"] += 1
        else:
            r["said_dry_forecast_wet"] += 1
        beaches[g["beach"]]

    out = {}
    for name, b in sorted(beaches.items()):
        total = sum(p[3] for p in b["pts"])

        def agree(k):
            return sum(p[3] for p in b["pts"] if _call(p[0] + k, p[1] + k) == p[2]) / total if total else 0

        before = agree(0)
        best_k, best = 0.0, before
        for i in range(-12, 13):                       # -6 .. +6 mph in half-mph steps
            k = i / 2
            a = agree(k)
            if a > best + 1e-9 or (abs(a - best) < 1e-9 and abs(k) < abs(best_k)):
                best_k, best = k, a
        active = total >= MIN_SLOTS and len(b["games"]) >= MIN_GAMES and best - before >= MIN_GAIN
        if total < MIN_SLOTS:
            says = "Learning: %d of %d answers so far." % (total, MIN_SLOTS)
        elif active:
            says = "Flies about %s mph %s than the forecast. Now used in the forecast." % (
                ("%g" % abs(best_k)), "stronger" if best_k > 0 else "lighter")
        else:
            says = "The forecast matches what members felt (%d%% agree)." % round(100 * before)
        if b["onshore_vs_off"]:
            says += " %d answer%s said onshore when the forecast said offshore." % (
                b["onshore_vs_off"], "" if b["onshore_vs_off"] == 1 else "s")
        meas = None
        if b["meas"]:
            k = len(b["meas"])
            meas = {"hours": k, "wind": round(sum(m[0] for m in b["meas"]) / k, 1), "gust": round(sum(m[1] for m in b["meas"]) / k, 1),
                    "fc_wind": round(sum(m[2] for m in b["meas"]) / k, 1), "fc_gust": round(sum(m[3] for m in b["meas"]) / k, 1)}
            says += " Members measured about %d mph gusting %d against a forecast of %d gusting %d (%d hour%s)." % (
                round(meas["wind"]), round(meas["gust"]), round(meas["fc_wind"]), round(meas["fc_gust"]), k, "" if k == 1 else "s")
        rr = rain.get(name)
        if rr and rr["games"]:
            says += " Rain: forecast right on %d of %d game days." % (rr["agree"], rr["games"])
        out[name] = {"rain": dict(rr) if rr else None, "slots": total + b["onshore"], "games": len(b["games"]), "offset_mph": best_k if active else 0,
                     "best_offset_mph": best_k, "agree_before": round(before, 3), "agree_after": round(best, 3),
                     "active": active, "onshore": b["onshore"], "onshore_vs_forecast_offshore": b["onshore_vs_off"],
                     "unmatched": b["unmatched"], "felt": dict(b["felt"]), "measured": meas, "says": says}
    all_beaches = [s["name"] for s in json.load(open(os.path.join(ROOT, "config.json")))["sites"]]
    brain = {"made": datetime.datetime.utcnow().strftime("%Y-%m-%dT%H:%MZ"), "beaches": out, "all_beaches": all_beaches,
             "rule": {"min_answers": MIN_SLOTS, "min_games": MIN_GAMES, "min_gain": MIN_GAIN},
             "note": "A beach's correction is used only after %d answers from %d+ game days, and only when it makes "
                     "the forecast agree with members at least %d%% more often." % (MIN_SLOTS, MIN_GAMES, round(100 * MIN_GAIN))}
    _save(os.path.join(CLUB, "brain.json"), brain)
    return "%d beaches, %d active" % (len(out), sum(1 for v in out.values() if v["active"]))


if __name__ == "__main__":
    import sys
    print(snapshot() if "snapshot" in sys.argv else learn())
