// UKFA (UK Kite Flying Association) app: members, game days, push notifications and the after-game survey.
// Cloudflare Pages Function, copied by make_site.py to functions/api/[[route]].js.
// Storage: the D1 database bound as DB (database "kite-club"). Tables are created on first use.
// Push: standard Web Push with VAPID. The key pair is made by this code and kept in the database,
// so no secret is ever typed anywhere. Pushes carry no payload; the phone asks /api/pending what to show.

const SITE = "https://birmingham-kite-club.pages.dev";
const CLUB_ARS = ["AR-2026-11172", "AR-2026-11372"];          // our CAA permission numbers: a NOTAM carrying one is a club game
const VERDICTS = ["none", "light", "good", "strong", "gusty", "onshore"];
const RAINS = ["dry", "light", "stopped"];
const BLOWS = ["sea", "along", "land"], SHAPES = ["trees", "buildings", "dunes", "open"],
  HOWS = ["meter", "app", "feel"], WHYS = ["none", "light", "strong", "gusty", "other"],
  AIRS = ["dry", "normal", "damp"], WETS = ["none", "mist", "drizzle", "rain"], SKIES = ["sun", "mixed", "cloud"];
const COOKIE = "kc";
// iPhone app: Apple team + app id. The signing key is a Cloudflare secret (APNS_KEY = the .p8 text, APNS_KEY_ID), never in this code.
const APNS_TEAM = "KYZY56K972", APNS_TOPIC = "club.ukfa.app";
let ENV = {};
// UK Kite Flying Association membership. Members agree on screen (ticks + typed name); no paper signature.
// The version below is what each member agreed to; change it whenever the articles or Safety Code change.
const ORG = "UK Kite Flying Association";
const DOCS_VERSION = "UKFA Articles of Association and Safety Code, draft of 7 Dec 2026";
const AGREE = ["age", "articles", "guarantee", "risk", "line", "data"];   // every one must be ticked

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS members (id INTEGER PRIMARY KEY, name TEXT, phone TEXT UNIQUE, area TEXT,
     status TEXT DEFAULT 'pending', admin INTEGER DEFAULT 0, created TEXT)`,
  `CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, member_id INTEGER, admin_ok INTEGER DEFAULT 0,
     created TEXT, ua TEXT)`,
  `CREATE TABLE IF NOT EXISTS subs (endpoint TEXT PRIMARY KEY, member_id INTEGER, p256dh TEXT, auth TEXT, created TEXT)`,
  `CREATE TABLE IF NOT EXISTS games (id INTEGER PRIMARY KEY, beach TEXT, date TEXT, start TEXT, end TEXT, ref TEXT,
     source TEXT, notice_sent INTEGER DEFAULT 0, survey_sent INTEGER DEFAULT 0, created TEXT, UNIQUE(beach, date))`,
  `CREATE TABLE IF NOT EXISTS going (game_id INTEGER, member_id INTEGER, going INTEGER, flew INTEGER, rain TEXT, note TEXT,
     updated TEXT, PRIMARY KEY (game_id, member_id))`,
  `CREATE TABLE IF NOT EXISTS reports (game_id INTEGER, member_id INTEGER, slot INTEGER, verdict TEXT, created TEXT,
     PRIMARY KEY (game_id, member_id, slot))`,
  // the after-game wind form (from 14 Dec 2026): what each member measured or felt, hour by hour, in mph
  `CREATE TABLE IF NOT EXISTS wind_obs (game_id INTEGER, member_id INTEGER, hour INTEGER, wind INTEGER, gust INTEGER,
     created TEXT, PRIMARY KEY (game_id, member_id, hour))`,
  // ...and about their spot: which way it blew, what around them changed it, how they got the numbers, why they didn't fly
  `CREATE TABLE IF NOT EXISTS wind_spot (game_id INTEGER, member_id INTEGER, blow TEXT, shape TEXT, how TEXT, why TEXT,
     created TEXT, PRIMARY KEY (game_id, member_id))`,
  // after a game: was the member actually there (1) or not (0). "going" is what they said BEFORE the game.
  `CREATE TABLE IF NOT EXISTS attended (game_id INTEGER, member_id INTEGER, there INTEGER, updated TEXT,
     PRIMARY KEY (game_id, member_id))`,
  `CREATE TABLE IF NOT EXISTS inbox (id INTEGER PRIMARY KEY, member_id INTEGER, kind TEXT, game_id INTEGER,
     title TEXT, body TEXT, url TEXT, created TEXT)`,
  `CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)`,
  // iPhone app (App Store): Apple's notification address for each phone. env = sandbox (test builds) or production.
  `CREATE TABLE IF NOT EXISTS apns (token TEXT PRIMARY KEY, member_id INTEGER, env TEXT, created TEXT)`,
  // the register of members (Companies Act: name, address, date admitted, date left). One row per app account.
  // When someone leaves, contact and emergency details are wiped; name, address and dates stay as the law requires.
  `CREATE TABLE IF NOT EXISTS membership (member_id INTEGER PRIMARY KEY, full_name TEXT, email TEXT, address TEXT,
     postcode TEXT, em_name TEXT, em_rel TEXT, em_phone TEXT, years TEXT, safety_note TEXT, photo_ok INTEGER DEFAULT 0,
     agreed TEXT, docs_version TEXT, agreed_at TEXT, applied_at TEXT, pay_ref TEXT, fee_paid_at TEXT, member_no INTEGER,
     admitted_at TEXT, admitted_by TEXT, left_at TEXT, updated TEXT)`,
  // every kite NOTAM in the UK as we saw it (admin only). first_seen = when our 2-hourly read first had it;
  // gone_at = it left the map before its end time (withdrawn or replaced). source = where we first saw it
  // ('notaminfo' live read, or 'history' = our forecast page's git history, beaches nearby only); live = 1 once a live read has it.
  `CREATE TABLE IF NOT EXISTS notam_log (ref TEXT PRIMARY KEY, place TEXT, lat REAL, lon REAL, text TEXT,
     phones TEXT, ar TEXT, from_t TEXT, to_t TEXT, first_seen TEXT, last_seen TEXT, gone_at TEXT, source TEXT,
     live INTEGER DEFAULT 0)`,
];
let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  // columns added after the table first went live (an error here only means the column is already there)
  for (const c of ["air", "wet", "sky"]) { try { await db.prepare(`ALTER TABLE wind_spot ADD COLUMN ${c} TEXT`).run(); } catch (e) {} }
  schemaReady = true;
}

// ---------- small helpers ----------
const nowIso = () => new Date().toISOString();
const json = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), {
    status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
const bad = (msg, status = 400) => json({ error: msg }, status);
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64uStr = (s) => b64u(new TextEncoder().encode(s));
function randToken() {
  const a = new Uint8Array(24); crypto.getRandomValues(a); return b64u(a);
}
function uk(d = new Date()) {   // UK local date + hour
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false,
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: parseInt(p.hour, 10) % 24 };
}
function addDays(dateStr, n) {
  const d = new Date(dateStr + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
}
function niceDate(dateStr) {
  return new Date(dateStr + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}
function getCookie(req, name) {
  const m = (req.headers.get("cookie") || "").match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)"));
  return m ? m[1] : null;
}
const setCookie = (token) => `${COOKIE}=${token}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`;
const clean = (s, n) => String(s || "").replace(/[\u0000-\u001f<>]/g, " ").trim().slice(0, n);
const digits = (s) => {
  let d = String(s || "").replace(/\D/g, "");
  if (d.startsWith("44")) d = "0" + d.slice(2);
  return d;
};

async function body(req) {
  if (!(req.headers.get("content-type") || "").includes("application/json")) throw new Error("json only");
  return await req.json();
}

// who is calling: {session, member} or nulls
async function who(req, db) {
  const t = getCookie(req, COOKIE);
  if (!t) return { session: null, member: null };
  const s = await db.prepare("SELECT * FROM sessions WHERE token = ?").bind(t).first();
  if (!s) return { session: null, member: null };
  const m = await db.prepare("SELECT * FROM members WHERE id = ?").bind(s.member_id).first();
  return { session: s, member: m };
}
const isMember = (w) => w.member && w.member.status === "ok";
const isAdmin = (w) => isMember(w) && w.member.admin === 1 && w.session.admin_ok === 1;

// ---------- Web Push (VAPID, no payload) ----------
async function vapid(db) {
  const row = await db.prepare("SELECT v FROM kv WHERE k = 'vapid'").first();
  if (row) return JSON.parse(row.v);
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pub = b64u(await crypto.subtle.exportKey("raw", kp.publicKey));
  const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
  await db.prepare("INSERT OR IGNORE INTO kv (k, v) VALUES ('vapid', ?)").bind(JSON.stringify({ pub, jwk })).run();
  return JSON.parse((await db.prepare("SELECT v FROM kv WHERE k = 'vapid'").first()).v);
}
async function vapidJwt(keys, endpoint) {
  const head = b64uStr(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = b64uStr(JSON.stringify({
    aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SITE,
  }));
  const key = await crypto.subtle.importKey("jwk", keys.jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(head + "." + claims));
  return head + "." + claims + "." + b64u(sig);
}
// ---------- iPhone app notifications (Apple APNs, token auth) ----------
async function apnsJwt(db, fresh) {
  if (!ENV.APNS_KEY || !ENV.APNS_KEY_ID) return null;
  if (!fresh) {
    const row = await db.prepare("SELECT v FROM kv WHERE k = 'apns_jwt'").first();
    if (row) { const c = JSON.parse(row.v); if (c.kid === ENV.APNS_KEY_ID && Date.now() / 1000 - c.iat < 40 * 60) return c.jwt; }
  }
  const pem = String(ENV.APNS_KEY).replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const iat = Math.floor(Date.now() / 1000);
  const head = b64uStr(JSON.stringify({ alg: "ES256", kid: ENV.APNS_KEY_ID }));
  const claims = b64uStr(JSON.stringify({ iss: APNS_TEAM, iat }));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(head + "." + claims));
  const jwt = head + "." + claims + "." + b64u(sig);
  await db.prepare("INSERT INTO kv (k, v) VALUES ('apns_jwt', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
    .bind(JSON.stringify({ jwt, iat, kid: ENV.APNS_KEY_ID })).run();
  return jwt;
}
async function apnsSend(db, tok, msg) {   // -> { status, reason }
  const jwt = await apnsJwt(db);
  if (!jwt) return { status: 0, reason: "no key" };
  const host = tok.env === "sandbox" ? "api.sandbox.push.apple.com" : "api.push.apple.com";
  const r = await fetch(`https://${host}/3/device/${tok.token}`, {
    method: "POST",
    headers: { authorization: "bearer " + jwt, "apns-topic": APNS_TOPIC, "apns-push-type": "alert", "apns-priority": "10",
      "apns-expiration": String(Math.floor(Date.now() / 1000) + 86400), "content-type": "application/json" },
    body: JSON.stringify({ aps: { alert: { title: msg.title || "UKFA", body: msg.text || "" }, sound: "default" }, url: msg.url || "/club" }),
  });
  const reason = r.ok ? "" : ((await r.json().catch(() => ({}))).reason || "");
  if (r.status === 403 && /ProviderToken/.test(reason)) await db.prepare("DELETE FROM kv WHERE k = 'apns_jwt'").run();
  return { status: r.status, reason };
}
async function pushTo(db, memberIds, msg = {}) {   // wake every phone of these members; returns counts
  if (!memberIds.length) return { sent: 0, gone: 0, failed: 0 };
  const keys = await vapid(db);
  const qs = memberIds.map(() => "?").join(",");
  const subs = (await db.prepare(`SELECT * FROM subs WHERE member_id IN (${qs})`).bind(...memberIds).all()).results;
  let sent = 0, gone = 0, failed = 0;
  for (const s of subs) {
    try {
      const jwt = await vapidJwt(keys, s.endpoint);
      const r = await fetch(s.endpoint, {
        method: "POST", body: new Uint8Array(0),
        headers: { TTL: "86400", Urgency: "high", Authorization: `vapid t=${jwt}, k=${keys.pub}` },
      });
      if (r.status === 404 || r.status === 410) {
        gone++; await db.prepare("DELETE FROM subs WHERE endpoint = ?").bind(s.endpoint).run();
      } else if (r.ok) sent++;
      else failed++;
    } catch (e) { failed++; }
  }
  const toks = (await db.prepare(`SELECT * FROM apns WHERE member_id IN (${qs})`).bind(...memberIds).all()).results;
  for (const t of toks) {
    try {
      const r = await apnsSend(db, t, msg);
      if (r.status === 200) sent++;
      else if (r.status === 410 || ["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic"].includes(r.reason)) {
        gone++; await db.prepare("DELETE FROM apns WHERE token = ?").bind(t.token).run();
      } else failed++;
    } catch (e) { failed++; }
  }
  return { sent, gone, failed, devices: subs.length + toks.length };
}
async function notify(db, memberIds, kind, gameId, title, text, url) {
  if (!memberIds.length) return { members: 0 };
  const t = nowIso();
  await db.batch(memberIds.map((id) =>
    db.prepare("INSERT INTO inbox (member_id, kind, game_id, title, body, url, created) VALUES (?,?,?,?,?,?,?)")
      .bind(id, kind, gameId, title, text, url, t)));
  return { members: memberIds.length, ...(await pushTo(db, memberIds, { title, text, url })) };
}
const okMembers = async (db) =>
  (await db.prepare("SELECT id FROM members WHERE status = 'ok'").all()).results.map((r) => r.id);

