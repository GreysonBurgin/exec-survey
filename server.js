// Chapter exec survey: serves the survey, stores answers, and serves the private results page.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const RESULTS_KEY = process.env.RESULTS_KEY || '';
const PUBLIC = path.join(__dirname, 'public');

const ROLES = {president: 'President', ops: 'Operations', finance: 'Finance', records: 'Records', recruit: 'Recruitment',
  memed: 'Member education', standards: 'Standards', risk: 'Risk', social: 'Social and events', phil: 'Philanthropy',
  acad: 'Academics', mktg: 'Marketing', house: 'Housing', ext: 'External', other: 'Other'};

// ---------- storage ----------
function memoryStore() {
  const responses = new Map(); const contacts = [];
  return {
    async init() {},
    async upsert(r) { const old = responses.get(r.sid); responses.set(r.sid, {...r, created_at: old ? old.created_at : new Date(), completed: (old && old.completed) || r.completed}); },
    async contact(email) { contacts.push({email, created_at: new Date()}); },
    async all() { return [...responses.values()].sort((a, b) => a.created_at - b.created_at); },
    async contacts() { return contacts; },
  };
}
function pgStore(url) {
  const {Pool} = require('pg');
  const pool = new Pool({connectionString: url, ssl: process.env.PGSSL === '1' ? {rejectUnauthorized: false} : undefined, max: 5});
  return {
    async init() {
      await pool.query(`create table if not exists responses (
        sid uuid primary key, created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
        completed boolean not null default false, last_screen text, seconds integer, answers jsonb not null)`);
      // Deliberately no link from a contact to a response: follow-up emails stay separate from answers.
      await pool.query(`create table if not exists contacts (id bigserial primary key, created_at timestamptz not null default now(), email text not null)`);
    },
    async upsert(r) {
      await pool.query(`insert into responses (sid, completed, last_screen, seconds, answers) values ($1,$2,$3,$4,$5)
        on conflict (sid) do update set updated_at = now(), completed = responses.completed or excluded.completed,
        last_screen = excluded.last_screen, seconds = excluded.seconds, answers = excluded.answers`,
        [r.sid, r.completed, r.last_screen, r.seconds, JSON.stringify(r.answers)]);
    },
    async contact(email) { await pool.query('insert into contacts (email) values ($1)', [email]); },
    async all() { return (await pool.query('select * from responses order by created_at')).rows; },
    async contacts() { return (await pool.query('select email, created_at from contacts order by created_at')).rows; },
  };
}
const store = process.env.DATABASE_URL ? pgStore(process.env.DATABASE_URL) : memoryStore();

// ---------- shaping answers into the four tables the results page reads ----------
const str = (v) => (v == null ? '' : String(v).slice(0, 2000));
const list = (v) => (Array.isArray(v) ? v.map(str).filter(Boolean).slice(0, 30) : []);
function shape(rows) {
  const out = {responses: [], tasks: [], edges: [], tools: [], partial: []};
  let n = 0;
  for (const row of rows) {
    const a = row.answers && typeof row.answers === 'object' ? row.answers : {};
    if (!row.completed) { out.partial.push({last_screen: str(row.last_screen), role: ROLES[a.o1] || ''}); continue; }
    const id = 'R' + String(++n).padStart(3, '0');
    const role = a.o1 === 'other' ? 'Other' : ROLES[a.o1] || 'Other';
    const org = str(a.o3);
    out.responses.push({id, role, title: a.o1 === 'other' ? str(a.o1title) : '', org, status: str(a.o2), size: str(a.o4), house: str(a.o4h),
      hours: str(a.g1), busywork: str(a.g2), nationals: Number(a.g6) || 0, learned: list(a.x2).join(' | '), stuck: list(a.g5).join(' | '),
      copy_apps: str(a.g5apps), muted: list(a.c3a).join(' | '), restricted: list(a.c3b).join(' | '), role_answer: str(a.r5),
      story: str(a.r2), late: str(a.x3), seconds: Number(row.seconds) || 0, submitted: new Date(row.updated_at || row.created_at || Date.now()).toISOString()});
    const tasks = a.o1 === 'other' ? [a.ot1, a.ot2, a.ot3].map(str).map((s) => s.trim()).filter(Boolean) : list(a.r1);
    const stars = list(a.star); const trust = a.x1 && typeof a.x1 === 'object' ? a.x1 : {};
    for (const t of tasks) out.tasks.push({id, role, org, task: t, starred: stars.includes(t) ? 1 : 0, trust: str(trust[t])});
    const c2 = a.c2 && typeof a.c2 === 'object' ? a.c2 : {};
    list(a.c1).slice(0, 3).forEach((to, i) => out.edges.push({id, role, org, to, rank: i + 1, need: str(c2[to] && c2[to].need)}));
    const req = list(a.g4);
    for (const t of list(a.g3)) out.tools.push({id, role, org, tool: t, required: req.includes(t) ? 1 : 0});
  }
  return out;
}

