'use strict';
/*
  Strassenjagd: Live-Server
  - nimmt GPS-Positionen entgegen (Traccar Client, OwnTracks, Läufer-Webseite)
  - ordnet sie den Strassenabschnitten zu (Map Matching)
  - vergibt den Besitz (wer zuerst läuft, gewinnt)
  - schickt den Stand per WebSocket an die Live-Karte
*/
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const NetBuild = require('./public/net.js');

/* ---------- Einstellungen (per Umgebungsvariable änderbar) ---------- */
const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const COUNTDOWN_S = process.env.COUNTDOWN_S === undefined ? 30 : Math.min(300, Math.max(0, Number(process.env.COUNTDOWN_S) || 0));   // Countdown vor dem Spielstart in Sekunden
const GAME_MIN = Number(process.env.GAME_MINUTES) || 60;       // Spieldauer in Minuten
const GRACE_MS = 10 * 60 * 1000;                               // nachgesendete Positionen zählen noch 10 Minuten nach dem Ende
const DELAY_S = process.env.DELAY_S !== undefined ? Number(process.env.DELAY_S) : 0;   // Anzeige-Verzögerung in Sekunden (0 = live)
const MAX_PLAYERS = 12;                                                                // grösste mögliche Spielerzahl
const DEFAULT_PLAYERS = Math.min(MAX_PLAYERS, Math.max(1, Math.round(Number(process.env.PLAYERS)) || 4)); // Startwert, im Admin änderbar
const MAX_SPEED = (Number(process.env.MAX_KMH) || 25) / 3.6;   // schneller als das zählt nicht
const MAX_ACCURACY = Number(process.env.MAX_ACCURACY) || 30;   // schlechtere Fixes werden verworfen (m)
const SNAP = Number(process.env.SNAP_M) || 15;                 // so nah muss man an der Strasse sein (m)
const MIN_BINS = 3;                                            // von 4 Teilstücken eines Abschnitts
const SPEED_KEEP = 5000;                                       // Tempo-Verlauf je Läufer (Punkte, mind. 4 s Abstand)
const MAX_BACKLOG_MS = 6 * 3600 * 1000;                        // nachgesendete Fixes bis 6 h alt

