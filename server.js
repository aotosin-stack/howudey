'use strict';
// HowUDey web server. No outside packages: only Node.js 22 or newer.
const http = require('node:http'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), { promisify } = require('node:util');
const V = require('./lib/views'), openDb = require('./lib/db');
const E = process.env, PROD = E.NODE_ENV === 'production', HOPS = E.TRUST_PROXY === undefined ? (PROD ? 1 : 0) : Number(E.TRUST_PROXY);
// On hosts behind Cloudflare, such as Render, this header holds the real visitor address. Leave it unset anywhere else.
const IPH = (E.CLIENT_IP_HEADER || '').toLowerCase();
const DATA = E.DATA_DIR || path.join(__dirname, 'data'), PUB = path.join(__dirname, 'public');
const db = openDb(DATA), scrypt = promisify(crypto.scrypt);
const HOUR = 36e5, DAY = 24 * HOUR, now = Date.now;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex'), token = () => crypto.randomBytes(32).toString('base64url');
const lagosDay = (t = now()) => new Date(t).toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });

async function hash(p) { const s = crypto.randomBytes(16); return s.toString('hex') + ':' + (await scrypt(p, s, 64, { N: 32768, r: 8, p: 1, maxmem: 64 << 20 })).toString('hex'); }
const DUMMY = '00'.repeat(16) + ':' + '00'.repeat(64);
async function check(p, h) { const [s, k] = (h || DUMMY).split(':'); const a = await scrypt(p, Buffer.from(s, 'hex'), 64, { N: 32768, r: 8, p: 1, maxmem: 64 << 20 }); return crypto.timingSafeEqual(a, Buffer.from(k, 'hex')) && !!h; }

class Stop extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const hits = new Map();
// Many Nigerian mobile users share one IP address, so per-IP limits are deliberately loose.
function limit(key, max, ms) { const t = now(); let h = hits.get(key); if (!h || h.until < t) hits.set(key, (h = { n: 0, until: t + ms })); if (++h.n > max) throw new Stop(429, 'Small small. You are doing that too fast. Try again later.'); }

const F = 't.id,t.user_id,t.cat,t.title,t.body,t.poll,t.hidden,t.created,u.name,(SELECT count(*) FROM votes WHERE kind=\'topic\' AND target=t.id) votes,(SELECT count(*) FROM comments WHERE topic_id=t.id AND hidden=0) replies,EXISTS(SELECT 1 FROM votes WHERE kind=\'topic\' AND target=t.id AND user_id=?) mine';
const uid = (c) => c.user ? c.user.id : 0;
const has = (cols) => '(' + cols.map((x) => `instr(lower(${x}),?)>0`).join(' OR ') + ')';
function topics(c, { cat = '', q = '', sort = 'hot', n = 20, p = 1 }) {
  const a = [uid(c)]; let w = 't.hidden=0';
  if (cat) { w += ' AND t.cat=?'; a.push(cat); }
  if (q) { w += ' AND ' + has(['t.title', 't.body']); a.push(q.toLowerCase(), q.toLowerCase()); }
  const rows = `SELECT ${F} FROM topics t JOIN users u ON u.id=t.user_id WHERE ${w}`, by = sort === 'new' ? 'created DESC' : '(votes+2*replies+1.0)/(1+(?-created)/172800000.0) DESC';
  if (sort !== 'new') a.push(now());
  return db.all(`SELECT * FROM (${rows}) ORDER BY ${by},id DESC LIMIT ? OFFSET ?`, ...a, n + 1, (p - 1) * n);
}
function jobList({ q = '', place = '', n = 20, p = 1 }) {
  const a = [now()]; let w = "status='live' AND expires>?";
  if (place) { w += ' AND place=?'; a.push(place); }
  if (q) { const x = q.toLowerCase(); w += ' AND ' + has(['title', 'company', 'about', 'need']); a.push(x, x, x, x); }
  return db.all(`SELECT * FROM jobs WHERE ${w} ORDER BY created DESC,id DESC LIMIT ? OFFSET ?`, ...a, n + 1, (p - 1) * n);
}
function moodData(c) {
  const day = lagosDay(), counts = V.MOODS.map(() => 0);
  for (const r of db.all('SELECT mood,count(*) n FROM moods WHERE day=? GROUP BY mood', day)) counts[r.mood] = r.n;
  const me = c.cookies.hud_v && db.get('SELECT mood FROM moods WHERE day=? AND visitor=?', day, sha(c.cookies.hud_v));
  return { counts, total: counts.reduce((a, b) => a + b, 0), mine: me ? me.mood : null };
}