// ---------- http ----------
const hits = new Map();
function limited(ip) {
  const now = Date.now(); const h = hits.get(ip);
  if (!h || now > h.reset) { hits.set(ip, {n: 1, reset: now + 60000}); return false; }
  return ++h.n > 120;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (now > v.reset) hits.delete(k); }, 60000).unref();

const HEADERS = {'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; base-uri 'none'; form-action 'none'"};
function send(res, code, body, type) {
  res.writeHead(code, {...HEADERS, 'Content-Type': type || 'application/json; charset=utf-8', 'Cache-Control': 'no-store'});
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 40000) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function keyOk(req) {
  const given = String(req.headers['x-results-key'] || '');
  if (!RESULTS_KEY || given.length !== RESULTS_KEY.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(RESULTS_KEY));
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const page = (name) => fs.readFileSync(path.join(PUBLIC, name));
function asset(res, name, type) { res.writeHead(200, {...HEADERS, 'Content-Type': type, 'Cache-Control': 'public, max-age=86400'}); res.end(page(name)); }

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, page('index.html'), 'text/html; charset=utf-8');
    if (req.method === 'GET' && url.pathname === '/results') return send(res, 200, page('results.html'), 'text/html; charset=utf-8');
    if (req.method === 'GET' && url.pathname === '/og.png') return asset(res, 'og.png', 'image/png');
    if (req.method === 'GET' && (url.pathname === '/favicon.svg' || url.pathname === '/favicon.ico')) return asset(res, 'favicon.svg', 'image/svg+xml');
    if (req.method === 'GET' && url.pathname === '/healthz') return send(res, 200, {ok: true});
    if (req.method === 'POST' && url.pathname === '/api/responses') {
      if (limited(ip)) return send(res, 429, {error: 'Too many requests'});
      const b = await readJson(req);
      if (!b || !UUID.test(String(b.sid)) || !b.answers || typeof b.answers !== 'object' || Array.isArray(b.answers)) return send(res, 400, {error: 'Bad request'});
      delete b.answers.x5; // an email never travels with the answers
      await store.upsert({sid: String(b.sid).toLowerCase(), completed: b.completed === true, last_screen: str(b.last).slice(0, 20),
        seconds: Math.max(0, Math.min(86400, Number(b.seconds) || 0)), answers: b.answers});
      return send(res, 200, {ok: true});
    }
    if (req.method === 'POST' && url.pathname === '/api/contact') {
      if (limited(ip)) return send(res, 429, {error: 'Too many requests'});
      const b = await readJson(req); const email = str(b && b.email).trim();
      if (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res, 400, {error: 'Bad email'});
      await store.contact(email);
      return send(res, 200, {ok: true});
    }
    if (req.method === 'GET' && url.pathname === '/api/data') {
      if (limited(ip)) return send(res, 429, {error: 'Too many requests'});
      if (!keyOk(req)) return send(res, 401, {error: 'Wrong or missing key'});
      const data = shape(await store.all());
      data.contacts = (await store.contacts()).map((c) => ({email: c.email, added: new Date(c.created_at).toISOString()}));
      return send(res, 200, data);
    }
    send(res, 404, {error: 'Not found'});
  } catch (e) {
    console.error(e && e.message);
    if (!res.headersSent) send(res, 400, {error: 'Bad request'});
  }
});

store.init().then(() => server.listen(PORT, () => console.log('listening on ' + PORT)))
  .catch((e) => { console.error('Could not start: ' + (e && e.message)); process.exit(1); });