// ---------- games ----------
// Last whole UK hour a game can run to: 15 min before sunset, never past 8pm (Tayyab 5 Dec 2026:
// "practically we can do game 8am till 3:45" in winter). NOAA formula at 51N 0.5E, same as daylight.py.
function gameEndHour(date) {
  const d = new Date(date + "T12:00:00Z"), y0 = Date.UTC(d.getUTCFullYear(), 0, 1);
  const n = Math.floor((d - y0) / 864e5) + 1, g = 2 * Math.PI / 365 * (n - 1);
  const eq = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g) - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
  const dec = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
  const la = 51 * Math.PI / 180, cosh = Math.cos(90.833 * Math.PI / 180) / (Math.cos(la) * Math.cos(dec)) - Math.tan(la) * Math.tan(dec);
  const ha = Math.acos(Math.max(-1, Math.min(1, cosh))) * 180 / Math.PI;
  const setUtc = (720 - 4 * (0.5 - ha) - eq) / 60;
  const off = uk(d).hour - d.getUTCHours();          // 0 in winter, 1 in summer
  return Math.min(20, Math.floor(setUtc + off - 0.25));
}

function slotsFor(g) {   // 2-hour survey slots inside the game window (UK time), 8am to 15 min before sunset
  let a = 8, b = g.date ? Math.min(20, gameEndHour(g.date) + 1) : 20;
  if (g.start) a = Math.max(8, uk(new Date(g.start)).hour);
  if (g.end) b = Math.min(20, uk(new Date(g.end)).hour + 1);
  a -= a % 2;
  const out = [];
  for (let h = a; h < b; h += 2) out.push(h);
  return out.length ? out : [10, 12, 14];
}
function hoursFor(g) {   // hourly rows for the wind form: 8am (or the start) to the hour the game ends, UK time
  let a = 8, b = g.date ? gameEndHour(g.date) : 16;
  if (g.start) a = Math.max(8, uk(new Date(g.start)).hour);
  if (g.end) { const e = new Date(g.end); b = Math.min(20, uk(e).hour - (e.getUTCMinutes() === 0 ? 1 : 0)); }
  const out = [];
  for (let h = a; h <= b; h++) out.push(h);
  return out.length ? out : [10, 11, 12, 13, 14];
}

async function clubData(env, origin) {
  try {
    const r = await env.ASSETS.fetch(new Request(origin + "/club-data.json"));
    return await r.json();
  } catch (e) { return null; }
}

