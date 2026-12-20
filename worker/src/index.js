// Cloudflare Worker version of server.js: the same API, the same pages, no laptop needed.
// Static pages come from ../public (Workers static assets; /present2 serves present2.html). /events and /api/* go to one
// Durable Object ("PollRoom"), which holds the votes and pushes live updates over SSE.
// The presenter key is a Worker secret: wrangler secret put PRESENTER_KEY

const QUIZ_NS = 's5-';

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p === '/events' || p.startsWith('/api/')) {
      return env.POLL.get(env.POLL.idFromName('main')).fetch(req);
    }
    // The deck and its slide images need the presenter key: /present2?key=... sets a cookie the images check.
    const K = env.PRESENTER_KEY || '';
    const eq = (k) => { if (typeof k !== 'string' || !K || k.length !== K.length) return false; let d = 0; for (let i = 0; i < k.length; i++) d |= k.charCodeAt(i) ^ K.charCodeAt(i); return d === 0; };
    const deny = (t) => new Response(t, { status: 403, headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } });
    if (p.startsWith('/present')) {
      if (!eq(url.searchParams.get('key'))) return deny('Presenter key missing or wrong. Open /present2?key=YOUR_KEY');
      const r = await env.ASSETS.fetch(req);
      const out = new Response(r.body, r);
      out.headers.set('set-cookie', `pk=${encodeURIComponent(K)}; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=86400`);
      out.headers.set('cache-control', 'no-store');
      return out;
    }
    if (p.startsWith('/slides/')) {
      const m = /(?:^|;\s*)pk=([^;]+)/.exec(req.headers.get('cookie') || '');
      let ck = ''; try { ck = m ? decodeURIComponent(m[1]) : ''; } catch (e) {}
      if (!eq(ck)) return deny('Forbidden');
    }
    return env.ASSETS.fetch(req);
  }
};