/* ---------- Ein Spielgebiet: Netz, Zustand, Läufer, Karten-Clients ---------- */
function createGame(slug, file) {
  const NET = JSON.parse(fs.readFileSync(file, 'utf8'));
  /* ---------- Strassennetz laden ---------- */
  const AREA = NET.name || slug;
  const G = NetBuild.build(NET);
  const KX = 111320 * Math.cos(NET.origin[0] * Math.PI / 180);
  const KY = 110540;
  const proj = (lat, lon) => [(lon - NET.origin[1]) * KX, (lat - NET.origin[0]) * KY];

  /* Raster-Index über alle Teilstrecken der Abschnitte */
  const CELL = 40;
  const seg = { ax: [], ay: [], bx: [], by: [], chunk: [], along: [], len: [] };
  const grid = new Map();
  const cellKey = (cx, cy) => (cx + 32768) * 65536 + (cy + 32768);
  for (let c = 0; c < G.totalChunks; c++) {
    const o = G.chunkOff[c], end = G.chunkOff[c + 1];
    let along = 0;
    for (let j = o; j + 3 < end; j += 2) {
      const ax = G.chunkPts[j], ay = G.chunkPts[j + 1], bx = G.chunkPts[j + 2], by = G.chunkPts[j + 3];
      const l = Math.hypot(bx - ax, by - ay);
      const id = seg.ax.length;
      seg.ax.push(ax); seg.ay.push(ay); seg.bx.push(bx); seg.by.push(by);
      seg.chunk.push(c); seg.along.push(along); seg.len.push(l);
      along += l;
      const cx0 = Math.floor((Math.min(ax, bx) - SNAP) / CELL), cx1 = Math.floor((Math.max(ax, bx) + SNAP) / CELL);
      const cy0 = Math.floor((Math.min(ay, by) - SNAP) / CELL), cy1 = Math.floor((Math.max(ay, by) + SNAP) / CELL);
      for (let cx = cx0; cx <= cx1; cx++) for (let cy = cy0; cy <= cy1; cy++) {
        const k = cellKey(cx, cy);
        let arr = grid.get(k);
        if (!arr) { arr = []; grid.set(k, arr); }
        arr.push(id);
      }
    }
  }

  /* Alle Abschnitte im Umkreis SNAP um einen Punkt: [{c, d, a}] (a = Position im Abschnitt, 0..1) */
  function matchSample(x, y) {
    const arr = grid.get(cellKey(Math.floor(x / CELL), Math.floor(y / CELL)));
    if (!arr) return [];
    const best = new Map();
    for (const id of arr) {
      const dx = seg.bx[id] - seg.ax[id], dy = seg.by[id] - seg.ay[id];
      const l2 = dx * dx + dy * dy;
      let u = l2 ? ((x - seg.ax[id]) * dx + (y - seg.ay[id]) * dy) / l2 : 0;
      u = Math.max(0, Math.min(1, u));
      const d = Math.hypot(x - (seg.ax[id] + u * dx), y - (seg.ay[id] + u * dy));
      if (d > SNAP) continue;
      const c = seg.chunk[id];
      const prev = best.get(c);
      if (!prev || d < prev.d) {
        best.set(c, { c, d, a: Math.min(1, (seg.along[id] + u * seg.len[id]) / G.chunkLen[c]) });
      }
    }
    return Array.from(best.values());
  }

  /* ---------- Zustand ---------- */
  const STATE_FILE = path.join(DATA_DIR, 'state-' + AREA.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '.json');
  const rid = () => crypto.randomBytes(6).toString('hex');
  let state = {
    admin: process.env.ADMIN_KEY || rid() + rid(),
    runners: Array.from({ length: DEFAULT_PLAYERS }, (_, i) => ({ id: i, name: 'Läufer ' + (i + 1), token: rid() })),
    game: { status: 'waiting', startedAt: null, endsAt: null, endedAt: null },
    claims: {},
    bonus: { enabled: false, minutes: 5, runners: {} }      // Klau-Bonus: pro Läufer ein Zeitfenster {start, end}
  };
  try {
    const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (saved && saved.runners && saved.runners.length >= 1 && saved.runners.length <= MAX_PLAYERS) state = Object.assign(state, saved);
  } catch (e) { /* erster Start */ }
  if (process.env.ADMIN_KEY) state.admin = process.env.ADMIN_KEY;

  if (state.game.status === 'running' && !state.game.endsAt) state.game.endsAt = state.game.startedAt + GAME_MIN * 60000;
  const owner = new Int8Array(G.totalChunks).fill(-1);
  const claimTs = new Float64Array(G.totalChunks);
  Object.keys(state.claims).forEach(c => { owner[c] = state.claims[c][0]; claimTs[c] = state.claims[c][1]; });
  const meters = [];
  function recount() {
    meters.length = state.runners.length;
    meters.fill(0);
    for (let c = 0; c < G.totalChunks; c++) if (owner[c] >= 0) meters[owner[c]] += G.chunkLen[c];
  }
  recount();

  if (!state.bonus || typeof state.bonus !== 'object') state.bonus = { enabled: false, minutes: 5, runners: {} };
  if (state.chunkM !== NetBuild.CHUNK_M) {       // Spielstand stammt von einer anderen Abschnittslänge: Abschnittsnummern passen nicht mehr
    if (Object.keys(state.claims).length || state.game.status !== 'waiting') {
      console.log(AREA + ': Abschnittslänge geändert, alter Spielstand wird zurückgesetzt');
      state.game = { status: 'waiting', startedAt: null, endsAt: null, endedAt: null };
      state.claims = {}; state.bonus.runners = {};
      owner.fill(-1); claimTs.fill(0); recount();
    }
    state.chunkM = NetBuild.CHUNK_M;
  }
  const newRt = () => ({ last: null, v: null, vt: 0, hist: [], masks: new Map(), smasks: new Map(), fixes: 0, rejected: { accuracy: 0, speed: 0, old: 0 } });
  const rt = state.runners.map(newRt);
  let dirty = false;
  function save() {
    if (!dirty) return;
    dirty = false;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(state));
      fs.renameSync(STATE_FILE + '.tmp', STATE_FILE);
    } catch (e) { console.error('Speichern fehlgeschlagen:', e.message); }
  }
  const saveTimer = setInterval(save, 10000); saveTimer.unref();

  /* ---------- Verzögerte Ausgabe an die Karten ---------- */
  const visible = { owner: new Int8Array(G.totalChunks).fill(-1), pos: state.runners.map(() => null) };
  owner.forEach((o, c) => { visible.owner[c] = o; });
  const queue = [];
  const clients = new Set();
  function send(ws, msg) { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); }
  function broadcast(msg) { clients.forEach(ws => send(ws, msg)); }
  function deliver(msg) {
    if (msg.type === 'claims') for (let i = 0; i < msg.list.length; i += 2) visible.owner[msg.list[i]] = msg.list[i + 1];
    if (msg.type === 'pos') visible.pos[msg.id] = { id: msg.id, x: msg.x, y: msg.y, t: msg.t, v: msg.v };
    broadcast(msg);
  }
  /* Ohne Verzögerung geht jede Meldung sofort an die Karten, sonst wartet sie DELAY_S Sekunden in der Warteschlange. */
  function enqueue(msg) {
    if (DELAY_S <= 0) return deliver(msg);
    queue.push({ at: Date.now() + DELAY_S * 1000, msg });
  }
  function flush() {
    const now = Date.now();
    while (queue.length && queue[0].at <= now) deliver(queue.shift().msg);
  }
  setInterval(flush, 500).unref();

  /* Automatisches Spielende */
  function endGame(at) {
    state.game.status = 'ended';
    state.game.endedAt = at;
    dirty = true; save();
    clients.forEach(ws => send(ws, snapshot()));
  }
  setInterval(() => {
    if (state.game.status === 'running' && Date.now() >= state.game.endsAt) endGame(state.game.endsAt);
  }, 1000).unref();

  /* Tempo-Verlauf aller Läufer, auf höchstens 400 Punkte je Läufer ausgedünnt */
  function speedInfo() {
    return { now: Date.now(), startedAt: state.game.startedAt, runners: state.runners.map(r => {
      const h = rt[r.id].hist, step = Math.max(1, Math.ceil(h.length / 400)), out = [];
      for (let i = 0; i < h.length; i += step) out.push(h[i]);
      if (h.length && out[out.length - 1] !== h[h.length - 1]) out.push(h[h.length - 1]);
      return { id: r.id, name: r.name, hist: out };
    }) };
  }
  function snapshot() {
    const claims = [];
    for (let c = 0; c < G.totalChunks; c++) if (visible.owner[c] >= 0) claims.push(c, visible.owner[c]);
    return {
      type: 'init', now: Date.now(), delay: DELAY_S, area: AREA, game: state.game,
      runners: state.runners.map(r => ({ id: r.id, name: r.name })),
      claims, pos: visible.pos.filter(Boolean), chunks: G.totalChunks, bonus: bonusInfo()
    };
  }

  /* ---------- Positionen verarbeiten ---------- */
  /* Spielerzahl ändern (nur vor dem Start): neue Läufer bekommen eigene Tokens, entfernte verschwinden am Ende der Liste. */
  function setPlayerCount(n) {
    while (state.runners.length < n) {
      const i = state.runners.length;
      state.runners.push({ id: i, name: 'Läufer ' + (i + 1), token: rid() });
      rt.push(newRt()); visible.pos.push(null);
    }
    while (state.runners.length > n) { state.runners.pop(); rt.pop(); visible.pos.pop(); }
    recount();
  }

  const popcount = m => (m & 1) + ((m >> 1) & 1) + ((m >> 2) & 1) + ((m >> 3) & 1);
  let pending = [];

  /* ---------- Klau-Bonus ---------- */
  const bonusInfo = () => ({ enabled: !!state.bonus.enabled, minutes: state.bonus.minutes, runners: state.bonus.runners });
  const bonusActive = (r, t) => {
    const w = state.bonus.enabled && state.bonus.runners[r];
    return !!w && t >= w.start && t <= w.end;
  };
  function bonusBroadcast() { dirty = true; clients.forEach(ws => send(ws, { type: 'bonus', bonus: bonusInfo() })); }
  /* Startet das Zeitfenster eines Läufers. Gibt einen Fehlertext zurück oder null. */
  function startBonus(r) {
    if (!state.bonus.enabled) return 'Der Klau-Bonus ist nicht eingeschaltet';
    if (state.game.status !== 'running' || Date.now() < state.game.startedAt) return 'Der Bonus lässt sich nur im laufenden Spiel starten';
    if (state.bonus.runners[r]) return 'Dieser Läufer hat seinen Bonus schon benutzt';
    const t = Date.now();
    state.bonus.runners[r] = { start: t, end: Math.min(t + state.bonus.minutes * 60000, state.game.endsAt) };
    bonusBroadcast(); save();
    return null;
  }
  function steal(r, c, ts) {
    if (owner[c] < 0 || owner[c] === r) return;
    meters[owner[c]] -= G.chunkLen[c];
    owner[c] = r; claimTs[c] = ts; meters[r] += G.chunkLen[c];
    state.claims[c] = [r, ts, 1]; dirty = true;      // 1 = geklaut: Zeitstempel-Regel gilt nicht mehr
    pending.push(c, r);
  }

  function tryClaim(r, c, ts) {
    if (owner[c] === r) return;
    if (state.claims[c] && state.claims[c][2]) return;
    if (owner[c] === -1 || ts < claimTs[c]) {      // der frühere Zeitstempel gewinnt
      if (owner[c] >= 0) meters[owner[c]] -= G.chunkLen[c];
      owner[c] = r; claimTs[c] = ts; meters[r] += G.chunkLen[c];
      state.claims[c] = [r, ts]; dirty = true;
      pending.push(c, r);
    }
  }

  function processFix(r, f) {
    const R = rt[r];
    if (!isFinite(f.lat) || !isFinite(f.lon) || Math.abs(f.lat) > 90 || Math.abs(f.lon) > 180) return 'invalid';
    const now = Date.now();
    let t = Number(f.t);
    if (!t || Math.abs(t - now) > MAX_BACKLOG_MS) t = now;
    if (f.acc && f.acc > MAX_ACCURACY) { R.rejected.accuracy++; return 'accuracy'; }
    const [x, y] = proj(f.lat, f.lon);
    const prev = R.last;
    if (prev && t <= prev.t) { R.rejected.old++; return 'old'; }
    R.last = { x, y, t };
    R.fixes++;
    /* Tempo aus zwei aufeinanderfolgenden Fixes, geglättet; unter 1,5 km/h gilt als Stillstand (GPS-Zittern) */
    let kmh = null;
    if (prev) {
      const dts = (t - prev.t) / 1000;
      if (dts > 0 && dts <= 30) {
        const raw = Math.hypot(x - prev.x, y - prev.y) / dts * 3.6;
        kmh = R.v == null || t - R.vt > 30000 ? raw : R.v * 0.6 + raw * 0.4;
        if (kmh < 1.5) kmh = 0;
        kmh = Math.round(kmh * 10) / 10;
        R.v = kmh; R.vt = t;
        const lh = R.hist[R.hist.length - 1];
        if (!lh || t - lh[0] >= 4000) { R.hist.push([t, kmh]); if (R.hist.length > SPEED_KEEP) R.hist.shift(); }
      }
    }
    enqueue({ type: 'pos', id: r, x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, t, v: kmh });

    const g = state.game;
    if (g.status === 'waiting') return 'waiting';
    if (t < g.startedAt) return 'before-start';
    if (g.status === 'ended') {
      if (t > g.endedAt || now > g.endedAt + GRACE_MS) return 'ended';
    } else if (t > g.endsAt) return 'ended';

    let samples = [[x, y, t]];
    if (prev) {
      const dt = (t - prev.t) / 1000, dist = Math.hypot(x - prev.x, y - prev.y);
      if (dist / dt > MAX_SPEED) { R.rejected.speed++; return 'speed'; }
      if (dt <= 60 && dist > 1) {                  // Weg zwischen zwei Fixes in 2,5-m-Schritten abtasten (Teilstücke sind 5 m lang)
        const n = Math.ceil(dist / 2.5);
        samples = [];
        for (let i = 1; i <= n; i++) {
          const k = i / n;
          samples.push([prev.x + (x - prev.x) * k, prev.y + (y - prev.y) * k, prev.t + (t - prev.t) * k]);
        }
      }
    }
    for (const s of samples) {
      const hits = matchSample(s[0], s[1]);
      if (!hits.length) continue;
      let best = Infinity;
      for (const h of hits) if (h.d < best) best = h.d;
      for (const h of hits) {
        if (h.d > best + 4) continue;              // nur die nächste Strasse, parallele Nachbarn nicht
        const bin = Math.min(3, Math.floor(h.a * 4));
        const m = (R.masks.get(h.c) || 0) | (1 << bin);
        R.masks.set(h.c, m);
        if (popcount(m) >= MIN_BINS) tryClaim(r, h.c, s[2]);
        if (owner[h.c] >= 0 && owner[h.c] !== r && bonusActive(r, s[2])) {     // klauen: nur Teilstücke zählen, die im Zeitfenster gelaufen wurden
          const m2 = (R.smasks.get(h.c) || 0) | (1 << bin);
          R.smasks.set(h.c, m2);
          if (popcount(m2) >= MIN_BINS) steal(r, h.c, s[2]);
        }
      }
    }
    return 'ok';
  }

  function handleFixes(r, fixes) {
    const results = fixes.map(f => processFix(r, f));
    if (pending.length) {
      enqueue({ type: 'claims', list: pending });
      pending = [];
    }
    return results;
  }

  const byToken = tok => state.runners.find(r => tok && r.token === tok);
  function runnerInfo(r) {
    return { now: Date.now(), kmh: rt[r.id].v != null && Date.now() - rt[r.id].vt < 20000 ? rt[r.id].v : null, bonus: bonusInfo(), area: AREA, slug, id: r.id, name: r.name, meters: Math.round(meters[r.id]), game: state.game, fixes: rt[r.id].fixes, rejected: rt[r.id].rejected };
  }
  function resetGame() {
    state.game = { status: 'waiting', startedAt: null, endsAt: null, endedAt: null };
    state.claims = {}; state.bonus.runners = {}; owner.fill(-1); claimTs.fill(0); visible.owner.fill(-1); visible.pos = state.runners.map(() => null);
    queue.length = 0; pending = []; recount();
    rt.forEach(R => { R.last = null; R.v = null; R.vt = 0; R.hist = []; R.masks.clear(); R.smasks.clear(); R.fixes = 0; R.rejected = { accuracy: 0, speed: 0, old: 0 }; });
  }
  const networkRaw = fs.readFileSync(file);
  const networkGz = zlib.gzipSync(networkRaw);
  const networkTag = '"' + require('crypto').createHash('sha1').update(networkRaw).digest('hex').slice(0, 16) + '"';
  const summary = () => ({ slug, name: AREA, km: Math.round(G.totalLen / 100) / 10, chunks: G.totalChunks, status: state.game.status, runners: state.runners.length, endsAt: state.game.endsAt, clients: clients.size });
  return { slug, file, NET, AREA, G, state, rt, meters, owner, clients, MAX: MAX_PLAYERS, snapshot, speedInfo, send, handleFixes, processFix, matchSample, proj, byToken, runnerInfo, setPlayerCount, resetGame, startBonus, bonusBroadcast, endGame, save, markDirty: () => { dirty = true; }, networkGz, networkTag, summary };
}