async function syncGames(db, data) {
  if (!data) return { synced: 0, error: "no club-data.json" };
  let n = 0;
  for (const it of data.notams || []) {
    if (!CLUB_ARS.some((ar) => (it.text || "").includes(ar))) continue;
    if (!it.beach || !it.from) continue;
    const date = uk(new Date(it.from)).date;
    await db.prepare(`INSERT INTO games (beach, date, start, end, ref, source, created) VALUES (?,?,?,?,?, 'notam', ?)
        ON CONFLICT(beach, date) DO UPDATE SET start = excluded.start, end = excluded.end, ref = excluded.ref`)
      .bind(it.beach, date, it.from, it.to || null, it.ref || null, nowIso()).run();
    n++;
  }
  return { synced: n };
}

// ---------- other groups' NOTAMs (admin log) ----------
const phonesOf = (text) => [...new Set((String(text).match(/0\d{4}\s?\d{6}/g) || []).map((p) => p.replace(/\s/g, "")))];
async function logKite(db, kd) {
  if (!kd || !kd.ok || !Array.isArray(kd.items) || !kd.at) return { logged: 0, skipped: "no kite list this build" };
  const stmts = [];
  for (const n of kd.items) {
    if (!n || !n.ref) continue;
    const text = String(n.text || "");
    stmts.push(db.prepare(`INSERT INTO notam_log (ref, place, lat, lon, text, phones, ar, from_t, to_t, first_seen, last_seen, source, live)
        VALUES (?,?,?,?,?,?,?,?,?,?,?, 'notaminfo', 1)
        ON CONFLICT(ref) DO UPDATE SET text = excluded.text, phones = excluded.phones, ar = excluded.ar,
          from_t = excluded.from_t, to_t = excluded.to_t, last_seen = excluded.last_seen, gone_at = NULL, live = 1`)
      .bind(n.ref, ((text.match(/\(([^)]*)\)/) || [])[1] || "").slice(0, 80), +n.lat || null, +n.lon || null, text.slice(0, 600),
        phonesOf(text).join(","), (text.match(/AR-\d{4}-\d+(?:\/\d+)?/) || [""])[0], n.from || null, n.to || null, kd.at, kd.at));
  }
  // still due to run but no longer on the map = withdrawn or replaced
  stmts.push(db.prepare(`UPDATE notam_log SET gone_at = ? WHERE live = 1 AND gone_at IS NULL AND last_seen < ?
      AND (to_t IS NULL OR to_t > ?)`).bind(kd.at, kd.at, kd.at));
  await db.batch(stmts);
  return { logged: stmts.length - 1 };
}

async function notamView(db) {
  const rows = (await db.prepare("SELECT * FROM notam_log ORDER BY from_t DESC LIMIT 2000").all()).results;
  let watch = [];
  try { watch = JSON.parse((await db.prepare("SELECT v FROM kv WHERE k = 'notam_watch'").first())?.v || "[]"); } catch (e) {}
  // A watched group (named by an admin) gets every notice carrying one of its numbers, so a joint
  // notice shows under each society on it. The rest: one group per set of linked phone numbers.
  const start = {};   // first read of each source: what was already up then has no real "first seen"
  rows.forEach((r) => { if (r.first_seen && (!start[r.source] || r.first_seen < start[r.source])) start[r.source] = r.first_seen; });
  const parent = {};
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const groups = {};
  const item = (r) => {
    const lead = r.from_t && r.first_seen && r.first_seen !== start[r.source]
      ? Math.round((new Date(r.from_t) - new Date(r.first_seen)) / 3600000) : null;
    return { ref: r.ref, place: r.place, from: r.from_t, to: r.to_t, ar: r.ar, phones: r.phones,
      first_seen: r.first_seen, gone_at: r.gone_at, source: r.source, lead_h: lead };
  };
  const add = (k, w, r, ph) => {
    const g = groups[k] || (groups[k] = { w, phones: new Set(w ? w.phones : []), items: [] });
    if (!w) ph.forEach((p) => g.phones.add(p));
    g.items.push(item(r));
  };
  const rest = [];
  for (const r of rows) {
    const ph = r.phones ? r.phones.split(",") : [];
    const ws = watch.filter((x) => (x.phones || []).some((p) => ph.includes(p)));
    if (ws.length) ws.forEach((w) => add("w:" + w.label, w, r, ph));
    else {
      const key = ph.length ? ph : ["?" + r.ref];
      key.forEach((p) => { if (!(p in parent)) parent[p] = p; });
      key.slice(1).forEach((p) => { parent[find(p)] = find(key[0]); });
      rest.push([r, key, ph]);
    }
  }
  for (const [r, key, ph] of rest) add("u:" + find(key[0]), null, r, ph);
  const out = Object.values(groups).map((g) => {
    const phones = [...g.phones], w = g.w;
    const places = {};
    g.items.forEach((i) => { const p = (i.place || "?").replace(/ KITE FLYING SITE.*| KITE SITE.*|,.*$/i, ""); places[p] = (places[p] || 0) + 1; });
    const days = new Set(g.items.filter((i) => i.from).map((i) => uk(new Date(i.from)).date));
    const leads = g.items.map((i) => i.lead_h).filter((x) => x !== null).sort((a, b) => a - b);
    return { label: w ? w.label : "", watched: !!w, phones, n: g.items.length, days: days.size,
      gone: g.items.filter((i) => i.gone_at).length,
      places: Object.entries(places).sort((a, b) => b[1] - a[1]),
      lead_h_median: leads.length ? leads[Math.floor(leads.length / 2)] : null,
      first: g.items.reduce((m, i) => (i.from && (!m || i.from < m) ? i.from : m), null),
      last: g.items.reduce((m, i) => (i.from && (!m || i.from > m) ? i.from : m), null), items: g.items };
  }).sort((a, b) => (b.watched - a.watched) || (b.last || "").localeCompare(a.last || ""));
  // by site: notices within ~2 km of each other are one site; who files there and how often
  const sites = [];
  for (const r of rows) {
    const lat = +r.lat, lon = +r.lon;
    const nm = (r.place || "?").replace(/ KITE FLYING SITE.*| KITE SITE.*|,.*$/i, "");
    let st = lat && lon ? sites.find((x) => x.lat && Math.abs(x.lat - lat) < 0.02 && Math.abs(x.lon - lon) < 0.03)
      : sites.find((x) => nm.toUpperCase() in x.up);
    if (!st) sites.push(st = { lat, lon, names: {}, up: {}, items: [] });
    st.up[nm.toUpperCase()] = 1;
    st.names[nm] = (st.names[nm] || 0) + 1;
    st.items.push(item(r));
  }
  const who = (ph) => {
    const ws = watch.filter((x) => (x.phones || []).some((p) => (ph || "").split(",").includes(p)));
    return ws.length ? ws.map((w) => w.label).join(" + ") : (ph || "?").split(",")[0];
  };
  const bySite = sites.map((st) => {
    const by = {};
    st.items.forEach((i) => { const k = who(i.phones); by[k] = (by[k] || 0) + 1; });
    const days = new Set(st.items.filter((i) => i.from).map((i) => uk(new Date(i.from)).date));
    return { name: Object.entries(st.names).sort((a, b) => b[1] - a[1])[0][0], lat: st.lat, lon: st.lon,
      n: st.items.length, days: days.size, who: Object.entries(by).sort((a, b) => b[1] - a[1]),
      last: st.items.reduce((m, i) => (i.from && (!m || i.from > m) ? i.from : m), null),
      items: st.items.map((i) => ({ ...i, who: who(i.phones) })) };
  }).sort((a, b) => b.days - a.days || (b.last || "").localeCompare(a.last || ""));
  return { sites: bySite, groups: out, since: rows.reduce((m, r) => (r.first_seen && (!m || r.first_seen < m) ? r.first_seen : m), null), total: rows.length };
}

