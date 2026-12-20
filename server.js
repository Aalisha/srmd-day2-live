// Live poll server for the SRMD Day 2 deck (Session 2: The Seva Detective) at /present2.
// Session 5 also runs a phone quiz (nicknames, timed answers, a leaderboard) through the same server.
// Zero dependencies: Node 18+ only. Run: PRESENTER_KEY=something node server.js
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const KEY = process.env.PRESENTER_KEY || crypto.randomBytes(6).toString('hex');
const STATE_FILE = process.env.STATE_FILE || path.join(__dirname, 'state.json');
const PUB = path.join(__dirname, 'public');

if (!process.env.PRESENTER_KEY) console.log(`No PRESENTER_KEY set. Using generated key: ${KEY}`);

// ---- state ----
// polls[id] = { n, multi, voters: { voterId: [choiceIdx...] }, manual: [n] }
let polls = {};
let active = null; // { id, q, opts:[], subs:[], multi }, plus quiz: 'lobby' | 'q' | 'board' on a quiz slide
// Session 5 quiz (ids start with "s5-", so the deck's Reset clears it too):
//   quiz.q[id] = { correct, secs, start, ends, revealed }  one per question slide; start and ends are server time
//   quiz.a[id] = { voterId: { c, ms } }                    a phone's first answer and how long it took
//   quiz.p[voterId] = { name, t }                          nicknames
let quiz = { q: {}, a: {}, p: {} };
const QUIZ_NS = 's5-';
try {
  const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  if (s && typeof s === 'object') {
    polls = s.polls || {}; active = s.active || null;
    if (s.quiz && typeof s.quiz === 'object') quiz = Object.assign(quiz, s.quiz);
  }
} catch (e) { /* fresh start */ }

let saveT = null;
function save() {
  clearTimeout(saveT);
  saveT = setTimeout(() => {
    fs.writeFile(STATE_FILE, JSON.stringify({ polls, active, quiz }), () => {});
  }, 500);
}

function counts(id) {
  const p = polls[id]; if (!p) return [];
  const c = Array(p.n).fill(0);
  for (const ch of Object.values(p.voters)) for (const i of ch) if (i >= 0 && i < p.n) c[i]++;
  return c.map((v, i) => Math.max(0, v + (p.manual[i] || 0)));
}
function snapshot() {
  const all = {};
  for (const id of Object.keys(polls)) all[id] = counts(id);
  return { active: publicActive(), counts: all, aud: audience.size, quiz: quizInfo() };
}

// ---- quiz helpers ----
// 1000 points for an instant right answer, down to 500 at the buzzer. Wrong or missing answers score 0.
function qPoints(id, voter) {
  const s = quiz.q[id], a = (quiz.a[id] || {})[voter];
  if (!s || !s.revealed || !a || a.c !== s.correct) return 0;
  return Math.round(1000 * (1 - Math.min(1, a.ms / (s.secs * 1000)) / 2));
}
function leaderboard() {
  const rows = Object.entries(quiz.p).map(([v, p]) => {
    let score = 0;
    for (const id of Object.keys(quiz.q)) score += qPoints(id, v);
    return { v, name: p.name, score };
  });
  rows.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  rows.forEach((r) => { r.rank = 1 + rows.findIndex((x) => x.score === r.score); });
  return rows;
}
// What phones may see: never the right answer until the question is revealed.
function publicActive() {
  if (!active || !active.quiz) return active;
  const a = { id: active.id, q: active.q, opts: active.opts, kind: active.quiz };
  const s = quiz.q[active.id];
  if (active.quiz === 'q' && s) {
    a.secs = s.secs; a.start = s.start; a.ends = s.ends; a.revealed = !!s.revealed;
    if (s.revealed) a.correct = s.correct;
  }
  return a;
}
// Extra numbers for the presenter screen only.
function quizInfo() {
  const board = leaderboard();
  const info = {
    n: board.length,
    names: Object.values(quiz.p).sort((a, b) => a.t - b.t).slice(-40).map((p) => p.name),
    top: board.slice(0, 5).map((r) => ({ name: r.name, score: r.score, rank: r.rank }))
  };
  if (active && active.quiz === 'q') {
    const a = quiz.a[active.id] || {};
    info.dist = Array(active.opts.length).fill(0);
    for (const x of Object.values(a)) if (x.c >= 0 && x.c < info.dist.length) info.dist[x.c]++;
    info.answered = Object.keys(a).length;
  }
  return info;
}