const str = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, max);
const need = (v, min, max, what) => { const s = str(v, max + 1); if (s.length < min) throw new Stop(422, `${what} is too short.`); if (s.length > max) throw new Stop(422, `${what} is too long.`); return s; };
const pick = (v, list, what) => { if (!list.includes(v)) throw new Stop(422, `Choose a ${what} from the list.`); return v; };
const id = (v) => { const n = Number(v); if (!Number.isSafeInteger(n) || n < 1) throw new Stop(404, 'That page no dey.'); return n; };
const local = (v) => typeof v === 'string' && /^\/(?![/\\])[^\s\\]*$/.test(v) ? v : '/';
const mail = (v) => { const s = str(v, 200).toLowerCase(); if (!/^[^\s@<>"',;:?&]+@[^\s@<>"',;:?&]+\.[^\s@<>"',;:?&]+$/.test(s)) throw new Stop(422, 'Check the email address.'); return s; };
const pageNo = (c) => Math.min(500, Math.max(1, parseInt(c.url.searchParams.get('p'), 10) || 1));
const adminMail = str(E.ADMIN_EMAIL, 200).toLowerCase();

function cookie(c, name, val, age) { c.set.push(`${name}=${val}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${PROD ? '; Secure' : ''}`); }
function signIn(c, userId) { const t = token(); db.run('INSERT INTO sessions VALUES(?,?,?)', sha(t), userId, now() + 30 * DAY); cookie(c, 'hud_s', t, 30 * 86400); }
const go = (c, to) => { c.redirect = to; };
const member = (c) => { if (!c.user) { const f = c.form?.id; throw Object.assign(new Stop(401, ''), { next: c.method === 'GET' ? c.url.pathname + c.url.search : c.form?.back ? local(c.form.back) : (c.path === '/comment' || c.path === '/poll') && /^\d+$/.test(f) ? '/t/' + f : c.path === '/save' && /^\d+$/.test(f) ? '/jobs/' + f : '/' }); } return c.user; };
const boss = (c) => { if (member(c).role !== 'admin') throw new Stop(404, 'That page no dey.'); };
const KIND = { topic: 'topics', comment: 'comments', job: 'jobs' };
const target = (f, kinds) => { const k = pick(f.kind, kinds, 'type'), i = id(f.id), x = db.get(`SELECT * FROM ${KIND[k]} WHERE id=?`, i); if (!x) throw new Stop(404, 'That post no dey again.'); return [k, i, x]; };
const visible = (c, k, x) => { if (k === 'job' ? x.status !== 'live' : x.hidden || (k === 'comment' && db.get('SELECT hidden FROM topics WHERE id=?', x.topic_id).hidden)) throw new Stop(404, 'That post no dey again.'); };
function drop(k, i) {
  db.tx(() => {
    if (k === 'topic') for (const x of db.all('SELECT id FROM comments WHERE topic_id=?', i)) { db.run("DELETE FROM votes WHERE kind='comment' AND target=?", x.id); db.run("DELETE FROM reports WHERE kind='comment' AND target=?", x.id); }
    db.run('DELETE FROM votes WHERE kind=? AND target=?', k, i); db.run('DELETE FROM reports WHERE kind=? AND target=?', k, i); db.run(`DELETE FROM ${KIND[k]} WHERE id=?`, i);
  });
}
function topicPage(c, i, error, draft) {
  const t = db.get(`SELECT ${F} FROM topics t JOIN users u ON u.id=t.user_id WHERE t.id=?`, uid(c), i);
  if (!t || (t.hidden && c.user?.role !== 'admin' && t.user_id !== uid(c))) throw new Stop(404, 'That gist no dey again.');
  const comments = db.all("SELECT x.*,u.name,(SELECT count(*) FROM votes WHERE kind='comment' AND target=x.id) votes,EXISTS(SELECT 1 FROM votes WHERE kind='comment' AND target=x.id AND user_id=?) mine FROM comments x JOIN users u ON u.id=x.user_id WHERE x.topic_id=? AND (x.hidden=0 OR ?=1 OR x.user_id=?) ORDER BY x.id LIMIT 500", uid(c), i, c.user?.role === 'admin' ? 1 : 0, uid(c));
  let poll = null;
  if (t.poll) { const o = JSON.parse(t.poll); poll = { opts: o, counts: o.map(() => 0), mine: db.get('SELECT opt FROM pollvotes WHERE topic_id=? AND user_id=?', i, uid(c))?.opt }; for (const r of db.all('SELECT opt,count(*) n FROM pollvotes WHERE topic_id=? GROUP BY opt', i)) poll.counts[r.opt] = r.n; }
  return V.topic(c, { t, comments, poll, error, draft });
}
const me = (c, x = {}) => V.account(c, { ...x, saved: db.all("SELECT j.* FROM saves s JOIN jobs j ON j.id=s.job_id WHERE s.user_id=? AND j.status='live' ORDER BY j.id DESC", c.user.id), jobs: db.all('SELECT * FROM jobs WHERE user_id=? ORDER BY id DESC LIMIT 50', c.user.id), topics: db.all('SELECT id,title FROM topics WHERE user_id=? ORDER BY id DESC LIMIT 50', c.user.id) });
// Shows the form again with what the person typed when something is wrong.
const again = (c, view, fn) => { const bad = (e) => { if (!(e instanceof Stop) || ![422, 429].includes(e.code)) throw e; c.status = e.code; return view(e.message); }; try { const r = fn(); return r instanceof Promise ? r.catch(bad) : r; } catch (e) { return bad(e); } };

