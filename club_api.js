// Birmingham Kite Club app: members, game days, push notifications and the after-game survey.
// Cloudflare Pages Function, copied by make_site.py to functions/api/[[route]].js.
// Storage: the D1 database bound as DB (database "kite-club"). Tables are created on first use.
// Push: standard Web Push with VAPID. The key pair is made by this code and kept in the database,
// so no secret is ever typed anywhere. Pushes carry no payload; the phone asks /api/pending what to show.

const SITE = "https://birmingham-kite-club.pages.dev";
const CLUB_ARS = ["AR-2026-11172"];          // our CAA permission numbers: a NOTAM carrying one is a club game
const VERDICTS = ["none", "light", "good", "strong", "gusty", "onshore"];
const RAINS = ["dry", "light", "stopped"];
const COOKIE = "kc";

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
  `CREATE TABLE IF NOT EXISTS inbox (id INTEGER PRIMARY KEY, member_id INTEGER, kind TEXT, game_id INTEGER,
     title TEXT, body TEXT, url TEXT, created TEXT)`,
  `CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)`,
];
let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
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
async function pushTo(db, memberIds) {   // wake every phone of these members; returns counts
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
  return { sent, gone, failed, devices: subs.length };
}
async function notify(db, memberIds, kind, gameId, title, text, url) {
  if (!memberIds.length) return { members: 0 };
  const t = nowIso();
  await db.batch(memberIds.map((id) =>
    db.prepare("INSERT INTO inbox (member_id, kind, game_id, title, body, url, created) VALUES (?,?,?,?,?,?,?)")
      .bind(id, kind, gameId, title, text, url, t)));
  return { members: memberIds.length, ...(await pushTo(db, memberIds)) };
}
const okMembers = async (db) =>
  (await db.prepare("SELECT id FROM members WHERE status = 'ok'").all()).results.map((r) => r.id);

// ---------- games ----------
function slotsFor(g) {   // 2-hour survey slots inside the game window (UK time), 8am to 8pm
  let a = 8, b = 20;
  if (g.start) a = Math.max(8, uk(new Date(g.start)).hour);
  if (g.end) b = Math.min(20, uk(new Date(g.end)).hour + 1);
  a -= a % 2;
  const out = [];
  for (let h = a; h < b; h += 2) out.push(h);
  return out.length ? out : [10, 12, 14];
}