/* ---------- Alle Gebiete laden ---------- */
const AREAS_DIR = path.join(__dirname, 'areas');
const slugOf = f => path.basename(f, '.json').toLowerCase();
const games = new Map();
let defaultSlug = null;
const wanted = process.env.AREAS ? process.env.AREAS.split(',').map(s => s.trim().toLowerCase()).filter(Boolean) : null;
let fileList = fs.existsSync(AREAS_DIR) ? fs.readdirSync(AREAS_DIR).filter(f => f.endsWith('.json')).map(f => path.join(AREAS_DIR, f)) : [];
if (process.env.NETWORK_FILE) {
  /* NETWORK_FILE bestimmt das Standardgebiet; ist es das einzige, wird nur dieses geladen, sofern AREAS nicht gesetzt ist */
  const nf = path.resolve(__dirname, process.env.NETWORK_FILE);
  defaultSlug = slugOf(nf);
  if (!wanted && process.env.ONLY_NETWORK_FILE) fileList = [nf];
  else if (!fileList.some(f => slugOf(f) === defaultSlug)) fileList.push(nf);
}
fileList.sort();
for (const f of fileList) {
  const slug = slugOf(f);
  if (wanted && !wanted.includes(slug) && slug !== defaultSlug) continue;
  try { games.set(slug, createGame(slug, f)); } catch (e) { console.error('Gebiet ' + slug + ' nicht geladen:', e.message); }
}
if (!games.size) { console.error('Kein Spielgebiet gefunden (areas/*.json)'); process.exit(1); }
if (!defaultSlug || !games.has(defaultSlug)) defaultSlug = games.has('basel') ? 'basel' : games.keys().next().value;
const DEFAULT = games.get(defaultSlug);