async function tick(db, env, origin) {
  const data = await clubData(env, origin);
  const out = { sync: await syncGames(db, data), notices: [], surveys: [] };
  try { out.kite = await logKite(db, data && data.kite); } catch (e) { out.kite = { error: String(e.message || e) }; }
  const t = uk();
  const quiet = t.hour < 8 || t.hour >= 21;       // nobody gets a buzz at night
  if (quiet) { out.quiet = true; return out; }
  const members = await okMembers(db);
  // 1) a new game: tell everyone, ask if they are going
  const isOver = (g) => g.date < t.date || (g.date === t.date &&
    (g.end ? Date.now() >= new Date(g.end).getTime() - 30 * 60000 : t.hour >= 17));
  const fresh = (await db.prepare("SELECT * FROM games WHERE notice_sent = 0 AND date >= ?").bind(t.date).all()).results;
  for (const g of fresh) {
    await db.prepare("UPDATE games SET notice_sent = 1 WHERE id = ?").bind(g.id).run();
    if (isOver(g)) continue;                      // too late to go: it gets the survey instead
    out.notices.push({ game: g.id, ...(await notify(db, members, "game", g.id,
      `Game day: ${g.beach}, ${niceDate(g.date)}`, "Permission is published. Tap to say if you're going.", `/club#g${g.id}`)) });
  }
  // 2) the game is over: ask how the wind really was
  const done = (await db.prepare("SELECT * FROM games WHERE survey_sent = 0 AND date <= ? AND date >= ?")
    .bind(t.date, addDays(t.date, -2)).all()).results;
  for (const g of done) {
    if (!isOver(g)) continue;
    await db.prepare("UPDATE games SET survey_sent = 1 WHERE id = ?").bind(g.id).run();
    const going = (await db.prepare("SELECT member_id FROM going WHERE game_id = ? AND going = 1").bind(g.id).all())
      .results.map((r) => r.member_id).filter((id) => members.includes(id));
    // everyone is asked: the form starts with "were you there?", so people who never tapped "I'm going" are counted too
    out.surveys.push({ game: g.id, going: going.length, ...(await notify(db, members, "survey", g.id,
      `Were you at ${g.beach}, ${niceDate(g.date)}?`, "Tap to say, and if you were, how the wind was hour by hour.", `/club#s${g.id}`)) });
  }
  return out;
}

// ---------- the member's view ----------
async function meView(db, w) {
  const keys = await vapid(db);
  const base = { vapid: keys.pub };
  if (!w.member) return { ...base, member: null };
  const m = { name: w.member.name, area: w.member.area, status: w.member.status,
    admin: w.member.admin === 1, admin_here: w.member.admin === 1 && w.session.admin_ok === 1 };
  const devices = (await db.prepare("SELECT (SELECT COUNT(*) FROM subs WHERE member_id = ?) + (SELECT COUNT(*) FROM apns WHERE member_id = ?) AS n")
    .bind(w.member.id, w.member.id).first()).n;
  if (m.status !== "ok") return { ...base, member: m, devices };
  const t = uk();
  const games = (await db.prepare(`SELECT g.*,
        (SELECT COUNT(*) FROM going x WHERE x.game_id = g.id AND x.going = 1) AS n_going,
        (SELECT COUNT(*) FROM (SELECT member_id FROM reports r WHERE r.game_id = g.id UNION SELECT member_id FROM wind_spot s WHERE s.game_id = g.id)) AS n_reports
      FROM games g WHERE g.date >= ? ORDER BY g.date, g.beach`).bind(addDays(t.date, -14)).all()).results;
  const mine = Object.fromEntries((await db.prepare("SELECT * FROM going WHERE member_id = ?").bind(w.member.id).all())
    .results.map((r) => [r.game_id, r]));
  const rep = {};
  for (const r of (await db.prepare("SELECT game_id, slot, verdict FROM reports WHERE member_id = ?").bind(w.member.id).all()).results)
    (rep[r.game_id] = rep[r.game_id] || {})[r.slot] = r.verdict;
  const obs = {}, spot = {};
  for (const r of (await db.prepare("SELECT game_id, hour, wind, gust FROM wind_obs WHERE member_id = ?").bind(w.member.id).all()).results)
    (obs[r.game_id] = obs[r.game_id] || {})[r.hour] = { w: r.wind, g: r.gust };
  const att = Object.fromEntries((await db.prepare("SELECT game_id, there FROM attended WHERE member_id = ?").bind(w.member.id).all())
    .results.map((r) => [r.game_id, r.there]));
  for (const r of (await db.prepare("SELECT * FROM wind_spot WHERE member_id = ?").bind(w.member.id).all()).results)
    spot[r.game_id] = { blow: r.blow, shape: r.shape ? r.shape.split(",") : [], how: r.how, why: r.why, air: r.air, wet: r.wet, sky: r.sky };
  return {
    ...base, member: m, devices, today: t.date, stats: await stats(db, w.member.id),
    games: games.map((g) => ({
      id: g.id, beach: g.beach, date: g.date, nice: niceDate(g.date), start: g.start, end: g.end, ref: g.ref,
      source: g.source, past: g.date < t.date || (g.date === t.date && g.end && Date.now() > new Date(g.end).getTime()),
      today: g.date === t.date, n_going: g.n_going, n_reports: g.n_reports, slots: slotsFor(g),
      going: mine[g.id] ? mine[g.id].going : null, flew: mine[g.id] ? mine[g.id].flew : null,
      rain: mine[g.id] ? mine[g.id].rain : null, report: rep[g.id] || null,
      hours: hoursFor(g), obs: obs[g.id] || null, spot: spot[g.id] || null, note: mine[g.id] ? mine[g.id].note || "" : "",
      there: g.id in att ? att[g.id] : null,
    })),
  };
}

// attendance and answers over time, for every member to see
async function stats(db, memberId) {
  const club = await db.prepare(`SELECT
      (SELECT COUNT(*) FROM games WHERE date <= ?) AS games,
      (SELECT COUNT(*) FROM going WHERE flew = 1) AS flights,
      (SELECT COUNT(*) FROM members WHERE status = 'ok') AS members,
      (SELECT COUNT(*) FROM reports) + (SELECT COUNT(*) FROM wind_obs) AS answers`).bind(uk().date).first();
  const beaches = (await db.prepare(`SELECT g.beach, COUNT(DISTINCT g.id) AS games,
      SUM(CASE WHEN x.flew = 1 THEN 1 ELSE 0 END) AS flights FROM games g LEFT JOIN going x ON x.game_id = g.id
      WHERE g.date <= ? GROUP BY g.beach ORDER BY flights DESC, games DESC`).bind(uk().date).all()).results;
  const people = (await db.prepare(`SELECT m.name, COUNT(*) AS flights FROM going x JOIN members m ON m.id = x.member_id
      WHERE x.flew = 1 AND m.status = 'ok' GROUP BY m.id ORDER BY flights DESC, m.name LIMIT 15`).all()).results;
  const mine = await db.prepare(`SELECT
      (SELECT COUNT(*) FROM going WHERE member_id = ? AND flew = 1) AS flights,
      (SELECT COUNT(*) FROM (SELECT game_id FROM reports WHERE member_id = ? UNION SELECT game_id FROM wind_spot WHERE member_id = ?)) AS surveys`)
      .bind(memberId, memberId, memberId).first();
  return { club, beaches, people, mine };
}