// ---- server-sent events ----
const audience = new Set();
const presenters = new Set();
let bT = null;
function broadcast() {
  clearTimeout(bT);
  bT = setTimeout(() => {
    // t is the server clock, so phones and the deck can show the same countdown
    const full = 'data: ' + JSON.stringify(Object.assign(snapshot(), { t: Date.now() })) + '\n\n';
    const lite = 'data: ' + JSON.stringify({ active: publicActive(), t: Date.now() }) + '\n\n';
    for (const r of presenters) r.write(full);
    for (const r of audience) r.write(lite);
  }, 100);
}
setInterval(() => { for (const r of [...audience, ...presenters]) r.write(': ping\n\n'); }, 20000);

// ---- helpers ----
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon' };
function send(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function body(req) {
  return new Promise((ok) => {
    let d = '';
    req.on('data', (c) => { d += c; if (d.length > 20000) req.destroy(); });
    req.on('end', () => { try { ok(JSON.parse(d || '{}')); } catch (e) { ok({}); } });
  });
}
const str = (v, max) => String(v == null ? '' : v).slice(0, max);
const voterId = (v) => { v = str(v, 64); return /^[A-Za-z0-9-]{8,64}$/.test(v) ? v : ''; }; // phone ids: a UUID, or digits
const isKey = (k) => typeof k === 'string' && k.length === KEY.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(KEY));
function ensure(id, n, multi) {
  if (!polls[id] || polls[id].n !== n) polls[id] = { n, multi: !!multi, voters: {}, manual: Array(n).fill(0) };
  polls[id].multi = !!multi;
  return polls[id];
}