/* Ein gemeinsamer Verwaltungsschlüssel für alle Gebiete */
const ADMIN_KEY = process.env.ADMIN_KEY || DEFAULT.state.admin;
games.forEach(g => { g.state.admin = ADMIN_KEY; });
const isAdmin = key => key && key === ADMIN_KEY;

/* Aktive Karte: die zeigt die Hauptseite allen. Nur die Verwaltung (mit Schlüssel) kann sie wechseln. */
const ACTIVE_FILE = path.join(DATA_DIR, 'aktiv.json');
let activeSlug = defaultSlug;
try { const a = JSON.parse(fs.readFileSync(ACTIVE_FILE, 'utf8')).slug; if (games.has(a)) activeSlug = a; } catch (e) { /* Standard */ }
function setActive(slug) {
  activeSlug = slug;
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(ACTIVE_FILE, JSON.stringify({ slug })); } catch (e) { console.error('aktiv.json:', e.message); }
  /* Offene Hauptseiten der Zuschauer laden neu und zeigen dann die neue Karte */
  games.forEach(g => g.clients.forEach(ws => { if (!ws.admin) g.send(ws, { type: 'reload' }); }));
}

/* Öffentlich gibt es nur die aktive Karte. ?area= gilt nur zusammen mit dem Verwaltungsschlüssel (Vorschau und Verwaltung). */
const gameFor = q => {
  const a = q.get('area');
  if (a && isAdmin(q.get('key'))) return games.get(a.toLowerCase());
  return games.get(activeSlug);
};
function findToken(tok) {
  if (!tok) return null;
  for (const g of games.values()) { const r = g.byToken(tok); if (r) return { g, r }; }
  return null;
}