const GET = {
  '/': (c) => { const hot = topics(c, { n: 5 }); return V.home(c, { hot: hot.slice(0, 4), lead: hot[0], mood: moodData(c), jobs: jobList({ n: 3 }).slice(0, 3), stories: db.all('SELECT * FROM stories ORDER BY id DESC LIMIT 4') }); },
  '/community': (c) => { const s = c.url.searchParams, cat = V.CATS[s.get('c')] ? s.get('c') : '', q = str(s.get('q'), 80), sort = s.get('s') === 'new' ? 'new' : 'hot', p = pageNo(c), r = topics(c, { cat, q, sort, p }); return V.community(c, { cat, q, sort, p, topics: r.slice(0, 20), more: r.length > 20 }); },
  '/new': (c) => { member(c); return V.newTopic(c, { cat: c.url.searchParams.get('c') }); },
  '/jobs': (c) => { const s = c.url.searchParams, q = str(s.get('q'), 80), place = V.PLACES.includes(s.get('place')) ? s.get('place') : '', p = pageNo(c), r = jobList({ q, place, p }); return V.jobs(c, { q, place, p, jobs: r.slice(0, 20), more: r.length > 20 }); },
  '/jobs/new': (c) => { member(c); return V.newJob(c); },
  '/stories': (c) => V.stories(c, db.all('SELECT * FROM stories ORDER BY id DESC LIMIT 60')),
  '/search': (c) => { const q = str(c.url.searchParams.get('q'), 80); return V.search(c, { q, topics: q ? topics(c, { q }).slice(0, 20) : [], jobs: q ? jobList({ q }).slice(0, 20) : [] }); },
  '/join': (c) => c.user ? go(c, '/account') : V.auth(c, 'join', { next: local(c.url.searchParams.get('next')) }),
  '/login': (c) => c.user ? go(c, '/account') : V.auth(c, 'login', { next: local(c.url.searchParams.get('next')) }),
  '/account': (c) => { member(c); return me(c); },
  '/reset': (c) => V.reset(c, str(c.url.searchParams.get('t'), 100)),
  '/rules': V.rules, '/privacy': V.privacy, '/terms': V.terms,
  '/admin': (c) => { boss(c); return adminPage(c); },
  '/robots.txt': (c) => { c.type = 'text/plain; charset=utf-8'; return `User-agent: *\nDisallow: /admin\nDisallow: /account\nDisallow: /search\nSitemap: ${c.site}/sitemap.xml\n`; },
  '/sitemap.xml': (c) => { c.type = 'application/xml'; const u = ['/', '/community', '/jobs', '/stories', '/rules', ...db.all('SELECT id FROM topics WHERE hidden=0 ORDER BY id DESC LIMIT 5000').map((t) => '/t/' + t.id), ...db.all("SELECT id FROM jobs WHERE status='live' AND expires>? LIMIT 5000", now()).map((t) => '/jobs/' + t.id), ...db.all('SELECT id FROM stories LIMIT 5000').map((t) => '/stories/' + t.id)]; return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${u.map((x) => `<url><loc>${c.site}${x}</loc></url>`).join('')}</urlset>`; },
  '/health': (c) => { db.get('SELECT 1'); c.type = 'text/plain'; return 'ok'; }
};
function adminPage(c, msg) {
  const n = (s, ...a) => db.get('SELECT count(*) n FROM ' + s, ...a).n, m = str(c.url.searchParams.get('m'), 100);
  const reports = db.all('SELECT kind,target,count(*) n FROM reports WHERE done=0 GROUP BY kind,target ORDER BY n DESC LIMIT 100').map((r) => { const x = db.get(`SELECT x.*,u.name uname,u.id uid FROM ${KIND[r.kind]} x JOIN users u ON u.id=x.user_id WHERE x.id=?`, r.target); return x && { ...r, uid: x.uid, name: x.uname, hidden: r.kind === 'job' ? x.status !== 'live' : x.hidden, text: (r.kind === 'comment' ? x.body : x.title).slice(0, 300), link: r.kind === 'comment' ? `/t/${x.topic_id}#c${x.id}` : r.kind === 'job' ? '/jobs/' + x.id : '/t/' + x.id }; }).filter(Boolean);
  return V.admin(c, { msg, m, members: m ? db.all(`SELECT * FROM users WHERE email IS NOT NULL AND ${has(['name', 'email'])} LIMIT 20`, m.toLowerCase(), m.toLowerCase()) : [], reports,
    n: { users: n('users WHERE email IS NOT NULL'), topics: n('topics'), comments: n('comments'), jobs: n("jobs WHERE status='live' AND expires>?", now()), moods: n('moods WHERE day=?', lagosDay()), subs: n('subscribers') },
    pending: db.all("SELECT j.*,u.name,u.email FROM jobs j JOIN users u ON u.id=j.user_id WHERE status='pending' ORDER BY j.id LIMIT 100"), stories: db.all('SELECT id,title FROM stories ORDER BY id DESC LIMIT 30') });
}

const POST = {
  '/mood': (c, f) => {
    const m = Number(f.mood); if (!/^\d$/.test(f.mood) || !V.MOODS[m]) throw new Stop(422, 'Choose one mood.');
    limit('mood:' + c.ip, 600, HOUR);
    let v = c.cookies.hud_v; if (!/^[\w-]{43}$/.test(v || '')) { v = token(); cookie(c, 'hud_v', v, 365 * 86400); }
    db.run('INSERT INTO moods VALUES(?,?,?) ON CONFLICT DO UPDATE SET mood=excluded.mood', lagosDay(), sha(v), m); go(c, '/#mood');
  },
  '/join': (c, f) => again(c, (e) => V.auth(c, 'join', { ...f, next: local(f.next) }, e), async () => {
    const name = need(f.name, 2, 24, 'Name'), email = mail(f.email), pw = String(f.password || '');
    if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._'-]*$/u.test(name)) throw new Stop(422, 'Use only letters, numbers, spaces, dots and dashes in your name.');
    if (/how\s*u\s*dey|howudey|admin|moderator|former member/i.test(name)) throw new Stop(422, 'That name is reserved. Choose another.');
    if (pw.length < 10 || pw.length > 200) throw new Stop(422, 'Use a password of 10 characters or more.');
    if (f.ok !== '1') throw new Stop(422, 'Please confirm your age and accept the terms.');
    limit('join:' + c.ip, 60, HOUR);
    const h = await hash(pw);
    if (email === adminMail || db.get('SELECT 1 FROM users WHERE email=?', email)) throw new Stop(422, 'That email already has an account. Sign in instead.');
    if (db.get('SELECT 1 FROM users WHERE name=?', name)) throw new Stop(422, 'Somebody has that name already. Choose another.');
    signIn(c, db.run('INSERT INTO users(email,name,pass,created) VALUES(?,?,?,?)', email, name, h, now()).lastInsertRowid); go(c, local(f.next));
  }),
  '/login': (c, f) => again(c, (e) => V.auth(c, 'login', { email: f.email, next: local(f.next) }, e), async () => {
    const email = mail(f.email); limit('login:' + c.ip, 200, HOUR / 4); limit('login:' + email, 10, HOUR / 4);
    const u = db.get('SELECT * FROM users WHERE email=?', email), ok = await check(String(f.password || '').slice(0, 200), u?.pass);
    if (!ok) throw new Stop(422, 'Email or password is not correct.');
    if (u.banned) throw new Stop(422, 'This account is suspended.');
    hits.delete('login:' + email); signIn(c, u.id); go(c, local(f.next));
  }),
  '/logout': (c) => { if (c.cookies.hud_s) db.run('DELETE FROM sessions WHERE token=?', sha(c.cookies.hud_s)); cookie(c, 'hud_s', '', 0); go(c, '/'); },
  '/password': async (c, f) => {
    member(c); limit('pw:' + c.user.id, 10, HOUR);
    if (!await check(String(f.old || ''), c.user.pass)) { c.status = 422; return me(c, { error: 'Current password is not correct.' }); }
    const p = String(f.password || ''); if (p.length < 10 || p.length > 200) { c.status = 422; return me(c, { error: 'Use a password of 10 characters or more.' }); }
    db.run('UPDATE users SET pass=? WHERE id=?', await hash(p), c.user.id); db.run('DELETE FROM sessions WHERE user_id=?', c.user.id); db.run('DELETE FROM resets WHERE user_id=?', c.user.id); signIn(c, c.user.id); return me(c, { msg: 'Password changed. Other devices are signed out.' });
  },
  '/reset': async (c, f) => {
    limit('reset:' + c.ip, 60, HOUR); const t = sha(String(f.token || '')), p = String(f.password || '');
    if (p.length < 10 || p.length > 200) { c.status = 422; return V.reset(c, str(f.token, 100), 'Use a password of 10 characters or more.'); }
    const h = await hash(p), r = db.get('SELECT user_id FROM resets WHERE token=? AND expires>?', t, now()); if (!r) throw new Stop(422, 'That link has expired. Ask for a new one.');
    db.tx(() => { db.run('UPDATE users SET pass=? WHERE id=?', h, r.user_id); db.run('DELETE FROM resets WHERE user_id=?', r.user_id); db.run('DELETE FROM sessions WHERE user_id=?', r.user_id); });
    return V.note(c, 'Password saved', 'You can sign in with it now.', ['/login', 'Sign in']);
  },
  '/account/delete': async (c, f) => {
    member(c); limit('pw:' + c.user.id, 10, HOUR);
    if (c.user.role === 'admin') { c.status = 422; return me(c, { error: 'The admin account cannot be deleted here.' }); }
    if (!await check(String(f.password || ''), c.user.pass)) { c.status = 422; return me(c, { error: 'Password is not correct.' }); }
    const u = c.user.id;
    db.tx(() => { for (const j of db.all('SELECT id FROM jobs WHERE user_id=?', u)) db.run("DELETE FROM reports WHERE kind='job' AND target=?", j.id); for (const t of ['jobs', 'saves', 'votes', 'pollvotes', 'reports', 'sessions', 'resets']) db.run(`DELETE FROM ${t} WHERE user_id=?`, u); db.run('DELETE FROM subscribers WHERE email=?', c.user.email); db.run("UPDATE users SET email=NULL,pass=NULL,name='Former member '||id WHERE id=?", u); });
    cookie(c, 'hud_s', '', 0); c.user = null; return V.note(c, 'Account deleted', 'Go well. You can come back any time.', ['/', 'Go home']);
  },
  '/new': (c, f) => { member(c); return again(c, (e) => V.newTopic(c, f, e), () => {
    const title = need(f.title, 8, 120, 'The topic').replace(/\n/g, ' '), body = need(f.body, 2, 5000, 'The text'), cat = pick(f.cat, Object.keys(V.CATS), 'topic area');
    const o = [...new Set(str(f.poll, 400).split('\n').map((x) => x.trim()).filter(Boolean))]; if (o.length && (o.length < 2 || o.length > 4 || o.some((x) => x.length > 60))) throw new Stop(422, 'A quick vote needs 2 to 4 different answers, each under 60 characters.');
    limit('topic:' + c.user.id, 8, HOUR);
    go(c, '/t/' + db.run('INSERT INTO topics(user_id,cat,title,body,poll,created) VALUES(?,?,?,?,?,?)', c.user.id, cat, title, body, o.length ? JSON.stringify(o) : null, now()).lastInsertRowid);
  }); },
  '/comment': (c, f) => { member(c); const i = id(f.id); return again(c, (e) => topicPage(c, i, e, f.body), () => {
    const t = db.get('SELECT hidden FROM topics WHERE id=?', i); if (!t || t.hidden) throw new Stop(404, 'That gist no dey again.');
    const body = need(f.body, 2, 2000, 'Your comment'); limit('comment:' + c.user.id, 40, HOUR);
    go(c, `/t/${i}#c${db.run('INSERT INTO comments(topic_id,user_id,body,created) VALUES(?,?,?,?)', i, c.user.id, body, now()).lastInsertRowid}`);
  }); },
  '/vote': (c, f) => { member(c); const [k, i, x] = target(f, ['topic', 'comment']); visible(c, k, x); limit('vote:' + c.user.id, 300, HOUR); if (!db.run('DELETE FROM votes WHERE kind=? AND target=? AND user_id=?', k, i, c.user.id).changes) db.run('INSERT INTO votes VALUES(?,?,?)', k, i, c.user.id); go(c, local(f.back)); },
  '/poll': (c, f) => { member(c); const i = id(f.id), t = db.get('SELECT poll,hidden FROM topics WHERE id=?', i), o = Number(f.opt); if (!t || t.hidden || !t.poll || !/^\d$/.test(f.opt) || o >= JSON.parse(t.poll).length) throw new Stop(404, 'That vote no dey.'); db.run('INSERT INTO pollvotes VALUES(?,?,?) ON CONFLICT DO UPDATE SET opt=excluded.opt', i, c.user.id, o); go(c, '/t/' + i); },
  '/report': (c, f) => {
    member(c); const [k, i, x] = target(f, Object.keys(KIND)); visible(c, k, x); limit('report:' + c.user.id, 30, HOUR);
    db.run('INSERT OR IGNORE INTO reports(kind,target,user_id,created) VALUES(?,?,?,?)', k, i, c.user.id, now());
    if (db.get('SELECT count(*) n FROM reports WHERE kind=? AND target=? AND done=0', k, i).n >= 5) db.run(k === 'job' ? "UPDATE jobs SET status='pending' WHERE id=?" : `UPDATE ${KIND[k]} SET hidden=1 WHERE id=?`, i);
    return V.note(c, 'Thank you', 'We will check it.', [k === 'job' ? '/jobs' : '/community', 'Continue']);
  },
  '/delete': (c, f) => { member(c); const [k, i, x] = target(f, Object.keys(KIND)); if (x.user_id !== c.user.id && c.user.role !== 'admin') throw new Stop(403, 'That one no be your own.'); drop(k, i); go(c, k === 'comment' ? '/t/' + x.topic_id : k === 'job' ? '/jobs' : '/community'); },
  '/save': (c, f) => { member(c); const i = id(f.id), j = db.get('SELECT status FROM jobs WHERE id=?', i); if (!j || j.status !== 'live') throw new Stop(404, 'That job no dey again.'); if (!db.run('DELETE FROM saves WHERE user_id=? AND job_id=?', c.user.id, i).changes) db.run('INSERT INTO saves VALUES(?,?)', c.user.id, i); go(c, '/jobs/' + i); },
  '/jobs/new': (c, f) => { member(c); return again(c, (e) => V.newJob(c, f, e), () => {
    const v = [need(f.title, 3, 90, 'Job title'), need(f.company, 2, 90, 'Employer'), pick(f.place, V.PLACES, 'location'), pick(f.type, V.TYPES, 'type'), need(f.pay, 2, 60, 'Pay'), need(f.about, 20, 4000, 'The description'), need(f.need, 5, 3000, 'What they need')];
    let a = str(f.apply, 300); if (/^https?:\/\//i.test(a)) { try { a = new URL(a).href; } catch { throw new Stop(422, 'Check the application link.'); } } else a = mail(a);
    limit('job:' + c.user.id, 10, DAY);
    db.run('INSERT INTO jobs(user_id,title,company,place,type,pay,about,need,apply,created) VALUES(?,?,?,?,?,?,?,?,?,?)', c.user.id, ...v, a, now());
    return V.note(c, 'Job received', 'We will check it before it goes up. You can follow its status on your account page.', ['/account', 'Open my account']);
  }); },
  '/subscribe': (c, f) => { limit('sub:' + c.ip, 100, HOUR); db.run('INSERT OR IGNORE INTO subscribers VALUES(?,?,?)', mail(f.email), token(), now()); go(c, '/?sub=1#news'); },
  '/unsubscribe': (c, f) => { db.run('DELETE FROM subscribers WHERE token=?', String(f.t || '')); return V.note(c, 'You are off the list', 'We will not email you again.', ['/', 'Go home']); },
  '/admin': (c, f) => {
    boss(c); const i = id(f.id), done = (m) => adminPage(c, m);
    if (f.kind === 'job' && f.action === 'approve') { db.run("UPDATE jobs SET status='live',expires=? WHERE id=?", now() + 30 * DAY, i); db.run("UPDATE reports SET done=1 WHERE kind='job' AND target=?", i); return done('Job is live for 30 days.'); }
    if (f.kind === 'job' && f.action === 'reject') { db.run("UPDATE jobs SET status='rejected' WHERE id=?", i); db.run("UPDATE reports SET done=1 WHERE kind='job' AND target=?", i); return done('Job rejected.'); }
    if (KIND[f.kind] && ['keep', 'remove'].includes(f.action)) { const keep = f.action === 'keep'; if (f.kind === 'job') db.run('UPDATE jobs SET status=? WHERE id=?', keep ? 'live' : 'rejected', i); else db.run(`UPDATE ${KIND[f.kind]} SET hidden=? WHERE id=?`, keep ? 0 : 1, i); db.run('UPDATE reports SET done=1 WHERE kind=? AND target=?', f.kind, i); return done(keep ? 'Kept.' : 'Hidden.'); }
    if (f.kind === 'story' && f.action === 'delete') { db.run('DELETE FROM stories WHERE id=?', i); return done('Story deleted.'); }
    if (f.kind === 'user') {
      const u = db.get('SELECT * FROM users WHERE id=?', i); if (!u || u.role === 'admin') throw new Stop(422, 'You cannot do that to this account.');
      if (f.action === 'ban') { db.run('UPDATE users SET banned=1 WHERE id=?', i); db.run('DELETE FROM sessions WHERE user_id=?', i); return done(u.name + ' is suspended.'); }
      if (f.action === 'unban') { db.run('UPDATE users SET banned=0 WHERE id=?', i); return done(u.name + ' is restored.'); }
      if (f.action === 'reset' && u.email) { const t = token(); db.run('DELETE FROM resets WHERE user_id=?', i); db.run('INSERT INTO resets VALUES(?,?,?)', sha(t), i, now() + DAY); return done(`Send this link only to ${u.email}. It works once, for 24 hours: ${c.site}/reset?t=${t}`); }
    }
    throw new Stop(422, 'Unknown action.');
  },
  '/admin/story': (c, f) => { boss(c); go(c, '/stories/' + db.run('INSERT INTO stories(title,cat,img,body,created) VALUES(?,?,?,?,?)', need(f.title, 5, 120, 'Headline'), pick(f.cat, Object.keys(V.CATS), 'topic'), pick(f.img, Object.keys(V.IMGS), 'picture'), need(f.body, 20, 20000, 'Story'), now()).lastInsertRowid); },
  '/admin/backup': (c) => { boss(c); const p = path.join(DATA, `backup-${token()}.db`); try { db.raw.exec(`VACUUM INTO '${p.replace(/'/g, "''")}'`); c.type = 'application/octet-stream'; c.file = `howudey-${lagosDay()}.db`; return fs.readFileSync(p); } finally { fs.rmSync(p, { force: true }); } },
  '/admin/subscribers': (c) => { boss(c); c.type = 'text/csv; charset=utf-8'; c.file = 'subscribers.csv'; const q = (s) => '"' + (/^[=+\-@]/.test(s) ? "'" : '') + s.replace(/"/g, '""') + '"'; return 'email,unsubscribe_link\n' + db.all('SELECT * FROM subscribers ORDER BY created').map((s) => `${q(s.email)},${c.site}/unsubscribe/${s.token}`).join('\n'); }
};
function dynamic(c) {
  let m;
  if ((m = /^\/t\/(\d+)$/.exec(c.path))) return topicPage(c, id(m[1]));
  if ((m = /^\/stories\/(\d+)$/.exec(c.path))) { const s = db.get('SELECT * FROM stories WHERE id=?', id(m[1])); if (s) return V.story(c, s); }
  if ((m = /^\/jobs\/(\d+)$/.exec(c.path))) { const j = db.get('SELECT * FROM jobs WHERE id=?', id(m[1])); if (j && j.status === 'live' && j.expires < now()) j.status = 'closed'; if (j && (j.status === 'live' || (c.user && (c.user.role === 'admin' || c.user.id === j.user_id)))) return V.job(c, { j, saved: !!db.get('SELECT 1 FROM saves WHERE user_id=? AND job_id=?', uid(c), j.id) }); }
  if ((m = /^\/unsubscribe\/([\w-]{43})$/.exec(c.path))) return V.leave(c, m[1]);
  throw new Stop(404, 'That page no dey.');
}

const MIME = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8' };
const STATIC = new Map(); (function walk(d, u) { for (const f of fs.readdirSync(d, { withFileTypes: true })) f.isDirectory() ? walk(path.join(d, f.name), u + f.name + '/') : STATIC.set(u + f.name, { body: fs.readFileSync(path.join(d, f.name)), type: MIME[path.extname(f.name)] || 'application/octet-stream' }); })(PUB, '/');
const ver = sha(Buffer.concat([...STATIC.values()].map((s) => s.body))).slice(0, 10);
const HEAD = { 'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'", 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()', ...(PROD ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}) };

async function readForm(req) {
  if (!/^application\/x-www-form-urlencoded/i.test(req.headers['content-type'] || '')) throw new Stop(415, 'Wrong form type.');
  const parts = []; let n = 0; for await (const b of req) { if ((n += b.length) > 1e5) throw new Stop(413, 'That is too long.'); parts.push(b); }
  return Object.fromEntries(new URLSearchParams(Buffer.concat(parts).toString('utf8')));
}
async function handle(req, res) {
  const c = { method: req.method === 'HEAD' ? 'GET' : req.method, set: [], status: 200, type: 'text/html; charset=utf-8', v: ver, contact: str(E.CONTACT_EMAIL, 200), user: null, cookies: {} };
  let out;
  try {
    const host = req.headers.host || 'localhost';
    try { c.url = new URL(req.url, 'http://local'); c.path = c.url.pathname; } catch { c.url = new URL('http://local/'); throw new Stop(400, 'Bad address.'); }
    c.site = (E.SITE_URL || 'http://' + host).replace(/\/+$/, '');
    const s = STATIC.get(c.path);
    if (s && c.method === 'GET') { res.writeHead(200, { ...HEAD, 'Content-Type': s.type, 'Content-Length': s.body.length, 'Cache-Control': c.url.search || /woff2|jpg/.test(c.path) ? 'public, max-age=31536000, immutable' : 'public, max-age=3600' }); return res.end(req.method === 'HEAD' ? undefined : s.body); }
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean); c.ip = (IPH && String(req.headers[IPH] || '').trim()) || (HOPS && xff[Math.max(0, xff.length - HOPS)]) || req.socket.remoteAddress;
    for (const p of (req.headers.cookie || '').split(';')) { const i = p.indexOf('='); if (i > 0) c.cookies[p.slice(0, i).trim()] = p.slice(i + 1).trim(); }
    if (c.cookies.hud_s) c.user = db.get('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>? AND u.banned=0', sha(c.cookies.hud_s), now()) || null;
    if (c.method === 'GET') out = await (Object.hasOwn(GET, c.path) ? GET[c.path](c) : dynamic(c));
    else if (c.method === 'POST') {
      let from; try { from = new URL(req.headers.origin).host; } catch { /* none */ }
      if (from !== host) throw new Stop(403, 'This form came from another site. Open HowUDey and try again.');
      if (!Object.hasOwn(POST, c.path)) throw new Stop(404, 'That page no dey.');
      c.form = await readForm(req); out = await POST[c.path](c, c.form);
    } else throw new Stop(405, 'Not allowed.');
  } catch (e) {
    if (!(e instanceof Stop)) { console.error(new Date().toISOString(), req.method, c.path, e); e = new Stop(500, 'Something spoil for our side. Try again soon.'); }
    if (e.code === 401) c.redirect = '/login?next=' + encodeURIComponent(e.next);
    else { c.status = e.code; c.type = 'text/html; charset=utf-8'; c.file = null; out = V.note(c, e.code === 404 ? 'We no see am' : 'Wahala small', e.message, ['/', 'Go home']); }
  }
  const h = { ...HEAD, 'Cache-Control': 'no-store', 'Content-Type': c.type }; if (c.set.length) h['Set-Cookie'] = c.set; if (c.file) h['Content-Disposition'] = `attachment; filename="${c.file}"`;
  if (c.redirect) { h.Location = c.redirect; c.status = 303; out = ''; }
  const b = Buffer.isBuffer(out) ? out : Buffer.from(String(out ?? '')); h['Content-Length'] = b.length; res.writeHead(c.status, h); res.end(req.method === 'HEAD' ? undefined : b);
}

function tidy() {
  const t = now(); db.run('DELETE FROM sessions WHERE expires<?', t); db.run('DELETE FROM resets WHERE expires<?', t);
  db.run("UPDATE moods SET visitor='x'||lower(hex(randomblob(16))) WHERE day<? AND visitor NOT LIKE 'x%'", lagosDay());
  for (const [k, h] of hits) if (h.until < t) hits.delete(k);
}
async function start() {
  if (adminMail && E.ADMIN_PASSWORD) {
    if (E.ADMIN_PASSWORD.length < 12) throw new Error('ADMIN_PASSWORD must have 12 characters or more.');
    const u = db.get('SELECT * FROM users WHERE email=?', adminMail);
    if (!u) db.run("INSERT INTO users(email,name,pass,role,created) VALUES(?,'HowUDey team',?,'admin',?)", adminMail, await hash(E.ADMIN_PASSWORD), now());
  } else if (!db.get("SELECT 1 FROM users WHERE role='admin'")) console.warn('No admin yet. Set ADMIN_EMAIL and ADMIN_PASSWORD, then restart.');
  const boss = db.get("SELECT id FROM users WHERE role='admin'");
  if (boss && !db.get('SELECT 1 FROM topics') && db.raw.prepare('PRAGMA user_version').get().user_version === 0) { for (const [cat, t, b, p] of require('./lib/starters')) db.run('INSERT INTO topics(user_id,cat,title,body,poll,created) VALUES(?,?,?,?,?,?)', boss.id, cat, t, b, p ? JSON.stringify(p) : null, now()); db.raw.exec('PRAGMA user_version=1'); }
  tidy(); setInterval(tidy, 10 * 60e3).unref();
  const server = http.createServer((q, r) => handle(q, r).catch((e) => { console.error(e); if (!r.headersSent) r.writeHead(500); r.end(); }));
  server.requestTimeout = 30e3; server.listen(Number(E.PORT) || 3000, E.HOST || undefined, () => console.log('HowUDey is running on port ' + server.address().port));
  const stop = () => { server.close(() => { db.raw.close(); process.exit(0); }); server.closeIdleConnections(); setTimeout(() => process.exit(0), 5000).unref(); }; process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
start().catch((e) => { console.error(e.message); process.exit(1); });