async function adminView(db) {
  const members = (await db.prepare(`SELECT m.*, (SELECT COUNT(*) FROM subs s WHERE s.member_id = m.id) AS devices,
      (SELECT COUNT(*) FROM (SELECT game_id FROM reports r WHERE r.member_id = m.id UNION SELECT game_id FROM wind_spot s WHERE s.member_id = m.id)) AS reports,
      (SELECT COUNT(*) FROM going x WHERE x.member_id = m.id AND x.flew = 1) AS flew,
      (SELECT COUNT(*) FROM going x WHERE x.member_id = m.id AND x.going = 1) AS said_going
      FROM members m ORDER BY m.status = 'pending' DESC, m.name`).all()).results;
  const waiting = (await db.prepare(`SELECT s.token, s.created, s.ua, m.name FROM sessions s JOIN members m ON m.id = s.member_id
      WHERE m.admin = 1 AND s.admin_ok = 0 ORDER BY s.created DESC`).all()).results
    .map((s) => ({ id: s.token.slice(0, 10), created: s.created, ua: (s.ua || "").slice(0, 80), name: s.name }));
  const games = (await db.prepare(`SELECT g.*,
      (SELECT COUNT(*) FROM going x WHERE x.game_id = g.id AND x.going = 1) AS n_going,
      (SELECT COUNT(*) FROM going x WHERE x.game_id = g.id AND x.flew = 1) AS n_flew,
      (SELECT COUNT(*) FROM (SELECT member_id FROM reports r WHERE r.game_id = g.id UNION SELECT member_id FROM wind_spot s WHERE s.game_id = g.id)) AS n_reports
      FROM games g ORDER BY g.date DESC LIMIT 60`).all()).results;
  for (const g of games) {
    g.who_going = (await db.prepare(`SELECT m.name FROM going x JOIN members m ON m.id = x.member_id
        WHERE x.game_id = ? AND x.going = 1 ORDER BY m.name`).bind(g.id).all()).results.map((r) => r.name);
    g.who_flew = (await db.prepare(`SELECT m.name FROM going x JOIN members m ON m.id = x.member_id
        WHERE x.game_id = ? AND x.flew = 1 ORDER BY m.name`).bind(g.id).all()).results.map((r) => r.name);
    const wa = {};
    for (const r of (await db.prepare(`SELECT s.member_id, COALESCE(m.name, 'Former member') AS name, s.blow, s.shape, s.how, s.why, s.air, s.wet, s.sky,
        x.note FROM wind_spot s LEFT JOIN members m ON m.id = s.member_id LEFT JOIN going x ON x.game_id = s.game_id AND x.member_id = s.member_id
        WHERE s.game_id = ? ORDER BY name`).bind(g.id).all()).results)
      wa[r.member_id] = { name: r.name, blow: r.blow, shape: r.shape, how: r.how, why: r.why, air: r.air, wet: r.wet, sky: r.sky, note: r.note || "", hours: {} };
    for (const r of (await db.prepare("SELECT member_id, hour, wind, gust FROM wind_obs WHERE game_id = ? ORDER BY hour").bind(g.id).all()).results)
      if (wa[r.member_id]) wa[r.member_id].hours[r.hour] = [r.wind, r.gust];
    g.wind = Object.values(wa);
    const at = (await db.prepare(`SELECT a.there, m.name FROM attended a JOIN members m ON m.id = a.member_id
        WHERE a.game_id = ? ORDER BY m.name`).bind(g.id).all()).results;
    g.who_there = at.filter((r) => r.there === 1).map((r) => r.name);
    g.who_not_there = at.filter((r) => r.there === 0).map((r) => r.name);
  }
  const register = (await registerRows(db)).map((r) => ({ id: r.member_id, full_name: r.full_name, app_name: r.app_name,
    phone: r.phone, area: r.area, postcode: r.postcode, member_no: r.member_no, state: msState(r), pay_ref: r.pay_ref,
    applied_at: r.applied_at, fee_paid_at: r.fee_paid_at, admitted_at: r.admitted_at, left_at: r.left_at, photo_ok: r.photo_ok,
    current: r.docs_version === DOCS_VERSION }));
  return { members, waiting, games, register, fee: await feeInfo(db) };
}