/* ---------- HTTP ---------- */
const PUBLIC = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json' };
const files = {
  '/': path.join(PUBLIC, 'index.html'),
  '/run': path.join(PUBLIC, 'run.html'),
  '/admin': path.join(PUBLIC, 'admin.html'),
  '/net.js': path.join(PUBLIC, 'net.js'),
  '/qrcode.js': path.join(PUBLIC, 'qrcode.js')
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let n = 0; const parts = [];
    req.on('data', d => { n += d.length; if (n > 262144) { reject(new Error('zu gross')); req.destroy(); } else parts.push(d); });
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
    req.on('error', reject);
  });
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function parseTime(v) {
  if (v === undefined || v === null || v === '') return 0;
  if (/^\d+(\.\d+)?$/.test(String(v))) { const n = Number(v); return n > 1e11 ? n : n * 1000; }
  const p = Date.parse(v);
  return isNaN(p) ? 0 : p;
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const q = url.searchParams;

  if (req.method === 'GET' && files[p]) {
    const f = files[p];
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'text/plain', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(f).pipe(res);
  }
  if (p === '/network.json' && req.method === 'GET') {
    const g = gameFor(q);
    if (!g) return json(res, 404, { error: 'unbekanntes Gebiet' });
    /* Immer beim Server nachfragen (ETag), damit nach einer neuen Version nie eine alte Karte erscheint */
    const headers = { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-cache', 'ETag': g.networkTag, 'Vary': 'Accept-Encoding' };
    if (req.headers['if-none-match'] === g.networkTag) { res.writeHead(304, headers); return res.end(); }
    if (/gzip/.test(req.headers['accept-encoding'] || '')) { headers['Content-Encoding'] = 'gzip'; res.writeHead(200, headers); return res.end(g.networkGz); }
    res.writeHead(200, headers);
    return fs.createReadStream(g.file).pipe(res);
  }
  if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (p === '/api/areas' && req.method === 'GET') {
    const all = isAdmin(q.get('key'));
    return json(res, 200, { default: activeSlug, areas: all ? Array.from(games.values()).map(g => g.summary()) : [games.get(activeSlug).summary()] });
  }
  if (p === '/api/speed' && req.method === 'GET') {
    const g = gameFor(q);
    return g ? json(res, 200, g.speedInfo()) : json(res, 404, { error: 'unbekanntes Gebiet' });
  }
  if (p === '/api/state' && req.method === 'GET') {
    const g = gameFor(q);
    return g ? json(res, 200, g.snapshot()) : json(res, 404, { error: 'unbekanntes Gebiet' });
  }

  /* Traccar Client (OsmAnd-Protokoll).
     Die aktuelle App sendet POST mit JSON: {"device_id": "...", "location": {"timestamp": "...", "coords": {"latitude", "longitude", "accuracy"}}}.
     Ältere Versionen und eigene Tests senden GET oder POST mit Parametern (id, lat, lon, timestamp, accuracy).
     Der Token gehört zu genau einem Gebiet, daher braucht die App keine Gebietsangabe. */
  if (p === '/osmand') {
    let params = q, json = null;
    if (req.method === 'POST') {
      const body = (await readBody(req)).trim();
      if (body.startsWith('{')) {
        try { json = JSON.parse(body); } catch (e) { res.writeHead(400); return res.end('ungültiges JSON'); }
      } else if (body && !q.get('id')) params = new URLSearchParams(body);
    }
    const fixes = [];
    let id;
    if (json) {
      id = json.device_id || json.id || q.get('id');
      const locs = Array.isArray(json.location) ? json.location : [json.location || {}];
      for (const loc of locs) {
        const c = (loc && loc.coords) || {};
        fixes.push({ lat: Number(c.latitude), lon: Number(c.longitude), t: parseTime(loc.timestamp), acc: Number(c.accuracy) || 0 });
      }
    } else {
      id = params.get('id') || params.get('deviceid');
      const acc = params.get('accuracy') ? Number(params.get('accuracy')) : (params.get('hdop') ? Number(params.get('hdop')) * 5 : 0);
      fixes.push({ lat: Number(params.get('lat')), lon: Number(params.get('lon')), t: parseTime(params.get('timestamp')), acc });
    }
    const hit = findToken(id !== undefined && id !== null ? String(id) : '');
    if (!hit) { res.writeHead(401); return res.end('unbekannte Geraete-ID'); }
    hit.g.handleFixes(hit.r.id, fixes);
    res.writeHead(200); return res.end('OK');
  }

  /* OwnTracks (HTTP-Modus) */
  if (p === '/owntracks' && req.method === 'POST') {
    const hit = findToken(q.get('token'));
    if (!hit) { res.writeHead(401); return res.end('[]'); }
    let msg = {};
    try { msg = JSON.parse(await readBody(req)); } catch (e) { /* ignorieren */ }
    if (msg._type === 'location') {
      hit.g.handleFixes(hit.r.id, [{ lat: Number(msg.lat), lon: Number(msg.lon), t: msg.tst ? Number(msg.tst) * 1000 : 0, acc: Number(msg.acc) || 0 }]);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('[]');
  }

  /* Läufer-Webseite */
  if (p === '/api/fix' && req.method === 'POST') {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch (e) { return json(res, 400, { error: 'ungültiges JSON' }); }
    const hit = findToken(body.token);
    if (!hit) return json(res, 401, { error: 'unbekannter Token' });
    const list = (Array.isArray(body.fixes) ? body.fixes : [body]).slice(0, 200)
      .map(f => ({ lat: Number(f.lat), lon: Number(f.lon), t: Number(f.t) || 0, acc: Number(f.acc) || 0 }));
    return json(res, 200, { ok: true, results: hit.g.handleFixes(hit.r.id, list), me: hit.g.runnerInfo(hit.r) });
  }
  if (p === '/api/bonus/start' && req.method === 'POST') {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch (e) { return json(res, 400, { error: 'ungültiges JSON' }); }
    const hit = findToken(body.token);
    if (!hit) return json(res, 401, { error: 'unbekannter Token' });
    const err = hit.g.startBonus(hit.r.id);
    if (err) return json(res, 409, { error: err });
    return json(res, 200, { ok: true, me: hit.g.runnerInfo(hit.r) });
  }
  if (p === '/api/me' && req.method === 'GET') {
    const hit = findToken(q.get('token'));
    return hit ? json(res, 200, hit.g.runnerInfo(hit.r)) : json(res, 401, { error: 'unbekannter Token' });
  }

  /* Verwaltung (gemeinsamer Schlüssel, Gebiet über ?area=) */
  if (p.startsWith('/api/admin/')) {
    if (!isAdmin(q.get('key'))) return json(res, 401, { error: 'falscher Schlüssel' });
    const g = gameFor(q);
    if (!g) return json(res, 404, { error: 'unbekanntes Gebiet' });
    const { state } = g;
    if (p === '/api/admin/info' && req.method === 'GET') {
      return json(res, 200, { active: activeSlug, area: g.AREA, slug: g.slug, areas: Array.from(games.values()).map(x => x.summary()), game: state.game, minutes: GAME_MIN, countdown: COUNTDOWN_S, bonus: state.bonus, delay: DELAY_S, maxPlayers: MAX_PLAYERS, runners: state.runners.map(r => Object.assign({ token: r.token }, g.runnerInfo(r))) });
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'nur POST' });
    if (p === '/api/admin/start') {
      if (state.game.status !== 'waiting') return json(res, 409, { error: 'Spiel läuft schon oder ist beendet, erst zurücksetzen' });
      let minutes = GAME_MIN, cd = COUNTDOWN_S;
      try {
        const b = JSON.parse((await readBody(req)) || '{}');
        if (Number(b.minutes) >= 0.02 && Number(b.minutes) <= 1440) minutes = Number(b.minutes);
        if (b.countdown !== undefined && b.countdown !== null && Number(b.countdown) >= 0 && Number(b.countdown) <= 300) cd = Number(b.countdown);
      } catch (e) { /* Standardwerte */ }
      /* Das Spiel beginnt nach dem Countdown: Die Karten zählen von jetzt an herunter, Fixes vor dem Start zählen nicht */
      const t0 = Date.now() + Math.round(cd * 1000);
      state.game = { status: 'running', startedAt: t0, endsAt: t0 + Math.round(minutes * 60000), endedAt: null };
    } else if (p === '/api/admin/end') {
      if (state.game.status !== 'running') return json(res, 409, { error: 'Spiel läuft nicht' });
      g.endGame(Date.now());
    } else if (p === '/api/admin/reset') {
      g.resetGame();
    } else if (p === '/api/admin/names') {
      let body = {};
      try { body = JSON.parse(await readBody(req)); } catch (e) { return json(res, 400, { error: 'ungültiges JSON' }); }
      (body.names || []).slice(0, state.runners.length).forEach((n, i) => { if (typeof n === 'string' && n.trim()) state.runners[i].name = n.trim().slice(0, 18); });
    } else if (p === '/api/admin/active') {
      if (!games.has(g.slug)) return json(res, 404, { error: 'unbekanntes Gebiet' });
      if (activeSlug !== g.slug) setActive(g.slug);
    } else if (p === '/api/admin/bonus') {
      let body = {};
      try { body = JSON.parse((await readBody(req)) || '{}'); } catch (e) { return json(res, 400, { error: 'ungültiges JSON' }); }
      if (body.enabled !== undefined) state.bonus.enabled = !!body.enabled;
      if (body.minutes !== undefined) {
        const m = Number(body.minutes);
        if (!(m >= 1 && m <= 60)) return json(res, 400, { error: 'Die Bonuszeit muss zwischen 1 und 60 Minuten liegen' });
        state.bonus.minutes = Math.round(m * 10) / 10;
      }
      g.bonusBroadcast();
    } else if (p === '/api/admin/bonus-start') {
      let body = {};
      try { body = JSON.parse((await readBody(req)) || '{}'); } catch (e) { return json(res, 400, { error: 'ungültiges JSON' }); }
      const id = Number(body.id);
      if (!(id >= 0 && id < state.runners.length)) return json(res, 400, { error: 'unbekannter Läufer' });
      const err = g.startBonus(id);
      if (err) return json(res, 409, { error: err });
    } else if (p === '/api/admin/players') {
      if (state.game.status !== 'waiting') return json(res, 409, { error: 'Die Spielerzahl lässt sich nur vor dem Start ändern (erst zurücksetzen)' });
      let body = {};
      try { body = JSON.parse((await readBody(req)) || '{}'); } catch (e) { return json(res, 400, { error: 'ungültiges JSON' }); }
      const n = Math.round(Number(body.count));
      if (!(n >= 1 && n <= MAX_PLAYERS)) return json(res, 400, { error: 'Die Spielerzahl muss zwischen 1 und ' + MAX_PLAYERS + ' liegen' });
      g.setPlayerCount(n);
    } else return json(res, 404, { error: 'unbekannt' });
    g.markDirty(); g.save();
    g.clients.forEach(ws => g.send(ws, g.snapshot()));
    return json(res, 200, { ok: true, game: state.game });
  }

  res.writeHead(404); res.end('nicht gefunden');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(err => {
    console.error(err);
    if (!res.headersSent) json(res, 500, { error: 'Serverfehler' }); else res.end();
  });
});

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url, 'http://x');
  const g = u.pathname === '/ws' ? gameFor(u.searchParams) : null;
  if (!g) return socket.destroy();
  wss.handleUpgrade(req, socket, head, ws => {
    ws.alive = true;
    ws.on('pong', () => { ws.alive = true; });
    ws.admin = isAdmin(u.searchParams.get('key'));
    g.clients.add(ws);
    ws.on('close', () => g.clients.delete(ws));
    ws.on('error', () => g.clients.delete(ws));
    g.send(ws, g.snapshot());
  });
});
setInterval(() => {
  wss.clients.forEach(ws => { if (!ws.alive) return ws.terminate(); ws.alive = false; ws.ping(); });
}, 30000).unref();

function shutdown() { games.forEach(g => { g.markDirty(); g.save(); }); process.exit(0); }
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

if (require.main !== module) {
  module.exports = { games, DEFAULT };
} else server.listen(PORT, () => {
  console.log('Strassenjagd läuft auf Port ' + PORT + ' mit ' + games.size + ' Gebieten, Standard: ' + defaultSlug + (DELAY_S > 0 ? ', Verzögerung ' + DELAY_S + ' s' : ', ohne Verzögerung'));
  console.log('Verwaltung:  /admin?key=' + ADMIN_KEY);
  games.forEach(g => {
    console.log(g.AREA + ' (' + g.slug + '): ' + g.G.totalChunks + ' Abschnitte, ' + (g.G.totalLen / 1000).toFixed(1) + ' km, ' + g.state.runners.length + ' Läufer');
    g.state.runners.forEach(r => console.log('  ' + r.name + ': Token ' + r.token));
    g.markDirty(); g.save();
  });
});
