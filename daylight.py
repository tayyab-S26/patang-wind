"""The game window for a day: daylight, not a fixed 8am-8pm.

Tayyab, 5 Dec 2026: "on winter sunrise is 7:30 till 4pm so practically we can do game
8am till 3:45". So a day's flying hours run from 8am (or sunrise, if later) to 15 minutes
before sunset, never past 8pm. A full day keeps the summer share: 9 good hours of 13
becomes 6 of 8 in December.

An hourly forecast at h:00 counts when h is inside [start, end]; end is the last whole
hour that starts before sunset - 15 min (sunset 15:53 -> 15:00 counts, so 8..15 = 8 hours).
Sun times from the NOAA solar formulas (to about a minute), no download needed.
"""
import datetime, math, json, os
from zoneinfo import ZoneInfo

LON_TZ = ZoneInfo("Europe/London")
_CFG = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "config.json")))
TH = _CFG["thresholds"]
END_BEFORE_SUNSET_MIN = TH.get("end_before_sunset_min", 15)


def sun(date, lat, lon):
    """(sunrise, sunset) as local UK decimal hours for date 'YYYY-MM-DD'."""
    d = datetime.date.fromisoformat(date)
    n = d.timetuple().tm_yday
    g = 2 * math.pi / 365 * (n - 1)
    eq = 229.18 * (0.000075 + 0.001868 * math.cos(g) - 0.032077 * math.sin(g)
                   - 0.014615 * math.cos(2 * g) - 0.040849 * math.sin(2 * g))
    dec = (0.006918 - 0.399912 * math.cos(g) + 0.070257 * math.sin(g) - 0.006758 * math.cos(2 * g)
           + 0.000907 * math.sin(2 * g) - 0.002697 * math.cos(3 * g) + 0.00148 * math.sin(3 * g))
    la = math.radians(lat)
    cosh = (math.cos(math.radians(90.833)) / (math.cos(la) * math.cos(dec)) - math.tan(la) * math.tan(dec))
    ha = math.degrees(math.acos(max(-1, min(1, cosh))))
    rise_utc = (720 - 4 * (lon + ha) - eq) / 60
    set_utc = (720 - 4 * (lon - ha) - eq) / 60
    off = datetime.datetime(d.year, d.month, d.day, 12, tzinfo=LON_TZ).utcoffset().total_seconds() / 3600
    return rise_utc + off, set_utc + off


def window(date, lat=51.0, lon=0.5):
    """(start_hour, end_hour, good_hours_needed) for a beach on a date."""
    rise, sset = sun(date, lat, lon)
    start = max(TH["hour_start"], int(round(rise)))
    end = min(TH["hour_end"], int(math.floor(sset - END_BEFORE_SUNSET_MIN / 60)))
    n = max(1, end - start + 1)
    base = TH["hour_end"] - TH["hour_start"] + 1
    need = max(1, int(round(TH["full_day_hours"] * n / base)))
    return start, end, need


def hm(x):
    return "%d:%02d" % (int(x), round((x % 1) * 60))


if __name__ == "__main__":
    for dt in ["2026-06-21", "2026-09-22", "2026-10-25", "2026-12-06", "2026-12-21", "2027-02-01", "2027-03-28"]:
        r, s = sun(dt, 50.7695, 0.0979)
        print(dt, "Seaford sunrise", hm(r), "sunset", hm(s), "window", window(dt, 50.7695, 0.0979))