// ---- routes ----
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (p === '/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const isP = isKey(url.searchParams.get('key') || '');
    const set = isP ? presenters : audience;
    set.add(res);
    res.write('retry: 2000\n\n');
    res.write('data: ' + JSON.stringify(isP ? Object.assign(snapshot(), { t: Date.now() }) : { active: publicActive(), t: Date.now() }) + '\n\n');
    if (!isP) broadcast(); // update phone count
    req.on('close', () => { set.delete(res); if (!isP) broadcast(); });
    return;
  }

  if (req.method === 'POST' && p === '/api/vote') {
    const b = await body(req);
    const voter = str(b.voter, 64);
    if (!active || active.quiz || b.id !== active.id || !voter) return send(res, 409, { error: 'This question is closed.' });
    const poll = polls[active.id];
    let ch = Array.isArray(b.choices) ? [...new Set(b.choices.map(Number))].filter((i) => Number.isInteger(i) && i >= 0 && i < poll.n) : [];
    if (!poll.multi) ch = ch.slice(0, 1);
    if (ch.length) poll.voters[voter] = ch; else delete poll.voters[voter];
    save(); broadcast();
    return send(res, 200, { ok: true });
  }

  // ---- quiz: phone side (no key) ----
  if (req.method === 'POST' && p === '/api/quiz/join') {
    const b = await body(req);
    const voter = voterId(b.voter);
    const name = Array.from(str(b.name, 60).replace(/[\u0000-\u001f<>&"]/g, '').replace(/\s+/g, ' ').trim()).slice(0, 16).join('');
    if (!voter || Array.from(name).length < 2) return send(res, 400, { error: 'Pick a nickname with at least 2 letters.' });
    const taken = Object.entries(quiz.p).some(([v, x]) => v !== voter && x.name.toLowerCase() === name.toLowerCase());
    if (taken) return send(res, 409, { error: 'Someone already has that nickname. Try another.' });
    if (!quiz.p[voter] && Object.keys(quiz.p).length >= 500) return send(res, 409, { error: 'The quiz is full.' });
    quiz.p[voter] = { name, t: (quiz.p[voter] && quiz.p[voter].t) || Date.now() };
    save(); broadcast();
    return send(res, 200, { ok: true, name });
  }
  if (req.method === 'POST' && p === '/api/answer') {
    const b = await body(req);
    const voter = voterId(b.voter), id = str(b.id, 40), c = Number(b.c), s = quiz.q[id];
    if (!voter || !quiz.p[voter]) return send(res, 403, { error: 'Pick a nickname first.' });
    if (!active || active.quiz !== 'q' || active.id !== id || !s) return send(res, 409, { error: 'This question is closed.' });
    const now = Date.now();
    if (!s.start || s.revealed || now > s.ends + 1000) return send(res, 409, { error: 'Time’s up.' }); // 1 second of grace for slow networks
    if (!Number.isInteger(c) || c < 0 || c >= active.opts.length) return send(res, 400, { error: 'Bad answer.' });
    const a = quiz.a[id] || (quiz.a[id] = {});
    if (!a[voter]) a[voter] = { c, ms: Math.max(0, Math.min(now - s.start, s.secs * 1000)) }; // the first answer counts
    save(); broadcast();
    return send(res, 200, { ok: true, c: a[voter].c });
  }
  if (req.method === 'GET' && p === '/api/quiz/me') {
    const voter = voterId(url.searchParams.get('voter')), id = str(url.searchParams.get('id'), 40);
    const pl = quiz.p[voter];
    if (!pl) return send(res, 200, { joined: false });
    const board = leaderboard(), me = board.find((r) => r.v === voter);
    const a = (quiz.a[id] || {})[voter];
    return send(res, 200, { joined: true, name: pl.name, score: me.score, rank: me.rank, n: board.length, answer: a ? a.c : null, pts: qPoints(id, voter) });
  }

  if (req.method === 'POST' && p.startsWith('/api/')) {
    const b = await body(req);
    if (!isKey(b.key)) return send(res, 403, { error: 'Presenter key missing or wrong.' });
    if (p === '/api/check') return send(res, 200, { ok: true });
    if (p === '/api/activate') {
      const q = b.poll;
      if (q && typeof q === 'object' && q.quiz && typeof q.quiz === 'object') {
        // A quiz slide: a nickname lobby, a question, or a leaderboard. Questions are not polls.
        const kind = q.quiz.kind, id = str(q.id, 40);
        if (!['lobby', 'q', 'board'].includes(kind)) return send(res, 400, { error: 'Bad quiz slide.' });
        const opts = kind === 'q' ? (Array.isArray(q.opts) ? q.opts : []).slice(0, 4).map((o) => str(o, 120)) : [];
        if (kind === 'q') {
          const correct = Number(q.quiz.correct), secs = Math.min(120, Math.max(5, Math.floor(Number(q.quiz.secs)) || 20));
          if (opts.length < 2 || !Number.isInteger(correct) || correct < 0 || correct >= opts.length) return send(res, 400, { error: 'Bad question.' });
          const cur = quiz.q[id]; // opening the same question again keeps its clock and answers
          if (!cur || cur.correct !== correct || cur.secs !== secs) { quiz.q[id] = { correct, secs, start: 0, ends: 0, revealed: false }; delete quiz.a[id]; }
        }
        active = { id, q: str(q.q, 200), opts, subs: [], multi: false, quiz: kind };
      } else if (q && typeof q === 'object') {
        const opts = (Array.isArray(q.opts) ? q.opts : []).slice(0, 8).map((o) => str(o, 80));
        if (opts.length < 2) return send(res, 400, { error: 'Need options.' });
        const id = str(q.id, 40);
        ensure(id, opts.length, q.multi);
        active = { id, q: str(q.q, 200), opts, subs: (Array.isArray(q.subs) ? q.subs : []).slice(0, 8).map((o) => str(o, 80)), multi: !!q.multi };
      } else active = null;
      save(); broadcast();
      return send(res, 200, { ok: true });
    }
    if (p === '/api/adjust') {
      const id = str(b.id, 40), n = Number(b.n), i = Number(b.i);
      if (!Number.isInteger(n) || n < 2 || n > 8 || !Number.isInteger(i) || i < 0 || i >= n) return send(res, 400, { error: 'Bad input.' });
      const poll = ensure(id, n, polls[id] && polls[id].multi);
      let phones = 0; // votes from phones for this option
      for (const ch of Object.values(poll.voters)) if (ch.includes(i)) phones++;
      if (b.set != null) poll.manual[i] = Math.max(0, Math.floor(Number(b.set)) || 0) - phones; // typed an exact total
      else poll.manual[i] = (poll.manual[i] || 0) + (Number(b.d) > 0 ? 1 : -1);
      poll.manual[i] = Math.max(poll.manual[i], -phones); // total never below zero
      save(); broadcast();
      return send(res, 200, { ok: true });
    }
    if (p === '/api/quiz/start' || p === '/api/quiz/reveal') {
      const id = str(b.id, 40), s = quiz.q[id], now = Date.now();
      if (!s || !active || active.id !== id) return send(res, 409, { error: 'That question is not on screen.' });
      if (p.endsWith('start')) { if (!s.start && !s.revealed) { s.start = now; s.ends = now + s.secs * 1000; } }
      else { // reveal: closes the question if it is still open, and scores it
        if (!s.start) { s.start = now; s.ends = now; } else if (s.ends > now) s.ends = now;
        s.revealed = true;
      }
      save(); broadcast();
      return send(res, 200, { ok: true });
    }
    if (p === '/api/reset') {
      // A deck can pass a poll-id prefix (Session 5 sends "s5-") to clear only its own polls.
      // Without a prefix everything is cleared, exactly as before.
      const prefix = str(b.prefix, 40);
      if (prefix) {
        for (const id of Object.keys(polls)) if (id.startsWith(prefix)) delete polls[id];
        for (const id of Object.keys(quiz.q)) if (id.startsWith(prefix)) { delete quiz.q[id]; delete quiz.a[id]; }
        if (prefix === QUIZ_NS) quiz.p = {}; // practice nicknames go too
        if (active && active.id.startsWith(prefix)) active = null;
      } else { polls = {}; active = null; quiz = { q: {}, a: {}, p: {} }; }
      save(); broadcast();
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'Not found' });
  }

  // static files
  const PAGES = { '/': '/index.html', '/present': '/present2.html', '/present2': '/present2.html' };
  let f = PAGES[p] || p;
  const file = path.normalize(path.join(PUB, f));
  if (!file.startsWith(PUB)) { res.writeHead(403); return res.end(); }
  // The deck and its slide images need the presenter key. Opening /present2?key=... with the right key
  // sets a cookie that lets the slide images load; without it they answer 403.
  const rel = path.relative(PUB, file);
  if (rel === 'present2.html') {
    if (!isKey(url.searchParams.get('key'))) { res.writeHead(403, { 'content-type': 'text/plain' }); return res.end('Presenter key missing or wrong. Open /present2?key=YOUR_KEY'); }
    res.setHeader('set-cookie', `pk=${encodeURIComponent(KEY)}; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=86400`);
  } else if (rel.startsWith('slides' + path.sep)) {
    const m = /(?:^|;\s*)pk=([^;]+)/.exec(req.headers.cookie || '');
    let ck = ''; try { ck = m ? decodeURIComponent(m[1]) : ''; } catch (e) {}
    if (!isKey(ck)) { res.writeHead(403, { 'content-type': 'text/plain' }); return res.end('Forbidden'); }
  }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(data);
  });
});

server.listen(PORT, () => {
  console.log(`Live poll running on http://localhost:${PORT}`);
  console.log(`Presenter deck: http://localhost:${PORT}/present2?key=${KEY}`);
});