// ---------- UKFA membership ----------
const payRef = (id) => "UKFA" + String(id).padStart(4, "0");
async function feeInfo(db) {
  try { return JSON.parse((await db.prepare("SELECT v FROM kv WHERE k = 'ukfa_fee'").first())?.v || "{}"); } catch (e) { return {}; }
}
function msState(r) {
  if (!r) return "none";
  if (r.left_at) return "left";
  if (r.admitted_at) return "member";
  return r.fee_paid_at ? "paid" : "applied";
}
async function membershipView(db, w) {
  const r = await db.prepare("SELECT * FROM membership WHERE member_id = ?").bind(w.member.id).first();
  return { org: ORG, docs_version: DOCS_VERSION, fee: await feeInfo(db), pay_ref: payRef(w.member.id),
    state: msState(r), needs_reagree: !!(r && !r.left_at && r.docs_version !== DOCS_VERSION), record: r ? {
      full_name: r.full_name, email: r.email, address: r.address, postcode: r.postcode, em_name: r.em_name, em_rel: r.em_rel,
      em_phone: r.em_phone, years: r.years, safety_note: r.safety_note, photo_ok: r.photo_ok, agreed_at: r.agreed_at,
      docs_version: r.docs_version, member_no: r.member_no, admitted_at: r.admitted_at, fee_paid_at: r.fee_paid_at, left_at: r.left_at,
    } : null };
}
async function saveMembership(db, w, b) {
  const f = {
    full_name: clean(b.full_name, 80), email: clean(b.email, 120), address: clean(b.address, 200), postcode: clean(b.postcode, 10).toUpperCase(),
    em_name: clean(b.em_name, 60), em_rel: clean(b.em_rel, 30), em_phone: digits(b.em_phone), years: clean(b.years, 20),
    safety_note: clean(b.safety_note, 300), photo_ok: b.photo_ok ? 1 : 0,
  };
  if (f.full_name.split(/\s+/).length < 2) return "Please type your full name (first and last).";
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.email)) return "Please type your email.";
  if (f.address.length < 5) return "Please type your home address.";
  if (!/^[A-Z]{1,2}[0-9][A-Z0-9]? ?[0-9][A-Z]{2}$/.test(f.postcode)) return "Please type your postcode.";
  if (f.em_name.length < 2 || f.em_phone.length < 10) return "Please give an emergency contact name and phone number.";
  if (f.em_phone === w.member.phone) return "Your emergency contact needs a different number from yours.";
  const ticks = b.agree || {};
  if (AGREE.some((k) => !ticks[k])) return "Please tick every box in the agreement.";
  const old = await db.prepare("SELECT * FROM membership WHERE member_id = ?").bind(w.member.id).first();
  const now = nowIso();
  if (!old || old.left_at) {
    await db.prepare(`INSERT OR REPLACE INTO membership (member_id, full_name, email, address, postcode, em_name, em_rel, em_phone,
        years, safety_note, photo_ok, agreed, docs_version, agreed_at, applied_at, pay_ref, updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(w.member.id, f.full_name, f.email, f.address, f.postcode, f.em_name, f.em_rel, f.em_phone, f.years, f.safety_note,
        f.photo_ok, AGREE.join(","), DOCS_VERSION, now, now, payRef(w.member.id), now).run();
    const admins = (await db.prepare("SELECT id FROM members WHERE admin = 1 AND status = 'ok'").all()).results.map((r) => r.id);
    await notify(db, admins, "admin", null, "New UKFA application", `${f.full_name} has applied to join UKFA.`, "/club#register");
  } else {
    const reagree = old.docs_version !== DOCS_VERSION;
    await db.prepare(`UPDATE membership SET full_name = ?, email = ?, address = ?, postcode = ?, em_name = ?, em_rel = ?, em_phone = ?,
        years = ?, safety_note = ?, photo_ok = ?, agreed = ?, docs_version = ?, agreed_at = ?, updated = ? WHERE member_id = ?`)
      .bind(f.full_name, f.email, f.address, f.postcode, f.em_name, f.em_rel, f.em_phone, f.years, f.safety_note, f.photo_ok,
        AGREE.join(","), DOCS_VERSION, reagree ? now : old.agreed_at, now, w.member.id).run();
  }
  return null;
}
async function registerRows(db) {
  return (await db.prepare(`SELECT x.*, m.name AS app_name, m.phone, m.area, m.status AS app_status FROM membership x
      JOIN members m ON m.id = x.member_id ORDER BY x.left_at IS NOT NULL, x.admitted_at IS NULL DESC, x.member_no, x.applied_at`).all()).results;
}
const ukStamp = (iso) => iso ? new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "2-digit",
  year: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(iso)).replace(",", "") : "";
function registerCsv(rows) {
  const cell = (v) => { let s = v === null || v === undefined ? "" : String(v); if (/^[=+\-@]/.test(s)) s = "'" + s;
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const head = ["Member no", "Full name", "Address", "Postcode", "Email", "Phone", "Emergency contact", "Relationship",
    "Emergency phone", "Years flying", "Safety note", "Photos OK", "Applied", "Agreed to", "Agreed at", "Fee ref",
    "Fee paid", "Admitted", "Admitted by", "Left"];
  const lines = rows.map((r) => [r.member_no, r.full_name, r.address, r.postcode, r.email, r.phone, r.em_name, r.em_rel, r.em_phone,
    r.years, r.safety_note, r.photo_ok ? "Yes" : "No", ukStamp(r.applied_at), r.docs_version, ukStamp(r.agreed_at), r.pay_ref,
    ukStamp(r.fee_paid_at), ukStamp(r.admitted_at), r.admitted_by, ukStamp(r.left_at)].map(cell).join(","));
  return "\ufeff" + [head.join(","), ...lines].join("\r\n") + "\r\n";
}

// ---------- router ----------
export async function onRequest(ctx) {
  const { request: req, env, params } = ctx;
  if (!env.DB) return bad("database not connected", 503);
  const db = env.DB;
  ENV = env;
  const route = (Array.isArray(params.route) ? params.route : [params.route || ""]).join("/");
  const method = req.method;
  const origin = new URL(req.url).origin;
  try {
    await ensureSchema(db);
    const w = await who(req, db);

    if (route === "me" && method === "GET") return json(await meView(db, w));

    // private pages: the content lives only in the database (kv "page:<token>", base64 of the HTML), never in this
    // public code. Only someone with the long secret link can open one; search engines are told not to list it.
    if (route.startsWith("p/") && method === "GET") {
      const tok = route.slice(2);
      const row = /^[a-f0-9]{24,64}$/.test(tok) ? await db.prepare("SELECT v FROM kv WHERE k = ?").bind("page:" + tok).first() : null;
      if (!row) return new Response("Not found", { status: 404, headers: { "x-robots-tag": "noindex" } });
      const bin = Uint8Array.from(atob(row.v), (c) => c.charCodeAt(0));
      return new Response(new TextDecoder().decode(bin), { headers: { "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store", "x-robots-tag": "noindex, nofollow", "referrer-policy": "no-referrer" } });
    }

    if (route === "join" && method === "POST") {
      const b = await body(req);
      const name = clean(b.name, 40), area = clean(b.area, 40), phone = digits(b.phone);
      if (name.length < 2) return bad("Please type your name.");
      if (phone.length < 10 || phone.length > 13) return bad("Please type your mobile number.");
      let m = await db.prepare("SELECT * FROM members WHERE phone = ?").bind(phone).first();
      let firstEver = false;
      if (!m) {
        const n = (await db.prepare("SELECT COUNT(*) AS n FROM members").first()).n;
        firstEver = n === 0;    // the very first person to join runs the club app
        await db.prepare("INSERT INTO members (name, phone, area, status, admin, created) VALUES (?,?,?,?,?,?)")
          .bind(name, phone, area, firstEver ? "ok" : "pending", firstEver ? 1 : 0, nowIso()).run();
        m = await db.prepare("SELECT * FROM members WHERE phone = ?").bind(phone).first();
      }
      const token = randToken();
      await db.prepare("INSERT INTO sessions (token, member_id, admin_ok, created, ua) VALUES (?,?,?,?,?)")
        .bind(token, m.id, firstEver ? 1 : 0, nowIso(), clean(req.headers.get("user-agent"), 200)).run();
      if (m.status === "pending" && !firstEver) {   // tell the admins someone is waiting
        const admins = (await db.prepare("SELECT id FROM members WHERE admin = 1 AND status = 'ok'").all()).results.map((r) => r.id);
        await notify(db, admins, "admin", null, "New member waiting", `${name} (${area || "no area"}) wants to join.`, "/club#admin");
      }
      return json(await meView(db, { session: { admin_ok: firstEver ? 1 : 0 }, member: m }), 200, { "set-cookie": setCookie(token) });
    }

    if (route === "logout" && method === "POST") {
      if (w.session) await db.prepare("DELETE FROM sessions WHERE token = ?").bind(w.session.token).run();
      return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` });
    }

    if (route === "pending" && method === "GET") {   // the phone asks what a push was about
      if (!w.member) return json({ title: "UKFA", body: "Open the app", url: "/club" });
      const it = await db.prepare("SELECT * FROM inbox WHERE member_id = ? ORDER BY id DESC LIMIT 1").bind(w.member.id).first();
      if (!it || Date.now() - new Date(it.created).getTime() > 24 * 3600 * 1000)
        return json({ title: "UKFA", body: "Open the app", url: "/club" });
      return json({ title: it.title, body: it.body, url: it.url || "/club" });
    }

    if (route === "tick" && (method === "GET" || method === "POST")) return json(await tick(db, env, origin));

    if (route === "feedback.json" && method === "GET") {   // no names: what the brain learns from
      const slots = (await db.prepare(`SELECT g.beach, g.date, r.slot, r.verdict, COUNT(*) AS n FROM reports r
          JOIN games g ON g.id = r.game_id GROUP BY g.beach, g.date, r.slot, r.verdict ORDER BY g.date`).all()).results;
      const games = (await db.prepare(`SELECT g.beach, g.date, g.start, g.end,
          (SELECT COUNT(*) FROM going x WHERE x.game_id = g.id AND x.flew = 1) AS flew,
          (SELECT COUNT(*) FROM going x WHERE x.game_id = g.id AND x.flew = 0) AS stayed,
          (SELECT COUNT(*) FROM attended a WHERE a.game_id = g.id AND a.there = 1) AS attended,
          (SELECT COUNT(*) FROM going x WHERE x.game_id = g.id AND x.rain = 'dry') AS rain_dry,
          (SELECT COUNT(*) FROM going x WHERE x.game_id = g.id AND x.rain = 'light') AS rain_light,
          (SELECT COUNT(*) FROM going x WHERE x.game_id = g.id AND x.rain = 'stopped') AS rain_stopped
          FROM games g ORDER BY g.date`).all()).results;
      const hourly = (await db.prepare(`SELECT g.beach, g.date, o.hour, o.wind, o.gust FROM wind_obs o
          JOIN games g ON g.id = o.game_id ORDER BY g.date, g.beach, o.hour`).all()).results;
      const spots = (await db.prepare(`SELECT g.beach, g.date, s.blow, s.shape, s.how, s.why, s.air, s.wet, s.sky FROM wind_spot s
          JOIN games g ON g.id = s.game_id ORDER BY g.date, g.beach`).all()).results;
      return json({ made: nowIso(), slots, games, hourly, spots }, 200, { "access-control-allow-origin": "*" });
    }

    // ---- UKFA membership form: anyone signed in to the app (approved or still waiting) ----
    if (route === "membership") {
      if (!w.member || w.member.status === "blocked") return bad("Please join first.", 401);
      if (method === "POST") {
        const err = await saveMembership(db, w, await body(req));
        if (err) return bad(err);
      }
      return json(await membershipView(db, w));
    }

    if (route === "sub" && method === "POST") {
      if (!w.member || w.member.status === "blocked") return bad("Please join first.", 401);
      const b = await body(req);
      if (!b.endpoint || !/^https:\/\//.test(b.endpoint) || !b.keys) return bad("bad subscription");
      await db.prepare(`INSERT INTO subs (endpoint, member_id, p256dh, auth, created) VALUES (?,?,?,?,?)
          ON CONFLICT(endpoint) DO UPDATE SET member_id = excluded.member_id`)
        .bind(b.endpoint, w.member.id, clean(b.keys.p256dh, 200), clean(b.keys.auth, 100), nowIso()).run();
      return json({ ok: true });
    }

    if (route === "test" && method === "POST") {
      if (!w.member || w.member.status === "blocked") return bad("Please join first.", 401);
      return json(await notify(db, [w.member.id], "test", null, "UKFA", "Notifications are working.", "/club"));
    }

    // the iPhone app hands over Apple's notification address for this phone
    if (route === "apns" && method === "POST") {
      if (!w.member || w.member.status === "blocked") return bad("Please join first.", 401);
      const b = await body(req);
      const tok = String(b.token || "").toLowerCase(), env2 = b.env === "sandbox" ? "sandbox" : "production";
      if (!/^[0-9a-f]{64,200}$/.test(tok)) return bad("bad token");
      await db.prepare(`INSERT INTO apns (token, member_id, env, created) VALUES (?,?,?,?)
          ON CONFLICT(token) DO UPDATE SET member_id = excluded.member_id, env = excluded.env`)
        .bind(tok, w.member.id, env2, nowIso()).run();
      return json({ ok: true });
    }

    // is the Apple key set and accepted? Sends to a made-up phone: Apple answers BadDeviceToken when the key is good.
    if (route === "apns-check" && method === "GET") {
      if (!ENV.APNS_KEY || !ENV.APNS_KEY_ID) return json({ configured: false });
      const out = {};
      for (const e of ["production", "sandbox"]) {
        try { out[e] = await apnsSend(db, { token: "0".repeat(64), env: e }, { title: "check" }); }
        catch (err) { out[e] = { status: -1, reason: String(err && err.message || err) }; }
      }
      return json({ configured: true, ...out });
    }

    // Delete my account (App Store and Google Play rule: people can delete their account inside the app).
    // Wipes the account, phones and messages. Weather answers stay without a name (they teach the forecast).
    // Someone the committee admitted stays on the register of members (name, address, dates), as the law requires.
    if (route === "delete-me" && method === "POST") {
      if (!w.member) return bad("Please join first.", 401);
      const id = w.member.id;
      if (w.member.admin === 1 && w.member.status === "ok") {
        const others = (await db.prepare("SELECT COUNT(*) AS n FROM members WHERE admin = 1 AND status = 'ok' AND id != ?").bind(id).first()).n;
        if (!others) return bad("You're the club's only admin. Make another member an admin first, then delete your account.");
      }
      const ms = await db.prepare("SELECT admitted_at FROM membership WHERE member_id = ?").bind(id).first();
      const now = nowIso();
      await db.batch([
        db.prepare("DELETE FROM sessions WHERE member_id = ?").bind(id),
        db.prepare("DELETE FROM subs WHERE member_id = ?").bind(id),
        db.prepare("DELETE FROM apns WHERE member_id = ?").bind(id),
        db.prepare("DELETE FROM inbox WHERE member_id = ?").bind(id),
        db.prepare("UPDATE going SET member_id = ?, note = NULL WHERE member_id = ?").bind(-id, id),
        db.prepare("UPDATE reports SET member_id = ? WHERE member_id = ?").bind(-id, id),
        db.prepare("UPDATE wind_obs SET member_id = ? WHERE member_id = ?").bind(-id, id),
        db.prepare("UPDATE wind_spot SET member_id = ? WHERE member_id = ?").bind(-id, id),
        db.prepare("UPDATE attended SET member_id = ? WHERE member_id = ?").bind(-id, id),
        db.prepare("DELETE FROM members WHERE id = ?").bind(id),
        ms && ms.admitted_at
          ? db.prepare(`UPDATE membership SET left_at = COALESCE(left_at, ?), email = NULL, em_name = NULL, em_rel = NULL,
              em_phone = NULL, safety_note = NULL, photo_ok = 0, updated = ? WHERE member_id = ?`).bind(now, now, id)
          : db.prepare("DELETE FROM membership WHERE member_id = ?").bind(id),
      ]);
      return json({ ok: true }, 200, { "set-cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` });
    }

    // ---- members only from here ----
    if (!isMember(w)) return bad(w.member ? "Waiting for approval." : "Please join first.", 401);

    if (route === "going" && method === "POST") {
      const b = await body(req);
      const g = await db.prepare("SELECT id FROM games WHERE id = ?").bind(b.game | 0).first();
      if (!g) return bad("no such game");
      await db.prepare(`INSERT INTO going (game_id, member_id, going, updated) VALUES (?,?,?,?)
          ON CONFLICT(game_id, member_id) DO UPDATE SET going = excluded.going, updated = excluded.updated`)
        .bind(g.id, w.member.id, b.going ? 1 : 0, nowIso()).run();
      return json(await meView(db, w));
    }

    if (route === "report" && method === "POST") {
      const b = await body(req);
      const g = await db.prepare("SELECT * FROM games WHERE id = ?").bind(b.game | 0).first();
      if (!g) return bad("no such game");
      if (b.there === 0 || b.there === 1) {   // were they at the game at all
        await db.prepare(`INSERT INTO attended (game_id, member_id, there, updated) VALUES (?,?,?,?)
            ON CONFLICT(game_id, member_id) DO UPDATE SET there = excluded.there, updated = excluded.updated`)
          .bind(g.id, w.member.id, b.there, nowIso()).run();
        if (b.there === 0) {
          await db.batch([
            db.prepare(`INSERT INTO going (game_id, member_id, going, flew, updated) VALUES (?,?,0,0,?)
                ON CONFLICT(game_id, member_id) DO UPDATE SET flew = 0, rain = NULL, note = NULL, updated = excluded.updated`)
              .bind(g.id, w.member.id, nowIso()),
            db.prepare("DELETE FROM reports WHERE game_id = ? AND member_id = ?").bind(g.id, w.member.id),
            db.prepare("DELETE FROM wind_obs WHERE game_id = ? AND member_id = ?").bind(g.id, w.member.id),
            db.prepare("DELETE FROM wind_spot WHERE game_id = ? AND member_id = ?").bind(g.id, w.member.id)]);
          return json(await meView(db, w));
        }
      }
      const flew = b.flew ? 1 : 0;
      const stmts = [
        db.prepare(`INSERT INTO going (game_id, member_id, going, flew, rain, note, updated) VALUES (?,?,?,?,?,?,?)
            ON CONFLICT(game_id, member_id) DO UPDATE SET flew = excluded.flew, rain = excluded.rain, note = excluded.note,
            updated = excluded.updated`)
          .bind(g.id, w.member.id, flew, flew, flew && RAINS.includes(b.rain) ? b.rain : null, clean(b.note, 300), nowIso()),
        db.prepare("DELETE FROM reports WHERE game_id = ? AND member_id = ?").bind(g.id, w.member.id),
      ];
      // the hour-by-hour wind form: numbers per hour + their spot (an old-style answer sends no hours and keeps working)
      if (b.hours !== undefined || b.why !== undefined || b.blow !== undefined) {
        stmts.push(db.prepare("DELETE FROM wind_obs WHERE game_id = ? AND member_id = ?").bind(g.id, w.member.id));
        if (flew) {
          const okH = hoursFor(g);
          for (const [k, v] of Object.entries(b.hours || {})) {
            const hr = parseInt(k, 10), wi = Math.round(+(v && v.w)), gu = Math.round(+(v && v.g));
            if (!okH.includes(hr) || !(wi >= 0 && wi <= 80) || !(gu >= 0 && gu <= 90)) continue;
            stmts.push(db.prepare("INSERT INTO wind_obs (game_id, member_id, hour, wind, gust, created) VALUES (?,?,?,?,?,?)")
              .bind(g.id, w.member.id, hr, wi, Math.max(wi, gu), nowIso()));
          }
        }
        const shape = (Array.isArray(b.shape) ? b.shape : []).filter((x) => SHAPES.includes(x)).join(",");
        stmts.push(db.prepare(`INSERT INTO wind_spot (game_id, member_id, blow, shape, how, why, air, wet, sky, created) VALUES (?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(game_id, member_id) DO UPDATE SET blow = excluded.blow, shape = excluded.shape, how = excluded.how,
            why = excluded.why, air = excluded.air, wet = excluded.wet, sky = excluded.sky, created = excluded.created`)
          .bind(g.id, w.member.id, flew && BLOWS.includes(b.blow) ? b.blow : null, flew ? shape || null : null,
            flew && HOWS.includes(b.how) ? b.how : null, !flew && WHYS.includes(b.why) ? b.why : null,
            AIRS.includes(b.air) ? b.air : null, WETS.includes(b.wet) ? b.wet : null, SKIES.includes(b.sky) ? b.sky : null, nowIso()));
      }
      if (flew) {
        const allowed = slotsFor(g);
        for (const [k, v] of Object.entries(b.slots || {})) {
          const slot = parseInt(k, 10);
          if (!allowed.includes(slot) || !VERDICTS.includes(v)) continue;
          stmts.push(db.prepare("INSERT INTO reports (game_id, member_id, slot, verdict, created) VALUES (?,?,?,?,?)")
            .bind(g.id, w.member.id, slot, v, nowIso()));
        }
      }
      await db.batch(stmts);
      return json(await meView(db, w));
    }

    // ---- admin only from here ----
    if (route.startsWith("admin")) {
      if (!isAdmin(w)) return bad("Admins only.", 403);
      if (route === "admin" && method === "GET") return json(await adminView(db));
      if (route === "admin/register.csv" && method === "GET")
        return new Response(registerCsv(await registerRows(db)), { headers: { "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="UKFA_register_${uk().date}.csv"`, "cache-control": "no-store" } });
      const b = method === "POST" ? await body(req) : {};
      if (route === "admin/notams" && method === "GET") return json(await notamView(db));
      if (route === "admin/notams" && method === "POST") {   // name / stop watching a group (keyed by its phones)
        let watch = [];
        try { watch = JSON.parse((await db.prepare("SELECT v FROM kv WHERE k = 'notam_watch'").first())?.v || "[]"); } catch (e) {}
        const phones = (Array.isArray(b.phones) ? b.phones : []).map((p) => digits(p)).filter((p) => p.length >= 10).slice(0, 10);
        if (!phones.length) return bad("no phone numbers");
        watch = watch.filter((x) => !(x.phones || []).some((p) => phones.includes(p)));
        const label = clean(b.label, 60);
        if (label) watch.push({ label, phones });
        await db.prepare("INSERT INTO kv (k, v) VALUES ('notam_watch', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
          .bind(JSON.stringify(watch)).run();
        return json(await notamView(db));
      }
      if (route === "admin/member" && method === "POST") {
        const id = b.id | 0;
        if (id === w.member.id && (b.status !== "ok" || b.admin === 0)) return bad("You can't remove yourself.");
        const m = await db.prepare("SELECT * FROM members WHERE id = ?").bind(id).first();
        if (!m) return bad("no such member");
        const status = ["ok", "pending", "blocked"].includes(b.status) ? b.status : m.status;
        const admin = b.admin === 0 || b.admin === 1 ? b.admin : m.admin;
        await db.prepare("UPDATE members SET status = ?, admin = ? WHERE id = ?").bind(status, admin, id).run();
        if (status !== "ok") await db.prepare("DELETE FROM subs WHERE member_id = ?").bind(id).run();
        if (status === "ok" && m.status !== "ok")
          await notify(db, [id], "welcome", null, "You're in", "Welcome to the UKFA app.", "/club");
        return json(await adminView(db));
      }
      if (route === "admin/fee" && method === "POST") {   // what new members are told to pay, and how
        const fee = { amount: clean(b.amount, 20), how: clean(b.how, 300) };
        await db.prepare("INSERT INTO kv (k, v) VALUES ('ukfa_fee', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(fee)).run();
        return json(await adminView(db));
      }
      if (route === "admin/membership" && method === "POST") {   // fee paid / admit / left
        const id = b.id | 0;
        const r = await db.prepare("SELECT * FROM membership WHERE member_id = ?").bind(id).first();
        if (!r) return bad("no such application");
        const now = nowIso(), by = w.member.name;
        if (b.action === "paid") await db.prepare("UPDATE membership SET fee_paid_at = ?, updated = ? WHERE member_id = ?").bind(now, now, id).run();
        else if (b.action === "unpaid") await db.prepare("UPDATE membership SET fee_paid_at = NULL, updated = ? WHERE member_id = ?").bind(now, id).run();
        else if (b.action === "admit") {
          if (r.left_at) return bad("This person has left. They need to apply again.");
          if (!r.admitted_at) {
            const no = ((await db.prepare("SELECT MAX(member_no) AS n FROM membership").first()).n || 0) + 1;
            await db.prepare("UPDATE membership SET member_no = ?, admitted_at = ?, admitted_by = ?, updated = ? WHERE member_id = ?")
              .bind(no, now, by, now, id).run();
            const m = await db.prepare("SELECT status FROM members WHERE id = ?").bind(id).first();
            if (m && m.status === "pending") await db.prepare("UPDATE members SET status = 'ok' WHERE id = ?").bind(id).run();
            await notify(db, [id], "welcome", null, "Welcome to UKFA", `You're UKFA member no. ${no}.`, "/club");
          }
        } else if (b.action === "left") {   // keep what the register must hold; wipe contact and emergency details
          await db.prepare(`UPDATE membership SET left_at = ?, email = NULL, em_name = NULL, em_rel = NULL, em_phone = NULL,
              safety_note = NULL, photo_ok = 0, updated = ? WHERE member_id = ?`).bind(now, now, id).run();
        } else return bad("unknown action");
        return json(await adminView(db));
      }
      if (route === "admin/device" && method === "POST") {   // allow admin rights on another phone
        const s = await db.prepare("SELECT token FROM sessions WHERE substr(token, 1, 10) = ?").bind(clean(b.id, 10)).first();
        if (!s) return bad("no such device");
        if (b.ok) await db.prepare("UPDATE sessions SET admin_ok = 1 WHERE token = ?").bind(s.token).run();
        else await db.prepare("DELETE FROM sessions WHERE token = ?").bind(s.token).run();
        return json(await adminView(db));
      }
      if (route === "admin/game" && method === "POST") {
        if (b.delete) {
          const id = b.id | 0;
          await db.batch([db.prepare("DELETE FROM games WHERE id = ?").bind(id),
            db.prepare("DELETE FROM going WHERE game_id = ?").bind(id),
            db.prepare("DELETE FROM reports WHERE game_id = ?").bind(id),
            db.prepare("DELETE FROM wind_obs WHERE game_id = ?").bind(id),
            db.prepare("DELETE FROM wind_spot WHERE game_id = ?").bind(id),
            db.prepare("DELETE FROM attended WHERE game_id = ?").bind(id)]);
          return json(await adminView(db));
        }
        const beach = clean(b.beach, 60), date = clean(b.date, 10);
        if (beach.length < 2 || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return bad("Pick a beach and a date.");
        await db.prepare(`INSERT OR IGNORE INTO games (beach, date, source, created) VALUES (?,?, 'admin', ?)`)
          .bind(beach, date, nowIso()).run();
        const out = await tick(db, env, origin);   // sends the game-day notice now (daytime only)
        return json({ ...(await adminView(db)), tick: out });
      }
      if (route === "admin/survey" && method === "POST") {   // ask now, don't wait for the timer
        const g = await db.prepare("SELECT * FROM games WHERE id = ?").bind(b.game | 0).first();
        if (!g) return bad("no such game");
        await db.prepare("UPDATE games SET survey_sent = 1 WHERE id = ?").bind(g.id).run();
        const r = await notify(db, await okMembers(db), "survey", g.id, `Were you at ${g.beach}, ${niceDate(g.date)}?`,
          "Tap to say, and if you were, how the wind was hour by hour.", `/club#s${g.id}`);
        return json({ ...(await adminView(db)), sent: r });
      }
    }
    return bad("not found", 404);
  } catch (e) {
    return bad("Something went wrong: " + (e && e.message ? e.message : e), 500);
  }
}