const enc = new TextEncoder();
const json = (code, obj) => new Response(JSON.stringify(obj), { status: code, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const str = (v, max) => String(v == null ? '' : v).slice(0, max);
const voterId = (v) => { v = str(v, 64); return /^[A-Za-z0-9-]{8,64}$/.test(v) ? v : ''; };
async function body(req) { try { const t = await req.text(); return t.length > 20000 ? {} : JSON.parse(t || '{}'); } catch (e) { return {}; } }

export class PollRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.KEY = env.PRESENTER_KEY || '';
    this.polls = {}; this.active = null; this.quiz = { q: {}, a: {}, p: {} };
    this.audience = new Set(); this.presenters = new Set();
    this.bT = null; this.sT = null; this.pingT = null;
    ctx.blockConcurrencyWhile(async () => {
      const s = await ctx.storage.get('state');
      if (s && typeof s === 'object') {
        this.polls = s.polls || {}; this.active = s.active || null;
        if (s.quiz && typeof s.quiz === 'object') this.quiz = Object.assign(this.quiz, s.quiz);
      }
    });
  }

  isKey(k) {
    if (typeof k !== 'string' || !this.KEY || k.length !== this.KEY.length) return false;
    let d = 0; for (let i = 0; i < k.length; i++) d |= k.charCodeAt(i) ^ this.KEY.charCodeAt(i);
    return d === 0;
  }
  save() {
    clearTimeout(this.sT);
    this.sT = setTimeout(() => { this.ctx.storage.put('state', { polls: this.polls, active: this.active, quiz: this.quiz }); }, 300);
  }

  counts(id) {
    const p = this.polls[id]; if (!p) return [];
    const c = Array(p.n).fill(0);
    for (const ch of Object.values(p.voters)) for (const i of ch) if (i >= 0 && i < p.n) c[i]++;
    return c.map((v, i) => Math.max(0, v + (p.manual[i] || 0)));
  }
  snapshot() {
    const all = {};
    for (const id of Object.keys(this.polls)) all[id] = this.counts(id);
    return { active: this.publicActive(), counts: all, aud: this.audience.size, quiz: this.quizInfo() };
  }
  ensure(id, n, multi) {
    if (!this.polls[id] || this.polls[id].n !== n) this.polls[id] = { n, multi: !!multi, voters: {}, manual: Array(n).fill(0) };
    this.polls[id].multi = !!multi;
    return this.polls[id];
  }

  // ---- quiz helpers (same scoring as server.js) ----
  qPoints(id, voter) {
    const s = this.quiz.q[id], a = (this.quiz.a[id] || {})[voter];
    if (!s || !s.revealed || !a || a.c !== s.correct) return 0;
    return Math.round(1000 * (1 - Math.min(1, a.ms / (s.secs * 1000)) / 2));
  }
  leaderboard() {
    const rows = Object.entries(this.quiz.p).map(([v, p]) => {
      let score = 0;
      for (const id of Object.keys(this.quiz.q)) score += this.qPoints(id, v);
      return { v, name: p.name, score };
    });
    rows.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    rows.forEach((r) => { r.rank = 1 + rows.findIndex((x) => x.score === r.score); });
    return rows;
  }
  publicActive() {
    const active = this.active;
    if (!active || !active.quiz) return active;
    const a = { id: active.id, q: active.q, opts: active.opts, kind: active.quiz };
    const s = this.quiz.q[active.id];
    if (active.quiz === 'q' && s) {
      a.secs = s.secs; a.start = s.start; a.ends = s.ends; a.revealed = !!s.revealed;
      if (s.revealed) a.correct = s.correct;
    }
    return a;
  }
  quizInfo() {
    const board = this.leaderboard();
    const info = {
      n: board.length,
      names: Object.values(this.quiz.p).sort((a, b) => a.t - b.t).slice(-40).map((p) => p.name),
      top: board.slice(0, 5).map((r) => ({ name: r.name, score: r.score, rank: r.rank }))
    };
    if (this.active && this.active.quiz === 'q') {
      const a = this.quiz.a[this.active.id] || {};
      info.dist = Array(this.active.opts.length).fill(0);
      for (const x of Object.values(a)) if (x.c >= 0 && x.c < info.dist.length) info.dist[x.c]++;
      info.answered = Object.keys(a).length;
    }
    return info;
  }

  // ---- server-sent events ----
  // A write fails once the phone has gone; drop it and update the phone count.
  write(w, text, set) { w.write(enc.encode(text)).catch(() => { if (set.delete(w) && set === this.audience) this.broadcast(); }); }
  broadcast() {
    clearTimeout(this.bT);
    this.bT = setTimeout(() => {
      const full = 'data: ' + JSON.stringify(Object.assign(this.snapshot(), { t: Date.now() })) + '\n\n';
      const lite = 'data: ' + JSON.stringify({ active: this.publicActive(), t: Date.now() }) + '\n\n';
      for (const w of this.presenters) this.write(w, full, this.presenters);
      for (const w of this.audience) this.write(w, lite, this.audience);
    }, 100);
  }
  ensurePing() {
    if (this.pingT) return;
    this.pingT = setInterval(() => {
      for (const w of this.presenters) this.write(w, ': ping\n\n', this.presenters);
      for (const w of this.audience) this.write(w, ': ping\n\n', this.audience);
      if (!this.presenters.size && !this.audience.size) { clearInterval(this.pingT); this.pingT = null; }
    }, 10000);
  }
  events(req, url) {
    const isP = this.isKey(url.searchParams.get('key') || '');
    const set = isP ? this.presenters : this.audience;
    const { readable, writable } = new TransformStream();
    const w = writable.getWriter();
    set.add(w);
    this.write(w, 'retry: 2000\n\n', set);
    this.write(w, 'data: ' + JSON.stringify(isP ? Object.assign(this.snapshot(), { t: Date.now() }) : { active: this.publicActive(), t: Date.now() }) + '\n\n', set);
    req.signal.addEventListener('abort', () => { set.delete(w); w.close().catch(() => {}); if (!isP) this.broadcast(); });
    if (!isP) this.broadcast();
    this.ensurePing();
    return new Response(readable, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' } });
  }

  async fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p === '/events') return this.events(req, url);

    if (req.method === 'POST' && p === '/api/vote') {
      const b = await body(req);
      const voter = str(b.voter, 64), active = this.active;
      if (!active || active.quiz || b.id !== active.id || !voter) return json(409, { error: 'This question is closed.' });
      const poll = this.polls[active.id];
      let ch = Array.isArray(b.choices) ? [...new Set(b.choices.map(Number))].filter((i) => Number.isInteger(i) && i >= 0 && i < poll.n) : [];
      if (!poll.multi) ch = ch.slice(0, 1);
      if (ch.length) poll.voters[voter] = ch; else delete poll.voters[voter];
      this.save(); this.broadcast();
      return json(200, { ok: true });
    }

    // ---- quiz: phone side (no key) ----
    if (req.method === 'POST' && p === '/api/quiz/join') {
      const b = await body(req);
      const voter = voterId(b.voter);
      const name = Array.from(str(b.name, 60).replace(/[\u0000-\u001f<>&"]/g, '').replace(/\s+/g, ' ').trim()).slice(0, 16).join('');
      if (!voter || Array.from(name).length < 2) return json(400, { error: 'Pick a nickname with at least 2 letters.' });
      const taken = Object.entries(this.quiz.p).some(([v, x]) => v !== voter && x.name.toLowerCase() === name.toLowerCase());
      if (taken) return json(409, { error: 'Someone already has that nickname. Try another.' });
      if (!this.quiz.p[voter] && Object.keys(this.quiz.p).length >= 500) return json(409, { error: 'The quiz is full.' });
      this.quiz.p[voter] = { name, t: (this.quiz.p[voter] && this.quiz.p[voter].t) || Date.now() };
      this.save(); this.broadcast();
      return json(200, { ok: true, name });
    }
    if (req.method === 'POST' && p === '/api/answer') {
      const b = await body(req);
      const voter = voterId(b.voter), id = str(b.id, 40), c = Number(b.c), s = this.quiz.q[id], active = this.active;
      if (!voter || !this.quiz.p[voter]) return json(403, { error: 'Pick a nickname first.' });
      if (!active || active.quiz !== 'q' || active.id !== id || !s) return json(409, { error: 'This question is closed.' });
      const now = Date.now();
      if (!s.start || s.revealed || now > s.ends + 1000) return json(409, { error: 'Time’s up.' });
      if (!Number.isInteger(c) || c < 0 || c >= active.opts.length) return json(400, { error: 'Bad answer.' });
      const a = this.quiz.a[id] || (this.quiz.a[id] = {});
      if (!a[voter]) a[voter] = { c, ms: Math.max(0, Math.min(now - s.start, s.secs * 1000)) };
      this.save(); this.broadcast();
      return json(200, { ok: true, c: a[voter].c });
    }
    if (req.method === 'GET' && p === '/api/quiz/me') {
      const voter = voterId(url.searchParams.get('voter')), id = str(url.searchParams.get('id'), 40);
      const pl = this.quiz.p[voter];
      if (!pl) return json(200, { joined: false });
      const board = this.leaderboard(), me = board.find((r) => r.v === voter);
      const a = (this.quiz.a[id] || {})[voter];
      return json(200, { joined: true, name: pl.name, score: me.score, rank: me.rank, n: board.length, answer: a ? a.c : null, pts: this.qPoints(id, voter) });
    }

    if (req.method === 'POST' && p.startsWith('/api/')) {
      const b = await body(req);
      if (!this.isKey(b.key)) return json(403, { error: 'Presenter key missing or wrong.' });
      if (p === '/api/check') return json(200, { ok: true });
      if (p === '/api/activate') {
        const q = b.poll;
        if (q && typeof q === 'object' && q.quiz && typeof q.quiz === 'object') {
          const kind = q.quiz.kind, id = str(q.id, 40);
          if (!['lobby', 'q', 'board'].includes(kind)) return json(400, { error: 'Bad quiz slide.' });
          const opts = kind === 'q' ? (Array.isArray(q.opts) ? q.opts : []).slice(0, 4).map((o) => str(o, 120)) : [];
          if (kind === 'q') {
            const correct = Number(q.quiz.correct), secs = Math.min(120, Math.max(5, Math.floor(Number(q.quiz.secs)) || 20));
            if (opts.length < 2 || !Number.isInteger(correct) || correct < 0 || correct >= opts.length) return json(400, { error: 'Bad question.' });
            const cur = this.quiz.q[id];
            if (!cur || cur.correct !== correct || cur.secs !== secs) { this.quiz.q[id] = { correct, secs, start: 0, ends: 0, revealed: false }; delete this.quiz.a[id]; }
          }
          this.active = { id, q: str(q.q, 200), opts, subs: [], multi: false, quiz: kind };
        } else if (q && typeof q === 'object') {
          const opts = (Array.isArray(q.opts) ? q.opts : []).slice(0, 8).map((o) => str(o, 80));
          if (opts.length < 2) return json(400, { error: 'Need options.' });
          const id = str(q.id, 40);
          this.ensure(id, opts.length, q.multi);
          this.active = { id, q: str(q.q, 200), opts, subs: (Array.isArray(q.subs) ? q.subs : []).slice(0, 8).map((o) => str(o, 80)), multi: !!q.multi };
        } else this.active = null;
        this.save(); this.broadcast();
        return json(200, { ok: true });
      }
      if (p === '/api/adjust') {
        const id = str(b.id, 40), n = Number(b.n), i = Number(b.i);
        if (!Number.isInteger(n) || n < 2 || n > 8 || !Number.isInteger(i) || i < 0 || i >= n) return json(400, { error: 'Bad input.' });
        const poll = this.ensure(id, n, this.polls[id] && this.polls[id].multi);
        let phones = 0;
        for (const ch of Object.values(poll.voters)) if (ch.includes(i)) phones++;
        if (b.set != null) poll.manual[i] = Math.max(0, Math.floor(Number(b.set)) || 0) - phones;
        else poll.manual[i] = (poll.manual[i] || 0) + (Number(b.d) > 0 ? 1 : -1);
        poll.manual[i] = Math.max(poll.manual[i], -phones);
        this.save(); this.broadcast();
        return json(200, { ok: true });
      }
      if (p === '/api/quiz/start' || p === '/api/quiz/reveal') {
        const id = str(b.id, 40), s = this.quiz.q[id], now = Date.now();
        if (!s || !this.active || this.active.id !== id) return json(409, { error: 'That question is not on screen.' });
        if (p.endsWith('start')) { if (!s.start && !s.revealed) { s.start = now; s.ends = now + s.secs * 1000; } }
        else {
          if (!s.start) { s.start = now; s.ends = now; } else if (s.ends > now) s.ends = now;
          s.revealed = true;
        }
        this.save(); this.broadcast();
        return json(200, { ok: true });
      }
      if (p === '/api/reset') {
        const prefix = str(b.prefix, 40);
        if (prefix) {
          for (const id of Object.keys(this.polls)) if (id.startsWith(prefix)) delete this.polls[id];
          for (const id of Object.keys(this.quiz.q)) if (id.startsWith(prefix)) { delete this.quiz.q[id]; delete this.quiz.a[id]; }
          if (prefix === QUIZ_NS) this.quiz.p = {};
          if (this.active && this.active.id.startsWith(prefix)) this.active = null;
        } else { this.polls = {}; this.active = null; this.quiz = { q: {}, a: {}, p: {} }; }
        this.save(); this.broadcast();
        return json(200, { ok: true });
      }
      return json(404, { error: 'Not found' });
    }
    return json(404, { error: 'Not found' });
  }
}