async function syncGames(db, env, origin) {
  let data;
  try {
    const r = await env.ASSETS.fetch(new Request(origin + "/club-data.json"));
    data = await r.json();
  } catch (e) { return { synced: 0, error: "no club-data.json" }; }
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

async function tick(db, env, origin) {
  const out = { sync: await syncGames(db, env, origin), notices: [], surveys: [] };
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
    out.surveys.push({ game: g.id, ...(await notify(db, going.length ? going : members, "survey", g.id,
      `How was the wind at ${g.beach}?`, "3 taps: tell us how it really was. It teaches the forecast.", `/club#s${g.id}`)) });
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
  if (m.status !== "ok") return { ...base, member: m };
  const t = uk();
  const games = (await db.prepare(`SELECT g.*,
        (SELECT COUNT(*) FROM going x WHERE x.game_id = g.id AND x.going = 1) AS n_going,
        (SELECT COUNT(DISTINCT member_id) FROM reports r WHERE r.game_id = g.id) AS n_reports
      FROM games g WHERE g.date >= ? ORDER BY g.date, g.beach`).bind(addDays(t.date, -14)).all()).results;
  const mine = Object.fromEntries((await db.prepare("SELECT * FROM going WHERE member_id = ?").bind(w.member.id).all())
    .results.map((r) => [r.game_id, r]));
  const rep = {};
  for (const r of (await db.prepare("SELECT game_id, slot, verdict FROM reports WHERE member_id = ?").bind(w.member.id).all()).results)
    (rep[r.game_id] = rep[r.game_id] || {})[r.slot] = r.verdict;
  const subs = (await db.prepare("SELECT COUNT(*) AS n FROM subs WHERE member_id = ?").bind(w.member.id).first()).n;
  return {
    ...base, member: m, devices: subs, today: t.date, stats: await stats(db, w.member.id),
    games: games.map((g) => ({
      id: g.id, beach: g.beach, date: g.date, nice: niceDate(g.date), start: g.start, end: g.end, ref: g.ref,
      source: g.source, past: g.date < t.date || (g.date === t.date && g.end && Date.now() > new Date(g.end).getTime()),
      today: g.date === t.date, n_going: g.n_going, n_reports: g.n_reports, slots: slotsFor(g),
      going: mine[g.id] ? mine[g.id].going : null, flew: mine[g.id] ? mine[g.id].flew : null,
      rain: mine[g.id] ? mine[g.id].rain : null, report: rep[g.id] || null,
    })),
  };
}

// attendance and answers over time, for every member to see
async function stats(db, memberId) {
  const club = await db.prepare(`SELECT
      (SELECT COUNT(*) FROM games WHERE date <= ?) AS games,
      (SELECT COUNT(*) FROM going WHERE flew = 1) AS flights,
      (SELECT COUNT(*) FROM members WHERE status = 'ok') AS members,
      (SELECT COUNT(*) FROM reports) AS answers`).bind(uk().date).first();
  const beaches = (await db.prepare(`SELECT g.beach, COUNT(DISTINCT g.id) AS games,
      SUM(CASE WHEN x.flew = 1 THEN 1 ELSE 0 END) AS flights FROM games g LEFT JOIN going x ON x.game_id = g.id
      WHERE g.date <= ? GROUP BY g.beach ORDER BY flights DESC, games DESC`).bind(uk().date).all()).results;
  const people = (await db.prepare(`SELECT m.name, COUNT(*) AS flights FROM going x JOIN members m ON m.id = x.member_id
      WHERE x.flew = 1 AND m.status = 'ok' GROUP BY m.id ORDER BY flights DESC, m.name LIMIT 15`).all()).results;
  const mine = await db.prepare(`SELECT
      (SELECT COUNT(*) FROM going WHERE member_id = ? AND flew = 1) AS flights,
      (SELECT COUNT(DISTINCT game_id) FROM reports WHERE member_id = ?) AS surveys`).bind(memberId, memberId).first();
  return { club, beaches, people, mine };
}

async function adminView(db) {
  const members = (await db.prepare(`SELECT m.*, (SELECT COUNT(*) FROM subs s WHERE s.member_id = m.id) AS devices,
      (SELECT COUNT(DISTINCT game_id) FROM reports r WHERE r.member_id = m.id) AS reports,
      (SELECT COUNT(*) FROM going x WHERE x.member_id = m.id AND x.flew = 1) AS flew,
      (SELECT COUNT(*) FROM going x WHERE x.member_id = m.id AND x.going = 1) AS said_going
      FROM members m ORDER BY m.status = 'pending' DESC, m.name`).all()).results;
  const waiting = (await db.prepare(`SELECT s.token, s.created, s.ua, m.name FROM sessions s JOIN members m ON m.id = s.member_id
      WHERE m.admin = 1 AND s.admin_ok = 0 ORDER BY s.created DESC`).all()).results
    .map((s) => ({ id: s.token.slice(0, 10), created: s.created, ua: (s.ua || "").slice(0, 80), name: s.name }));
  const games = (await db.prepare(`SELECT g.*,
      (SELECT COUNT(*) FROM going x WHERE x.game_id = g.id AND x.going = 1) AS n_going,
      (SELECT COUNT(*) FROM going x WHERE x.game_id = g.id AND x.flew = 1) AS n_flew,
      (SELECT COUNT(DISTINCT member_id) FROM reports r WHERE r.game_id = g.id) AS n_reports
      FROM games g ORDER BY g.date DESC LIMIT 60`).all()).results;
  for (const g of games) {
    g.who_going = (await db.prepare(`SELECT m.name FROM going x JOIN members m ON m.id = x.member_id
        WHERE x.game_id = ? AND x.going = 1 ORDER BY m.name`).bind(g.id).all()).results.map((r) => r.name);
    g.who_flew = (await db.prepare(`SELECT m.name FROM going x JOIN members m ON m.id = x.member_id
        WHERE x.game_id = ? AND x.flew = 1 ORDER BY m.name`).bind(g.id).all()).results.map((r) => r.name);
  }
  return { members, waiting, games };
}

// ---------- router ----------
export async function onRequest(ctx) {
  const { request: req, env, params } = ctx;
  if (!env.DB) return bad("database not connected", 503);
  const db = env.DB;
  const route = (Array.isArray(params.route) ? params.route : [params.route || ""]).join("/");
  const method = req.method;
  const origin = new URL(req.url).origin;
  try {
    await ensureSchema(db);
    const w = await who(req, db);

    if (route === "me" && method === "GET") return json(await meView(db, w));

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
      if (!w.member) return json({ title: "Kite Club", body: "Open the app", url: "/club" });
      const it = await db.prepare("SELECT * FROM inbox WHERE member_id = ? ORDER BY id DESC LIMIT 1").bind(w.member.id).first();
      if (!it || Date.now() - new Date(it.created).getTime() > 24 * 3600 * 1000)
        return json({ title: "Kite Club", body: "Open the app", url: "/club" });
      return json({ title: it.title, body: it.body, url: it.url || "/club" });
    }

    if (route === "tick" && (method === "GET" || method === "POST")) return json(await tick(db, env, origin));

    if (route === "feedback.json" && method === "GET") {   // no names: what the brain learns from
      const slots = (await db.prepare(`SELECT g.beach, g.date, r.slot, r.verdict, COUNT(*) AS n FROM reports r
          JOIN games g ON g.id = r.game_id GROUP BY g.beach, g.date, r.slot, r.verdict ORDER BY g.date`).all()).results;
      const games = (await db.prepare(`SELECT g.beach, g.date, g.start, g.end,
          (SELECT COUNT(*) FROM going x WHERE x.game_id = g.id AND x.flew = 1) AS flew,
          (SELECT COUNT(*) FROM going x WHERE x.game_id = g.id AND x.flew = 0) AS stayed,
          (SELECT COUNT(*) FROM going x WHERE x.game_id = g.id AND x.rain = 'dry') AS rain_dry,
          (SELECT COUNT(*) FROM going x WHERE x.game_id = g.id AND x.rain = 'light') AS rain_light,
          (SELECT COUNT(*) FROM going x WHERE x.game_id = g.id AND x.rain = 'stopped') AS rain_stopped
          FROM games g ORDER BY g.date`).all()).results;
      return json({ made: nowIso(), slots, games }, 200, { "access-control-allow-origin": "*" });
    }

    // ---- members only from here ----
    if (!isMember(w)) return bad(w.member ? "Waiting for approval." : "Please join first.", 401);

    if (route === "sub" && method === "POST") {
      const b = await body(req);
      if (!b.endpoint || !/^https:\/\//.test(b.endpoint) || !b.keys) return bad("bad subscription");
      await db.prepare(`INSERT INTO subs (endpoint, member_id, p256dh, auth, created) VALUES (?,?,?,?,?)
          ON CONFLICT(endpoint) DO UPDATE SET member_id = excluded.member_id`)
        .bind(b.endpoint, w.member.id, clean(b.keys.p256dh, 200), clean(b.keys.auth, 100), nowIso()).run();
      return json({ ok: true });
    }

    if (route === "test" && method === "POST") {
      return json(await notify(db, [w.member.id], "test", null, "Kite Club", "Notifications are working.", "/club"));
    }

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
      const flew = b.flew ? 1 : 0;
      const stmts = [
        db.prepare(`INSERT INTO going (game_id, member_id, going, flew, rain, note, updated) VALUES (?,?,?,?,?,?,?)
            ON CONFLICT(game_id, member_id) DO UPDATE SET flew = excluded.flew, rain = excluded.rain, note = excluded.note,
            updated = excluded.updated`)
          .bind(g.id, w.member.id, flew, flew, flew && RAINS.includes(b.rain) ? b.rain : null, clean(b.note, 300), nowIso()),
        db.prepare("DELETE FROM reports WHERE game_id = ? AND member_id = ?").bind(g.id, w.member.id),
      ];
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
      const b = method === "POST" ? await body(req) : {};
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
          await notify(db, [id], "welcome", null, "You're in", "Welcome to the Agentic Kite Club app.", "/club");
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
            db.prepare("DELETE FROM reports WHERE game_id = ?").bind(id)]);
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
        const r = await notify(db, await okMembers(db), "survey", g.id, `How was the wind at ${g.beach}?`,
          "3 taps: tell us how it really was. It teaches the forecast.", `/club#s${g.id}`);
        return json({ ...(await adminView(db)), sent: r });
      }
    }
    return bad("not found", 404);
  } catch (e) {
    return bad("Something went wrong: " + (e && e.message ? e.message : e), 500);
  }
}
