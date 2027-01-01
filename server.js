'use strict';
// HowUDey web server. No outside packages: only Node.js 22 or newer.
const http = require('node:http'), tls = require('node:tls'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), { promisify } = require('node:util');
const V = require('./lib/views'), openDb = require('./lib/db');
const E = process.env, PROD = E.NODE_ENV === 'production', HOPS = E.TRUST_PROXY === undefined ? (PROD ? 1 : 0) : Number(E.TRUST_PROXY);
// On hosts behind Cloudflare, such as Render, this header holds the real visitor address. Leave it unset anywhere else.
const OWN = URL.canParse(E.RENDER_EXTERNAL_URL || '') ? new URL(E.RENDER_EXTERNAL_URL) : null;
const IPH = (E.CLIENT_IP_HEADER || '').toLowerCase();
const DATA = E.DATA_DIR || path.join(__dirname, 'data'), PUB = path.join(__dirname, 'public');
const db = openDb(DATA), scrypt = promisify(crypto.scrypt);
const HOUR = 36e5, DAY = 24 * HOUR, now = Date.now;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex'), token = () => crypto.randomBytes(32).toString('base64url');
const lagosDay = (t = now()) => new Date(t).toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });

async function hash(p) { const s = crypto.randomBytes(16); return s.toString('hex') + ':' + (await scrypt(p, s, 64, { N: 32768, r: 8, p: 1, maxmem: 64 << 20 })).toString('hex'); }
const DUMMY = '00'.repeat(16) + ':' + '00'.repeat(64);
async function check(p, h) { const [s, k] = (h || DUMMY).split(':'); const a = await scrypt(p, Buffer.from(s, 'hex'), 64, { N: 32768, r: 8, p: 1, maxmem: 64 << 20 }); return crypto.timingSafeEqual(a, Buffer.from(k, 'hex')) && !!h; }

const str = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, max);
class Stop extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const hits = new Map();
// Many Nigerian mobile users share one IP address, so per-IP limits are deliberately loose.
function limit(key, max, ms) { const t = now(); let h = hits.get(key); if (!h || h.until < t) hits.set(key, (h = { n: 0, until: t + ms })); if (++h.n > max) throw new Stop(429, 'Small small. You are doing that too fast. Try again later.'); }

const F = 't.id,t.user_id,t.cat,t.title,t.body,t.poll,t.hidden,t.created,t.edited,u.name,u.role,(SELECT count(*) FROM votes WHERE kind=\'topic\' AND target=t.id) votes,(SELECT count(*) FROM comments WHERE topic_id=t.id AND hidden=0) replies,EXISTS(SELECT 1 FROM votes WHERE kind=\'topic\' AND target=t.id AND user_id=?) mine';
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
  return db.all(`SELECT *,(SELECT count(*) FROM job_comments WHERE job_id=jobs.id AND hidden=0) replies FROM jobs WHERE ${w} ORDER BY created DESC,id DESC LIMIT ? OFFSET ?`, ...a, n + 1, (p - 1) * n);
}
// Buy & Sell. Photos are small JPEG files in DATA_DIR/photos; the browser shrinks them before sending.
const PICS = path.join(DATA, 'photos'), PIC = /^[\w-]{22}\.jpg$/, PIC_MAX = 450e3, THUMB_MAX = 90e3, KEEP_FREE = Number(E.KEEP_FREE) || 200e6; fs.mkdirSync(PICS, { recursive: true });
// The real space on the disk. A bigger disk in Render makes more room by itself. New photos stop while there is still space for everything else.
const space = () => { try { const d = fs.statfsSync(DATA); return { total: d.blocks * d.bsize, used: (d.blocks - d.bfree) * d.bsize, free: d.bavail * d.bsize }; } catch { return null; } };
const wipe = (names) => { for (const n of names) if (PIC.test(n || '')) fs.rmSync(path.join(PICS, n), { force: true }); };
// Checks that the file is a real JPEG and removes hidden details such as where the photo was taken.
function cleanJpeg(b) {
  if (b.length < 100 || b.length > PIC_MAX || b[0] !== 0xff || b[1] !== 0xd8) return null;
  const out = [b.subarray(0, 2)]; let i = 2, size = false;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1], n = b.readUInt16BE(i + 2); if (n < 2 || i + 2 + n > b.length) return null;
    if (m === 0xda) { const end = b.lastIndexOf(Buffer.from([0xff, 0xd9])); if (!size || end < i) return null; out.push(b.subarray(i, end + 2)); return Buffer.concat(out); }
    if (m >= 0xc0 && m <= 0xc2) { const h = b.readUInt16BE(i + 5), w = b.readUInt16BE(i + 7); if (!w || !h || w > 2000 || h > 2000) return null; size = true; }
    if (!((m >= 0xe1 && m <= 0xef) || m === 0xfe)) out.push(b.subarray(i, i + 2 + n));
    i += 2 + n;
  }
  return null;
}
function savePhotos(f) {
  const good = [];
  for (let n = 1; n <= 4; n++) { const v = f['photo' + n]; if (!v) continue; const b = /^[\w-]+$/.test(v) && cleanJpeg(Buffer.from(v, 'base64url')); if (!b) throw new Stop(422, 'One photo did not work. Remove it and choose another.'); good.push(b); }
  const d = good.length && space(); if (d && d.free - good.reduce((n, b) => n + b.length, 0) < KEEP_FREE) { console.error('Photo refused: the disk is nearly full.'); throw new Stop(422, 'We have no space for photos right now. Post without photos, or try again tomorrow.'); }
  return good.map((b) => { const name = crypto.randomBytes(16).toString('base64url') + '.jpg'; fs.writeFileSync(path.join(PICS, name), b, { mode: 0o600 }); return name; });
}
const phone = (v) => { let s = str(v, 30).replace(/[\s().-]/g, ''); if (/^0[789]\d{9}$/.test(s)) s = '+234' + s.slice(1); else if (/^234[789]\d{9}$/.test(s)) s = '+' + s; if (!/^\+[1-9]\d{8,14}$/.test(s)) throw new Stop(422, 'Check the WhatsApp number. Use 0803 123 4567, or start with + and your country code.'); return s; };
// A member's first three ads are checked by hand. After that, new ads go live at once unless one was rejected.
const trusted = (u) => db.get("SELECT count(*) n FROM ads WHERE user_id=? AND approved=1", u).n >= 3 && !db.get("SELECT 1 FROM ads WHERE user_id=? AND status='rejected'", u);
function adList({ q = '', cat = '', place = '', n = 20, p = 1 }) {
  const a = [now()]; let w = "status='live' AND expires>?";
  if (cat) { w += ' AND cat=?'; a.push(cat); }
  if (place) { w += ' AND place=?'; a.push(place); }
  if (q) { const x = q.toLowerCase(); w += ' AND ' + has(['title', 'about']); a.push(x, x); }
  return db.all(`SELECT *,(SELECT count(*) FROM ad_comments WHERE ad_id=ads.id AND hidden=0) replies FROM ads WHERE ${w} ORDER BY created DESC,id DESC LIMIT ? OFFSET ?`, ...a, n + 1, (p - 1) * n);
}
// Email through the Howudey mailbox. It is on only when MAIL_PASSWORD is set.
const MAIL = E.MAIL_PASSWORD ? { user: str(E.MAIL_USER, 200) || 'hello@' + new URL(E.SITE_URL || 'https://howudey.com').hostname, pass: E.MAIL_PASSWORD, host: E.MAIL_HOST || 'smtp.forpsi.com', port: Number(E.MAIL_PORT) || 465 } : null;
const b64 = (t) => Buffer.from(t).toString('base64');
function sendMail({ to, copy, subject, text, page, replyTo, leave }) {
  return new Promise((ok, no) => {
    const word = (t) => [...t.match(/[^]{1,12}/gu)].map((x) => `=?UTF-8?B?${b64(x)}?=`).join('\r\n ');
    const pack = (t) => b64(t.replace(/\r?\n/g, '\r\n')).replace(/.{76}/g, '$&\r\n'), mark = 'hud' + token(), part = (type, t) => `Content-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${pack(t)}`;
    // Designed emails carry a plain text copy too, for simple mail apps.
    const body = page ? `Content-Type: multipart/alternative; boundary="${mark}"\r\n\r\n--${mark}\r\n${part('text/plain', text)}\r\n--${mark}\r\n${part('text/html', page)}\r\n--${mark}--` : part('text/plain', text);
    const head = [`From: HowUDey <${MAIL.user}>`, `To: <${to}>`, replyTo && `Reply-To: <${replyTo}>`, leave && `List-Unsubscribe: <${leave}>\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click`, `Subject: ${word(subject)}`, `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`, `Message-ID: <${token()}@${MAIL.user.split('@')[1]}>`, 'MIME-Version: 1.0'].filter(Boolean).join('\r\n');
    const steps = [[220, 'EHLO ' + MAIL.user.split('@')[1]], [250, 'AUTH PLAIN ' + b64(`\0${MAIL.user}\0${MAIL.pass}`)], [235, `MAIL FROM:<${MAIL.user}>`], [250, `RCPT TO:<${to}>`], ...(copy ? [[250, `RCPT TO:<${copy}>`]] : []), [250, 'DATA'], [354, head + '\r\n' + body + '\r\n.'], [250, 'QUIT']];
    let i = 0, buf = '', over = false; const s = tls.connect({ host: MAIL.host, port: MAIL.port, servername: MAIL.host });
    const end = (e) => { if (over) return; over = true; clearTimeout(timer); if (e) { s.destroy(); no(e); } else { s.end(); ok(); } };
    const timer = setTimeout(() => end(new Error('The mail server did not answer in time.')), 20e3);
    s.setEncoding('utf8'); s.on('error', (e) => end(new Error('Could not reach the mail server (' + (e.code || e.message) + ').'))); s.on('close', () => end(new Error('The mail server closed the connection.')));
    s.on('data', (d) => {
      buf += d; const m = /^(\d{3}) .*\r?\n/m.exec(buf); if (!m || over) return;
      const said = buf.slice(0, 300).trim(); buf = '';
      if (Number(m[1]) !== steps[i][0]) return end(Object.assign(new Error(m[1] === '535' ? 'The mailbox password is not correct. Check MAIL_PASSWORD in Render.' : 'The mail server said: ' + said), { badAddress: i === 4 && m[1][0] === '5' })); // step 4 answers RCPT TO
      s.write(steps[i][1] + '\r\n'); if (++i === steps.length) end();
    });
  });
}
const sending = new Set();
// Emails that can wait a moment go out one after the other.
const queue = []; let busy = false;
function later(m) { if (!MAIL || queue.length > 500) return; queue.push(m); if (!busy) next(); }
async function next() { busy = true; for (let m; (m = queue.shift());) { try { await sendMail(m); } catch (e) { console.error('Email was not sent:', e.message); } } busy = false; }
const mailKey = (id) => { const u = db.get('SELECT nkey FROM users WHERE id=?', id); if (u.nkey) return u.nkey; const k = token(); db.run('UPDATE users SET nkey=? WHERE id=?', k, id); return k; };
// Tells the author and the people who commented before. Each person gets at most one email a day for each discussion, one more when somebody answers their own comment there, and five a day in total.
function tellPeople(c, kind, target, title, url, body, author, answered) {
  if (!MAIL) return;
  const t = { topic: 'comments WHERE topic_id', story: 'story_comments WHERE story_id', job: 'job_comments WHERE job_id', ad: 'ad_comments WHERE ad_id' }[kind], ids = new Set(db.all(`SELECT user_id,max(id) m FROM ${t}=? AND hidden=0 GROUP BY user_id ORDER BY m DESC LIMIT 20`, target).map((x) => x.user_id)); if (author) ids.add(author); if (answered) ids.add(answered); ids.delete(c.user.id);
  for (const id of ids) {
    const direct = id === answered, key = direct ? 're:' + kind : kind, u = db.get('SELECT * FROM users WHERE id=? AND verified=1 AND banned=0 AND notify=1 AND email IS NOT NULL', id); if (!u) continue;
    if (db.get('SELECT 1 FROM notices WHERE user_id=? AND kind=? AND target=? AND at>?', id, key, target, now() - DAY) || db.get('SELECT count(*) n FROM notices WHERE user_id=? AND at>?', id, now() - DAY).n >= 5) continue;
    try { limit('notify', 1000, DAY); } catch { return; }
    db.run('INSERT INTO notices VALUES(?,?,?,?) ON CONFLICT DO UPDATE SET at=excluded.at', id, key, target, now());
    later({ to: u.email, leave: `${c.site}/quiet/${mailKey(id)}`, ...V.replyMail(c.site, { name: u.name, from: c.user.name, title, url: c.site + url, body, kind, own: id === author, direct, stop: `${c.site}/quiet/${mailKey(id)}` }) });
  }
}
// The newsletter goes out slowly, one person at a time, and carries on after a restart.
const GAP = Number(E.MAIL_GAP) || 6000; let pumping = null, inflight = null, stopping = false;
// From New Year in Nigeria, the old onrender.com address sends visitors on to the main one. Until then it stays open for people whose internet provider has not noticed the new address.
const MOVE = Number(E.MOVE_AT) || Date.UTC(2026, 11, 31, 23);
const siteUrl = () => (E.SITE_URL || (OWN ? OWN.origin : 'http://localhost:' + (E.PORT || 3000))).replace(/\/+$/, '');
const newest = () => db.all('SELECT * FROM stories ORDER BY id DESC LIMIT 3');
function letterMail(l, tok) { const leave = `${siteUrl()}/unsubscribe/${tok}`; return { ...V.letterMail(siteUrl(), l, l.stories ? newest() : [], leave), leave }; }
function pump(wait = GAP) {
  if (pumping || !MAIL || stopping) return;
  pumping = setTimeout(() => { inflight = one().catch((e) => { console.error('Newsletter:', e); return GAP; }).then((again) => { inflight = pumping = null; if (again) pump(again); }); }, wait); pumping.unref();
}
async function one() {
    let again = 0;
    const l = db.get("SELECT * FROM letters WHERE status='sending' ORDER BY id LIMIT 1"), r = l && db.get('SELECT * FROM letter_to WHERE letter=? AND state=0 LIMIT 1', l.id);
    if (l && !r) { db.run("UPDATE letters SET status='done',error=NULL WHERE id=?", l.id); db.run('DELETE FROM letter_to WHERE letter=?', l.id); again = GAP; }
    else if (r) {
      // Marked first, so a restart in the middle never sends the same person two copies.
      db.run('UPDATE letter_to SET state=1 WHERE letter=? AND token=?', l.id, r.token); again = GAP;
      try { await sendMail({ to: r.email, ...letterMail(l, r.token) }); db.run('UPDATE letters SET sent=sent+1,error=NULL WHERE id=?', l.id); }
      catch (e) {
        if (e.badAddress) db.run('UPDATE letters SET failed=failed+1 WHERE id=?', l.id);
        else { db.run('UPDATE letter_to SET state=0 WHERE letter=? AND token=?', l.id, r.token); db.run('UPDATE letters SET error=? WHERE id=?', e.message.slice(0, 300), l.id); again = Math.max(GAP, E.MAIL_GAP ? 0 : 15 * 60e3); }
        console.error('Newsletter:', e.message);
      }
    }
    return again;
}
// Visitor numbers. No cookie and no address is kept: a visitor is a code made from today's secret, and both are thrown away the next day.
const seen = { views: 0, people: new Set(), names: new Map() }; let salt = null;
const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|whatsapp|telegram|curl|wget|python|java\/|headless|lighthouse|monitor|uptime|render\/|^$/i;
const FROM = [[/whatsapp/, 'WhatsApp'], [/facebook|fb\.|messenger/, 'Facebook'], [/instagram/, 'Instagram'], [/^t\.co$|twitter|(^|\.)x\.com$/, 'X'], [/telegram|^t\.me$/, 'Telegram'], [/linkedin|lnkd/, 'LinkedIn'], [/tiktok/, 'TikTok'], [/^mail\.|outlook/, 'Email'], [/google|bing|duckduckgo|yahoo|yandex|ecosia/, 'Search engines']];
function today() { const d = lagosDay(); if (salt?.day !== d) { flush(); db.run('INSERT OR IGNORE INTO visit_days(day,salt) VALUES(?,?)', d, token()); salt = { day: d, key: db.get('SELECT salt FROM visit_days WHERE day=?', d).salt }; } return salt; }
function countVisit(c, req, host) {
  if (req.method !== 'GET' || c.status !== 200 || c.redirect || !c.type.startsWith('text/html') || c.user?.role === 'admin' || /^\/(admin|confirm|reset|forgot|unsubscribe|quiet|subscribed|account|auth)/.test(c.path)) return;
  const ua = String(req.headers['user-agent'] || ''); if (BOT.test(ua) || /prefetch|prerender/i.test(String(req.headers['sec-purpose'] || req.headers.purpose || ''))) return;
  const add = (k) => seen.names.set(k, (seen.names.get(k) || 0) + 1), k = today().key; let from = ''; try { from = new URL(req.headers.referer).host.toLowerCase(); } catch { /* none */ }
  seen.views++; seen.people.add(sha(k + c.ip + ua).slice(0, 20)); add('page ' + c.path);
  if (from !== host) add('from ' + (c.url.searchParams.get('via') === 'wa' ? 'WhatsApp' : c.url.searchParams.get('via') === 'mail' ? 'HowUDey emails' : !from ? 'Direct or unknown' : (FROM.find(([r]) => r.test(from)) || [0, 'Other websites'])[1]));
}
function flush() {
  if (!salt || !seen.views) return; const d = salt.day;
  db.tx(() => { db.run('UPDATE visit_days SET views=views+? WHERE day=?', seen.views, d); for (const w of seen.people) db.run('INSERT OR IGNORE INTO visit_people VALUES(?,?)', d, w); for (const [k, n] of seen.names) { const i = k.indexOf(' '); db.run('INSERT INTO visit_pages VALUES(?,?,?,?) ON CONFLICT DO UPDATE SET n=n+excluded.n', d, k.slice(0, i), k.slice(i + 1), n); } });
  seen.views = 0; seen.people.clear(); seen.names.clear();
}
function visitorsPage(c) {
  flush(); const t = lagosDay(), days = []; for (let i = 0; i < 30; i++) { const d = lagosDay(now() - i * DAY), r = db.get('SELECT * FROM visit_days WHERE day=?', d); days.push({ day: d, views: r?.views || 0, visitors: d === t ? db.get('SELECT count(*) n FROM visit_people WHERE day=?', d).n : r?.visitors || 0 }); }
  const top = (kind) => db.all('SELECT name,sum(n) n FROM visit_pages WHERE kind=? AND day>=? GROUP BY name ORDER BY n DESC LIMIT 12', kind, days[6].day);
  const title = (p) => { const m = /^\/(stories|t|jobs|market)\/(\d+)$/.exec(p); return m ? db.get(`SELECT title FROM ${{ stories: 'stories', t: 'topics', jobs: 'jobs', market: 'ads' }[m[1]]} WHERE id=?`, Number(m[2]))?.title || p : { '/': 'Home page', '/stories': 'Wetin Dey Trend', '/community': 'Community', '/jobs': 'Jobs Dey', '/market': 'Buy & Sell', '/join': 'Join free', '/login': 'Sign in' }[p] || p; };
  return V.visitors(c, { days, pages: top('page').map((x) => ({ ...x, title: title(x.name) })), from: top('from') });
}
// Sign in with Google. On only when both keys are set. No Google code runs on the site: the browser goes to Google and comes back.
const GOOGLE = E.GOOGLE_CLIENT_ID && E.GOOGLE_CLIENT_SECRET ? { id: E.GOOGLE_CLIENT_ID.trim(), secret: E.GOOGLE_CLIENT_SECRET.trim(), auth: E.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth', token: E.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token' } : null;
const googleBack = () => siteUrl() + '/auth/google/callback';
const oops = (c, text) => { c.status = 400; return V.note(c, 'Google sign-in did not work', text, ['/login', 'Back to sign in']); };
function googleStart(c) {
  if (!GOOGLE) throw new Stop(404, 'That page no dey.'); const back = local(c.url.searchParams.get('next'));
  if (c.site !== siteUrl()) return go(c, siteUrl() + '/auth/google?next=' + encodeURIComponent(back)); // Google only knows the main address
  limit('google:' + c.ip, 200, HOUR); const state = token(), verifier = token(), nonce = token(); cookie(c, 'hud_g', [state, verifier, nonce, Buffer.from(back).toString('base64url')].join('.'), 600);
  go(c, GOOGLE.auth + '?' + new URLSearchParams({ client_id: GOOGLE.id, redirect_uri: googleBack(), response_type: 'code', scope: 'openid email profile', state, nonce, code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', prompt: 'select_account' }));
}
async function googleReturn(c) {
  if (!GOOGLE) throw new Stop(404, 'That page no dey.'); limit('google:' + c.ip, 200, HOUR);
  const q = c.url.searchParams, [state, verifier, nonce, b] = String(c.cookies.hud_g || '').split('.'), back = local(Buffer.from(b || '', 'base64url').toString()); cookie(c, 'hud_g', '', 0);
  if (!state || q.get('state') !== state) return oops(c, 'It took too long, or it was started in another window. Please try again.');
  if (q.get('error')) return go(c, '/login?next=' + encodeURIComponent(back));
  let p;
  try {
    const r = await fetch(GOOGLE.token, { method: 'POST', signal: AbortSignal.timeout(12e3), body: new URLSearchParams({ code: String(q.get('code') || ''), client_id: GOOGLE.id, client_secret: GOOGLE.secret, redirect_uri: googleBack(), grant_type: 'authorization_code', code_verifier: verifier }) }), j = await r.json();
    if (!r.ok) throw new Error('Google said: ' + String(j.error || r.status).slice(0, 80));
    // The answer comes straight from Google over a secure connection. These checks make sure that it is for this site and this visit.
    p = JSON.parse(Buffer.from(j.id_token.split('.')[1], 'base64url').toString());
    if (!['https://accounts.google.com', 'accounts.google.com'].includes(p.iss) || p.aud !== GOOGLE.id || !(p.exp * 1000 > now() - 60e3) || p.nonce !== nonce || !/^[\w-]{1,255}$/.test(p.sub || '')) throw new Error('The answer from Google did not fit this visit.');
  } catch (e) { console.error('Google sign-in:', e.message); return oops(c, 'We could not reach Google. Please try again, or use your email and password.'); }
  const enter = (u) => { if (u.banned) return oops(c, 'This account is suspended.'); if (u.role === 'admin') return oops(c, 'This account signs in with its password.'); signIn(c, u.id); go(c, back); };
  const known = db.get('SELECT * FROM users WHERE google=?', p.sub); if (known) return enter(known);
  let email; try { email = mail(p.email); } catch { return oops(c, 'Google did not give us an email address. Please join with your email and a password.'); }
  // Google vouches for Gmail and company accounts. For other addresses the person proves it with a password or a confirmation email.
  const sure = p.email_verified === true && (email.endsWith('@gmail.com') || !!p.hd), u = db.get('SELECT * FROM users WHERE email=?', email);
  if (email === adminMail || u?.role === 'admin') return oops(c, 'This account signs in with its password.');
  if (u) {
    if (!sure) return oops(c, 'That email already has an account here. Please sign in with its password.');
    if (u.banned) return enter(u);
    // Somebody else may have joined with this address without confirming it. Their password and sign-ins stop working.
    db.tx(() => { if (!u.verified) { db.run('UPDATE users SET pass=NULL,verified=1 WHERE id=?', u.id); for (const t of ['sessions', 'resets', 'confirms']) db.run(`DELETE FROM ${t} WHERE user_id=?`, u.id); } db.run('UPDATE users SET google=? WHERE id=?', p.sub, u.id); });
    return enter(u);
  }
  const t = token(); db.run('INSERT INTO gjoin VALUES(?,?,?,?,?,?,?)', sha(t), p.sub, email, str(p.given_name || p.name, 24), sure ? 1 : 0, back, now() + HOUR); cookie(c, 'hud_j', t, 3600); go(c, '/join/google');
}
const gRow = (c) => db.get('SELECT * FROM gjoin WHERE token=? AND expires>?', sha(String(c.cookies.hud_j || '')), now());
function checkName(name) {
  if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._'-]*$/u.test(name)) throw new Stop(422, 'Use only letters, numbers, spaces, dots and dashes in your name.');
  if (/\p{L}/u.test(name.replace(/\p{Script=Latin}/gu, '')) || /\p{M}{3}/u.test(name)) throw new Stop(422, 'Please write your name with ordinary letters, such as A to Z, ọ, ẹ or ṣ.');
  if (reserved(name)) throw new Stop(422, 'That name is reserved. Choose another.');
}
// A name is free when nobody has it, and nobody else gave it up in the last 90 days.
const freeName = (name, me = 0) => { if (db.get('SELECT 1 FROM users WHERE name=? AND id!=?', name, me) || db.get('SELECT 1 FROM names WHERE old=? AND user_id!=? AND at>?', name, me, now() - 90 * DAY)) throw new Stop(422, 'Somebody has that name already. Choose another.'); };
const nameWait = (i) => { const x = db.get('SELECT at,admin FROM names WHERE user_id=? ORDER BY id DESC LIMIT 1', i); return x && x.at + 30 * DAY > now() ? { until: x.at + 30 * DAY, admin: x.admin } : null; };
function rename(c, u, value, admin) {
  const name = need(value, 2, 24, 'Name'); checkName(name); noLinks(c, name); if (hasLink(name)) throw new Stop(422, 'A name cannot be a web address.');
  if (name === u.name) throw new Stop(422, 'That is already the name.'); freeName(name, u.id);
  db.tx(() => { db.run('INSERT INTO names(user_id,old,admin,at) VALUES(?,?,?,?)', u.id, u.name, admin, now()); db.run('UPDATE users SET name=? WHERE id=?', name, u.id); }); return name;
}
const letterPage = (c, x = {}) => V.letter(c, { v: {}, ...x, on: !!MAIL, people: db.get('SELECT count(*) n FROM subscribers WHERE confirmed=1').n, waiting: db.get('SELECT count(*) n FROM subscribers WHERE confirmed=0').n, letters: db.all('SELECT * FROM letters ORDER BY id DESC LIMIT 20') });
function moodData(c) {
  const day = lagosDay(), counts = V.MOODS.map(() => 0);
  for (const r of db.all('SELECT mood,count(*) n FROM moods WHERE day=? GROUP BY mood', day)) counts[r.mood] = r.n;
  const me = c.cookies.hud_v && db.get('SELECT mood FROM moods WHERE day=? AND visitor=?', day, sha(c.cookies.hud_v));
  return { counts, total: counts.reduce((a, b) => a + b, 0), mine: me ? me.mood : null };
}

const need = (v, min, max, what) => { const s = str(v, max + 1); if (s.length < min) throw new Stop(422, `${what} is too short.`); if (s.length > max) throw new Stop(422, `${what} is too long.`); return s; };
// Web links: only the admin may add them. Email addresses are not links, so they are skipped.
const ENDS = 'com|net|org|ng|co|io|info|biz|ly|gl|gg|xyz|online|shop|store|site|website|app|dev|link|links|club|top|live|tv|uk|ca|eu|ru|cn|cc|gd|vip|pro|bio|page|blog|tech|space|fun|click|icu|africa|edu|gov|mobi|ai|news|today|world|cloud|agency|ws|tk|ml|cf|ga|gq|pw|gh|za|ke';
const LINKS = [/(?:h(?:tt|xx)ps?|ftp)\s*:\s*\/?\/?\S/i, /\bwww\s?\.\s?[\p{L}\p{N}]/iu, /[\p{L}\p{N}]\s*[[({]\s*(?:dot|\.)\s*[\])}]\s*[\p{L}]/iu, /<a\s/i];
const BARE = [new RegExp(`(?<![\\p{L}\\p{N}.-])(?!(?:asp|vb|ado)\\.net(?![\\p{L}\\p{N}]))[\\p{L}\\p{N}-]+(?:\\.[\\p{L}\\p{N}-]+)*\\.(?:${ENDS})(?![\\p{L}\\p{N}-])`, 'iu'), /[\p{L}\p{N}-]{2,}\.\p{L}{2,}\/[\p{L}\p{N}?#]/u, /\b(?:t|wa|m|fb)\.me\b/i];
const hasLink = (v) => { const s = String(v ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[\u3002\u2024]/g, '.'); if (LINKS.some((r) => r.test(s))) return true; const t = s.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+(?![\w/])/g, ' '); return BARE.some((r) => r.test(t)); };
const noLinks = (c, ...text) => { if (c.user?.role !== 'admin' && text.some(hasLink)) throw new Stop(422, 'Web links are not allowed. Please remove the web address. If you did not add one, put a space after each full stop.'); };
const pick = (v, list, what) => { if (!list.includes(v)) throw new Stop(422, `Choose a ${what} from the list.`); return v; };
const id = (v) => { const n = Number(v); if (!Number.isSafeInteger(n) || n < 1) throw new Stop(404, 'That page no dey.'); return n; };
const local = (v) => typeof v === 'string' && /^\/(?![/\\])[^\s\\]*$/.test(v) ? v : '/';
const mail = (v) => { const s = str(v, 200).toLowerCase(); if (!/^[^\s@<>"',;:?&]+@[^\s@<>"',;:?&]+\.[^\s@<>"',;:?&]+$/.test(s)) throw new Stop(422, 'Check the email address.'); return s; };
const pageNo = (c) => Math.min(500, Math.max(1, parseInt(c.url.searchParams.get('p'), 10) || 1));
const adminMail = str(E.ADMIN_EMAIL, 200).toLowerCase();

// Nobody may look like the HowUDey team, also not with accents, dots or numbers used as letters.
const looks = (n) => n.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[013457$ı@]/g, (x) => ({ 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', $: 's', 'ı': 'i', '@': 'a' }[x])).replace(/[^a-z]/g, '');
const reserved = (n) => { const x = looks(n); return /howudey|admin|moderator|formermember/.test(x) || /^(official|support|team|help|staff|security)+$/.test(x); };
const strong = (p, email = '') => {
  if (p.length < 10 || p.length > 200) throw new Stop(422, 'Use a password of 10 characters or more.');
  const x = p.toLowerCase(), local = email.toLowerCase().split('@')[0];
  if (new Set(x).size < 5 || '012345678901234567890 098765432109876543210 abcdefghijklmnopqrstuvwxyz qwertyuiopasdfghjklzxcvbnm'.includes(x) || /^(password|passw0rd|qwerty|howudey|nigeria|naija|iloveyou|welcome|letmein|admin|jesus)+[\W\d_]*$/.test(x) || (local.length > 2 && x.startsWith(local) && /^[\W\d_]*$/.test(x.slice(local.length)))) throw new Stop(422, 'That password is too easy to guess. Try three or four words together.');
};
function cookie(c, name, val, age) { c.set.push(`${name}=${val}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${PROD ? '; Secure' : ''}`); }
function signIn(c, userId) { const t = token(); db.run('INSERT INTO sessions VALUES(?,?,?)', sha(t), userId, now() + 30 * DAY); cookie(c, 'hud_s', t, 30 * 86400); }
const go = (c, to) => { c.redirect = to; };
const HOME = { '/comment': '/t/', '/poll': '/t/', '/story-comment': '/stories/', '/job-comment': '/jobs/', '/ad-comment': '/market/', '/market/edit': '/market/', '/save': '/jobs/' }, homeOf = (c) => HOME[c.path] && /^\d+$/.test(c.form?.id || '') ? HOME[c.path] + c.form.id : '/';
const member = (c) => { if (!c.user) { throw Object.assign(new Stop(401, ''), { next: c.method === 'GET' ? c.url.pathname + c.url.search : c.form?.back ? local(c.form.back) : homeOf(c) }); } return c.user; };
// Posting, voting and contacting sellers need a confirmed email address.
const full = (c) => { member(c); if (!c.unconfirmed) return c.user; const back = c.method === 'GET' ? c.path : c.form?.back ? local(c.form.back) : homeOf(c); throw Object.assign(new Stop(401, ''), { to: '/confirm?next=' + encodeURIComponent(back) }); };
function sendWelcome(c, u, back) {
  if (!MAIL) return;
  limit('welcome', 500, DAY); limit('welcome:' + u.email.toLowerCase(), 4, HOUR);
  const t = token(); db.run('INSERT INTO confirms VALUES(?,?,?,?)', sha(t), u.id, back, now() + 7 * DAY);
  sendMail({ to: u.email, ...V.welcome(c.site, u.name, `${c.site}/confirm?t=${t}`) }).catch((e) => console.error('Welcome email was not sent:', e.message));
}
const boss = (c) => { if (member(c).role !== 'admin') throw new Stop(404, 'That page no dey.'); };
const KIND = { topic: 'topics', comment: 'comments', job: 'jobs', ad: 'ads', reply: 'story_comments', jobtalk: 'job_comments', adtalk: 'ad_comments' };
// Every kind of comment: the post it belongs to, and the address of that post.
const TALK = { comment: ['topic_id', '/t/', 'topics'], reply: ['story_id', '/stories/', 'stories'], jobtalk: ['job_id', '/jobs/', 'jobs'], adtalk: ['ad_id', '/market/', 'ads'] };
// The newest threads first, each one starting with its own first comment. The page shows the threads in the order they began.
const talkOf = (c, k, i) => db.all(`SELECT x.*,(SELECT w.name FROM ${KIND[k]} y JOIN users w ON w.id=y.user_id WHERE y.id=x.to_id) to_name,u.name,u.role,(SELECT count(*) FROM votes WHERE kind='${k}' AND target=x.id) votes,EXISTS(SELECT 1 FROM votes WHERE kind='${k}' AND target=x.id AND user_id=?) mine FROM ${KIND[k]} x JOIN users u ON u.id=x.user_id WHERE x.${TALK[k][0]}=? AND (x.hidden=0 OR ?=1 OR x.user_id=?) ORDER BY coalesce(x.root,x.id) DESC,x.id LIMIT 500`, uid(c), i, c.user?.role === 'admin' ? 1 : 0, uid(c));
const target = (f, kinds) => { const k = pick(f.kind, kinds, 'type'), i = id(f.id), x = db.get(`SELECT * FROM ${KIND[k]} WHERE id=?`, i); if (!x) throw new Stop(404, 'That post no dey again.'); return [k, i, x]; };
const listed = (k) => k === 'job' || k === 'ad'; // these have a status; topics and comments have a hidden flag
const isOpen = (x) => !!x && x.status === 'live' && x.expires > now();
const visible = (c, k, x) => { if (listed(k) ? x.status !== 'live' : x.hidden || (k === 'comment' && db.get('SELECT hidden FROM topics WHERE id=?', x.topic_id).hidden) || ((k === 'jobtalk' || k === 'adtalk') && !isOpen(db.get(`SELECT status,expires FROM ${TALK[k][2]} WHERE id=?`, x[TALK[k][0]])))) throw new Stop(404, 'That post no dey again.'); };
// Changes waiting for the admin: { title, cat, about, photos, thumb, at }, or { no: 1 } after the admin refused them.
const draftOf = (a) => { const d = a.draft ? JSON.parse(a.draft) : null; return d && !d.no ? d : null; };
const allPics = (a) => { const d = draftOf(a); return [...new Set([...JSON.parse(a.photos), a.thumb, ...(d ? [...d.photos, d.thumb] : [])].filter(Boolean))]; };
const adPics = (i) => { const a = db.get('SELECT photos,thumb,draft FROM ads WHERE id=?', i); return a ? allPics(a) : []; };
function drop(k, i) {
  const pics = k === 'ad' ? adPics(i) : [];
  db.tx(() => {
    const sub = { topic: 'comment', job: 'jobtalk', ad: 'adtalk' }[k];
    if (sub) for (const x of db.all(`SELECT id FROM ${KIND[sub]} WHERE ${TALK[sub][0]}=?`, i)) { db.run('DELETE FROM votes WHERE kind=? AND target=?', sub, x.id); db.run('DELETE FROM reports WHERE kind=? AND target=?', sub, x.id); }
    db.run('DELETE FROM votes WHERE kind=? AND target=?', k, i); db.run('DELETE FROM reports WHERE kind=? AND target=?', k, i); db.run(`DELETE FROM ${KIND[k]} WHERE id=?`, i);
  });
  wipe(pics);
}
// Removes a member and their private details. Their posts stay as "Former member", unless posts is true.
function erase(who, posts) {
  const u = who.id;
  if (posts) for (const k of ['topic', ...Object.keys(TALK)]) for (const x of db.all(`SELECT id FROM ${KIND[k]} WHERE user_id=?`, who.id)) drop(k, x.id);
  for (const k of ['ad', 'job']) for (const a of db.all(`SELECT id FROM ${KIND[k]} WHERE user_id=?`, u)) drop(k, a.id);
  db.tx(() => { for (const t of ['saves', 'votes', 'pollvotes', 'reports', 'sessions', 'resets', 'confirms', 'notices', 'messages', 'names', 'quiz_scores']) db.run(`DELETE FROM ${t} WHERE user_id=?`, u); db.run('DELETE FROM subscribers WHERE email=?', who.email); db.run('DELETE FROM letter_to WHERE email=?', who.email); db.run("UPDATE users SET email=NULL,pass=NULL,nkey=NULL,google=NULL,name='Former member '||id WHERE id=?", u); });
}
function topicPage(c, i, error, draft, to) {
  const t = db.get(`SELECT ${F} FROM topics t JOIN users u ON u.id=t.user_id WHERE t.id=?`, uid(c), i);
  if (!t || (t.hidden && c.user?.role !== 'admin' && t.user_id !== uid(c))) throw new Stop(404, 'That gist no dey again.');
  const comments = talkOf(c, 'comment', i);
  let poll = null;
  if (t.poll) { const o = JSON.parse(t.poll); poll = { opts: o, counts: o.map(() => 0), mine: db.get('SELECT opt FROM pollvotes WHERE topic_id=? AND user_id=?', i, uid(c))?.opt }; for (const r of db.all('SELECT opt,count(*) n FROM pollvotes WHERE topic_id=? GROUP BY opt', i)) poll.counts[r.opt] = r.n; }
  return V.topic(c, { t, comments, poll, error, draft, to });
}
function storyPage(c, i, error, draft, to) {
  const s = db.get('SELECT * FROM stories WHERE id=?', i); if (!s) throw new Stop(404, 'That story no dey again.');
  const comments = talkOf(c, 'reply', i);
  return V.story(c, s, { comments, error, draft, to });
}
// The owner and the admin can still open a job or an ad that is not public.
const canOpen = (c, x) => { if (!x || (x.status !== 'live' && !(c.user && (c.user.role === 'admin' || c.user.id === x.user_id)))) throw new Stop(404, 'That page no dey.'); return x; };
function jobPage(c, i, error, draft, to) {
  const j = db.get('SELECT j.*,u.role FROM jobs j JOIN users u ON u.id=j.user_id WHERE j.id=?', i); if (j && j.status === 'live' && j.expires < now()) j.status = 'closed'; canOpen(c, j);
  return V.job(c, { j, saved: !!db.get('SELECT 1 FROM saves WHERE user_id=? AND job_id=?', uid(c), i), comments: talkOf(c, 'jobtalk', i), error, draft, to });
}
function adPage(c, i, error, draft, to) {
  const a = db.get('SELECT a.*,u.name,u.created joined FROM ads a JOIN users u ON u.id=a.user_id WHERE a.id=?', i); if (a && a.status === 'live' && a.expires < now()) a.status = 'expired'; canOpen(c, a);
  return V.ad(c, a, { comments: talkOf(c, 'adtalk', i), error, draft, to });
}
// Anybody can read these comments, so phone numbers and email addresses stay out: buyers use the Chat button, and people apply through the job post.
const PHONE = /(?:(?<![\d,.])(?:\+|00)[\s.-]?[1-9](?:[\s().-]*\d){8,13}|(?<!\d)(?:234[\s.-]*|0[\s.-]*)[789][\s.-]*[01](?:[\s.-]*\d){8})(?!\d)/;
// A slow network makes people press the button again. The same words from the same person within ten minutes count once.
const twice = (c, table, col, i, body, to) => db.get(`SELECT id FROM ${table} WHERE ${col}=? AND user_id=? AND body=? AND created>?${to === undefined ? '' : ' AND to_id IS ?'} ORDER BY id DESC LIMIT 1`, i, c.user.id, body, now() - 6e5, ...(to === undefined ? [] : [to]))?.id;
const noContacts = (c, kind, body) => { if (c.user.role !== 'admin' && (PHONE.test(body.normalize('NFKC')) || /[^\s@]+@[^\s@]+\.[^\s@]+/.test(body))) throw new Stop(422, 'Everybody can read comments, so please remove the phone number or email address. ' + (kind === 'job' ? 'Apply through the job post.' : 'Buyers can use the Chat button.')); };
// People can change their own discussions and comments. The page then shows that the text was edited. A quick vote stays as it was, because people have voted on it.
function myPost(c, kind, i) {
  full(c); if (kind !== 'topic' && !Object.hasOwn(TALK, kind)) throw new Stop(404, 'That page no dey.');
  const x = db.get(`SELECT * FROM ${KIND[kind]} WHERE id=?`, i); if (!x) throw new Stop(404, 'That post no dey again.'); if (x.user_id !== c.user.id) throw new Stop(403, 'That one no be your own.');
  if (kind.endsWith('talk') && !isOpen(db.get(`SELECT status,expires FROM ${TALK[kind][2]} WHERE id=?`, x[TALK[kind][0]]))) throw new Stop(422, 'Comments are closed here, so this one can no longer be changed.');
  return x;
}
function savePost(c, f, kind, x) {
  const topic = kind === 'topic', body = need(f.body, 2, topic ? 5000 : 2000, topic ? 'The text' : 'Your comment'), title = topic ? need(f.title, 8, 120, 'The topic').replace(/\n/g, ' ') : '', cat = topic ? pick(f.cat, Object.keys(V.CATS), 'topic area') : '';
  noLinks(c, title, body); if (kind.endsWith('talk')) noContacts(c, kind.slice(0, -4), body); limit('edit:' + c.user.id, 60, HOUR);
  if (body !== x.body || (topic && (title !== x.title || cat !== x.cat))) db.tx(() => {
    if (topic) db.run('UPDATE topics SET title=?,cat=?,body=?,edited=? WHERE id=?', title, cat, body, now(), x.id); else db.run(`UPDATE ${KIND[kind]} SET body=?,edited=? WHERE id=?`, body, now(), x.id);
    db.run('DELETE FROM reports WHERE kind=? AND target=? AND done=1', kind, x.id); // the new text can be reported again
  });
  go(c, topic ? '/t/' + x.id : `${TALK[kind][1]}${x[TALK[kind][0]]}#c${x.id}`);
}
// Saves a comment, or an answer to one (f.to). Answers stay in one thread under its first comment, so the page never gets too narrow on a phone.
function addTalk(c, f, k, i, post, owner) {
  const [col, at] = TALK[k], table = KIND[k], kind = { comment: 'topic', reply: 'story', jobtalk: 'job', adtalk: 'ad' }[k], body = need(f.body, 2, 2000, f.to ? 'Your reply' : 'Your comment');
  const p = f.to ? db.get(`SELECT id,root,user_id,hidden FROM ${table} WHERE id=? AND ${col}=?`, id(f.to), i) : null; if (f.to && (!p || p.hidden)) throw new Stop(422, 'The comment you want to answer is no longer there. You can still post yours as a new comment.');
  const old = twice(c, table, col, i, body, p ? p.id : null); if (old) return go(c, `${at}${i}#c${old}`);
  noLinks(c, body); if (k.endsWith('talk')) noContacts(c, kind, body); limit('comment:' + c.user.id, 40, HOUR);
  const to = `${at}${i}#c${db.run(`INSERT INTO ${table}(${col},user_id,body,created,root,to_id) VALUES(?,?,?,?,?,?)`, i, c.user.id, body, now(), p ? p.root || p.id : null, p ? p.id : null).lastInsertRowid}`;
  tellPeople(c, kind, i, post.title, to, body, owner, p && p.user_id); go(c, to);
}
function listingTalk(c, f, kind, view) {
  full(c); const i = id(f.id);
  return again(c, (e) => view(c, i, e, f.body, f.to), () => {
    const x = db.get(`SELECT title,user_id,status,expires FROM ${TALK[kind + 'talk'][2]} WHERE id=?`, i); if (!isOpen(x)) throw new Stop(404, kind === 'job' ? 'That job no dey again.' : 'That ad no dey again.');
    addTalk(c, f, kind + 'talk', i, x, x.user_id);
  });
}
const adFields = (f) => [need(f.title, 3, 80, 'The title').replace(/\n/g, ' '), pick(f.cat, Object.keys(V.ADCATS), 'category'), need(f.price, 1, 40, 'Price').replace(/\n/g, ' '), pick(f.place, V.ADPLACES, 'location'), need(f.about, 15, 3000, 'The description'), phone(f.phone)];
// The seller can change an ad that is live, ended or waiting for review.
const myAd = (c, i) => { const a = db.get('SELECT * FROM ads WHERE id=?', i); if (!a || a.user_id !== c.user.id) throw new Stop(404, 'That ad no dey for your account.'); if (a.status !== 'live' && a.status !== 'pending') throw new Stop(422, 'This ad can no longer be changed. Post a new one.'); return a; };
function saveAd(c, f, a) {
  const v = adFields(f); noLinks(c, ...v); limit('adedit:' + c.user.id, 30, HOUR);
  const d = draftOf(a), had = allPics(a), first = JSON.parse(a.photos)[0], fresh = [], pics = []; let thumb = null;
  try {
    // A photo is either the name of one the ad already has, or a new picture.
    for (let n = 1; n <= 4; n++) { const x = String(f['photo' + n] || ''); if (!x) continue; if (PIC.test(x)) { if (had.includes(x) && !pics.includes(x)) pics.push(x); continue; } const [p] = savePhotos({ photo1: x }); fresh.push(p); pics.push(p); }
    if (pics.length) thumb = pics[0] === first ? a.thumb : d && pics[0] === d.photos[0] ? d.thumb : null;
    if (pics.length && f.thumb && !thumb && String(f.thumb).length < THUMB_MAX * 1.4) { try { [thumb] = savePhotos({ photo1: f.thumb }); fresh.push(thumb); } catch (e) { if (!(e instanceof Stop)) throw e; } }
    // A new seller's changed words or pictures wait for the admin, and the old version stays up. A new price, place or number shows at once.
    const same = v[0] === a.title && v[1] === a.cat && v[4] === a.about && JSON.stringify(pics) === a.photos, wait = a.status === 'live' && !same && c.user.role !== 'admin' && !trusted(c.user.id);
    if (wait) db.run('UPDATE ads SET price=?,place=?,phone=?,draft=?,edited=CASE WHEN price!=? OR place!=? THEN ? ELSE edited END WHERE id=?', v[2], v[3], v[5], JSON.stringify({ title: v[0], cat: v[1], about: v[4], photos: pics, thumb, at: now() }), v[2], v[3], now(), a.id);
    else db.run('UPDATE ads SET title=?,cat=?,price=?,place=?,about=?,phone=?,photos=?,thumb=?,draft=NULL,edited=? WHERE id=?', ...v, JSON.stringify(pics), thumb, now(), a.id);
    const keep = adPics(a.id); wipe(had.filter((x) => !keep.includes(x))); return wait ? 'wait' : a.status;
  } catch (e) { wipe(fresh); throw e; }
}
const STORIES = 'SELECT s.*,(SELECT count(*) FROM story_comments WHERE story_id=s.id AND hidden=0) replies FROM stories s ORDER BY s.id DESC LIMIT ';
const me = (c, x = {}) => V.account(c, { ...x, wait: nameWait(c.user.id), saved: db.all("SELECT j.* FROM saves s JOIN jobs j ON j.id=s.job_id WHERE s.user_id=? AND j.status='live' ORDER BY j.id DESC", c.user.id), jobs: db.all('SELECT * FROM jobs WHERE user_id=? ORDER BY id DESC LIMIT 50', c.user.id), topics: db.all('SELECT id,title FROM topics WHERE user_id=? ORDER BY id DESC LIMIT 50', c.user.id), ads: db.all('SELECT * FROM ads WHERE user_id=? ORDER BY id DESC LIMIT 50', c.user.id).map((x) => ({ ...x, status: x.status === 'live' && x.expires < now() ? 'expired' : x.status })) });
// Shows the form again with what the person typed when something is wrong.
const again = (c, view, fn) => { const bad = (e) => { if (!(e instanceof Stop) || ![422, 429].includes(e.code)) throw e; c.status = e.code; return view(e.message); }; try { const r = fn(); return r instanceof Promise ? r.catch(bad) : r; } catch (e) { return bad(e); } };

// ---- You Sabi? Five questions a day, the same five for everybody. The day changes at midnight in Nigeria.
db.tx(() => { for (const x of require('./lib/quiz')) db.run('INSERT OR IGNORE INTO quiz(key,q,options,why) VALUES(?,?,?,?)', x.key, x.q, JSON.stringify(x.options), x.why); });
const NEXT_UP = 'off, used IS NOT NULL, mine DESC, used, id'; // questions nobody has seen come first, and the admin's own before the rest
function quizDay() {
  const day = lagosDay(); let d = db.get('SELECT * FROM quiz_days WHERE day=?', day);
  if (!d) db.tx(() => {
    const ids = db.all(`SELECT id FROM quiz WHERE off=0 ORDER BY ${NEXT_UP} LIMIT 5`).map((x) => x.id); for (const i of ids) db.run('UPDATE quiz SET used=? WHERE id=?', day, i);
    db.run('INSERT INTO quiz_days(day,ids) VALUES(?,?)', day, JSON.stringify(ids)); d = { day, ids: JSON.stringify(ids), plays: 0, total: 0 };
  });
  // In the table, the right answer is always first. Here the four are mixed, in the same way for everybody.
  const list = JSON.parse(d.ids).map((i) => db.get('SELECT * FROM quiz WHERE id=?', i)).map((x) => ({ q: x.q, why: x.why, options: JSON.parse(x.options).map((text, k) => ({ text, right: k === 0, o: sha(`${day}:${x.id}:${k}`) })).sort((a, b) => (a.o < b.o ? -1 : 1)) }));
  return { ...d, list };
}
const marks = (d, a) => d.list.map((x, i) => !!x.options[+a[i]]?.right);
const saveScore = (c, d, a) => { const score = marks(d, a).filter(Boolean).length; db.run('INSERT OR IGNORE INTO quiz_scores VALUES(?,?,?,?,?)', c.user.id, d.day, a, score, now()); return score; };
// What this person answered today. Visitors have it in a cookie; if they sign in, it becomes their score, so nobody gets a second try.
function played(c, d) {
  const row = c.user && db.get('SELECT answers FROM quiz_scores WHERE user_id=? AND day=?', c.user.id, d.day); if (row) return row.answers;
  const [day, a] = String(c.cookies.hud_q || '').split('.'); if (day !== d.day || !/^[0-3]+$/.test(a || '') || a.length !== d.list.length) return '';
  if (c.user) { saveScore(c, d, a); cookie(c, 'hud_q', '', 0); } return a;
}
const plusDays = (day, n) => new Date(Date.parse(day + 'T12:00:00Z') + n * DAY).toISOString().slice(0, 10);
function quizPage(c, error, f = {}) {
  const d = quizDay(), a = played(c, d), week = plusDays(d.day, -((new Date(d.day + 'T12:00:00Z').getUTCDay() + 6) % 7)); let streak = 0, mine = null;
  if (c.user) { mine = db.get('SELECT coalesce(sum(score),0) n FROM quiz_scores WHERE user_id=? AND day>=?', c.user.id, week).n; const days = new Set(db.all('SELECT day FROM quiz_scores WHERE user_id=? ORDER BY day DESC LIMIT 400', c.user.id).map((x) => x.day)); while (days.has(plusDays(d.day, -streak))) streak++; }
  const board = db.all("SELECT u.id,u.name,sum(s.score) points,count(*) days FROM quiz_scores s JOIN users u ON u.id=s.user_id WHERE s.day>=? AND u.banned=0 AND u.verified=1 AND u.email IS NOT NULL AND u.role!='admin' GROUP BY u.id ORDER BY points DESC,max(s.at) LIMIT 10", week);
  return V.quiz(c, { d, a, marks: a ? marks(d, a) : [], error, f, board, mine, streak, lead: topics(c, { n: 1 })[0] });
}
const quizBrief = (c) => { const d = quizDay(), a = played(c, d); return { n: d.list.length, score: a ? marks(d, a).filter(Boolean).length : null }; };
const quizAdmin = (c, x = {}) => { const p = pageNo(c), r = db.all(`SELECT * FROM quiz ORDER BY ${NEXT_UP} LIMIT 31 OFFSET ?`, (p - 1) * 30); return V.quizAdmin(c, { ...x, p, more: r.length > 30, list: r.slice(0, 30).map((q) => ({ ...q, options: JSON.parse(q.options) })), fresh: db.get('SELECT count(*) n FROM quiz WHERE off=0 AND used IS NULL').n, today: quizDay() }); };

const GET = {
  '/': (c) => { const hot = topics(c, { n: 5 }); return V.home(c, { hot: hot.slice(0, 4), lead: hot[0], mood: moodData(c), jobs: jobList({ n: 3 }).slice(0, 3), ads: adList({ n: 4 }).slice(0, 4), quiz: quizBrief(c), stories: db.all(STORIES + 9) }); },
  '/community': (c) => { const s = c.url.searchParams, cat = Object.hasOwn(V.CATS, s.get('c') || '') ? s.get('c') : '', q = str(s.get('q'), 80), sort = s.get('s') === 'new' ? 'new' : 'hot', p = pageNo(c), r = topics(c, { cat, q, sort, p }); return V.community(c, { cat, q, sort, p, topics: r.slice(0, 20), more: r.length > 20 }); },
  '/new': (c) => { full(c); return V.newTopic(c, { cat: c.url.searchParams.get('c') }); },
  '/jobs': (c) => { const s = c.url.searchParams, q = str(s.get('q'), 80), place = V.PLACES.includes(s.get('place')) ? s.get('place') : '', p = pageNo(c), r = jobList({ q, place, p }); return V.jobs(c, { q, place, p, jobs: r.slice(0, 20), more: r.length > 20 }); },
  '/jobs/new': (c) => { full(c); return V.newJob(c); },
  '/market': (c) => { const s = c.url.searchParams, q = str(s.get('q'), 80), cat = Object.hasOwn(V.ADCATS, s.get('cat') || '') ? s.get('cat') : '', place = V.ADPLACES.includes(s.get('place')) ? s.get('place') : '', p = pageNo(c), r = adList({ q, cat, place, p }); return V.market(c, { q, cat, place, p, ads: r.slice(0, 20), more: r.length > 20 }); },
  '/market/new': (c) => { full(c); return V.newAd(c); },
  '/stories': (c) => V.stories(c, db.all(STORIES + 60)),
  '/search': (c) => { const q = str(c.url.searchParams.get('q'), 80); return V.search(c, { q, topics: q ? topics(c, { q }).slice(0, 20) : [], jobs: q ? jobList({ q }).slice(0, 20) : [], ads: q ? adList({ q, n: 8 }).slice(0, 8) : [] }); },
  '/join': (c) => c.user ? go(c, '/account') : V.auth(c, 'join', { next: local(c.url.searchParams.get('next')) }),
  '/auth/google': googleStart, '/auth/google/callback': googleReturn,
  '/join/google': (c) => { if (c.user) return go(c, '/'); const r = gRow(c); return r ? V.googleJoin(c, { name: r.name }, r.email) : go(c, '/join'); },
  '/login': (c) => c.user ? go(c, '/account') : V.auth(c, 'login', { next: local(c.url.searchParams.get('next')) }),
  '/account': (c) => { member(c); return me(c); },
  '/forgot': (c) => V.forgot(c),
  '/confirm': (c) => {
    const t = str(c.url.searchParams.get('t'), 100), back = local(c.url.searchParams.get('next'));
    if (t) {
      const r = db.get('SELECT x.user_id,x.back,u.verified FROM confirms x JOIN users u ON u.id=x.user_id WHERE x.token=? AND x.expires>?', sha(t), now());
      if (!r) return V.note(c, 'That link no longer works', 'It has expired, or a newer one was sent.', c.user && !c.unconfirmed ? ['/', 'Go home'] : ['/confirm', 'Get a new link']);
      // Mail programs open links by themselves to check them, so only the signed-in owner is confirmed at once. Anybody else presses a button first.
      if (!r.verified && r.user_id !== uid(c)) return V.confirmButton(c, t);
      return confirmed(c, r);
    }
    member(c); return c.unconfirmed ? V.confirm(c, { email: c.user.email, next: back }) : go(c, back);
  },
  '/reset': (c) => V.reset(c, str(c.url.searchParams.get('t'), 100)),
  '/contact': (c) => V.contactForm(c, c.user && c.user.role !== 'admin' ? { name: c.user.name, email: c.user.email } : {}),
  '/rules': V.rules, '/privacy': V.privacy, '/terms': V.terms,
  '/admin': (c) => { boss(c); return adminPage(c); },
  '/quiz': (c) => quizPage(c),
  '/admin/quiz': (c) => { boss(c); return quizAdmin(c); },
  '/admin/members': (c) => { boss(c); return membersPage(c); },
  '/admin/visitors': (c) => { boss(c); return visitorsPage(c); },
  '/admin/letter': (c) => { boss(c); return letterPage(c, { v: { stories: '1' } }); },
  '/robots.txt': (c) => { c.type = 'text/plain; charset=utf-8'; return `User-agent: *\nDisallow: /admin\nDisallow: /account\nDisallow: /search\nDisallow: /reset\nDisallow: /confirm\nDisallow: /auth\nSitemap: ${c.home}/sitemap.xml\n`; },
  '/sitemap.xml': (c) => { c.type = 'application/xml'; const u = ['/', '/community', '/quiz', '/jobs', '/market', '/stories', '/contact', '/rules', ...db.all('SELECT id FROM topics WHERE hidden=0 ORDER BY id DESC LIMIT 5000').map((t) => '/t/' + t.id), ...db.all("SELECT id FROM jobs WHERE status='live' AND expires>? LIMIT 5000", now()).map((t) => '/jobs/' + t.id), ...db.all("SELECT id FROM ads WHERE status='live' AND expires>? LIMIT 5000", now()).map((t) => '/market/' + t.id), ...db.all('SELECT id FROM stories LIMIT 5000').map((t) => '/stories/' + t.id)]; return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${u.map((x) => `<url><loc>${c.home}${x}</loc></url>`).join('')}</urlset>`; },
  '/health': (c) => { db.get('SELECT 1'); c.type = 'text/plain'; return 'ok'; }
};
const unread = () => db.get('SELECT count(*) n FROM messages WHERE done=0').n;
function confirmed(c, r) { db.run('UPDATE users SET verified=1 WHERE id=?', r.user_id); db.run('UPDATE subscribers SET confirmed=1 WHERE email=(SELECT email FROM users WHERE id=?)', r.user_id); if (uid(c) === r.user_id) c.unconfirmed = false; return V.note(c, 'Your email is confirmed', 'Thank you! You can now post, comment, vote and sell.', [r.back, r.back === '/' ? 'Go to HowUDey' : 'Continue']); }
const memberNames = (u) => ({ ...u, names: db.all('SELECT old,admin,at FROM names WHERE user_id=? ORDER BY id DESC LIMIT 10', u.id) });
const SHOW = { '': '', waiting: " AND verified=0 AND role!='admin'", suspended: ' AND banned=1' };
function membersPage(c) {
  const s = c.url.searchParams, q = str(s.get('q'), 100), show = Object.hasOwn(SHOW, s.get('show') || '') ? s.get('show') || '' : '', p = pageNo(c), x = q.toLowerCase(), a = q ? [x, x, x] : [];
  const r = db.all(`SELECT id,name,email,role,banned,verified,google IS NOT NULL google,created FROM users WHERE email IS NOT NULL${SHOW[show]}${q ? ` AND (${has(['name', 'email'])} OR id IN (SELECT user_id FROM names WHERE ${has(['old'])}))` : ''} ORDER BY id DESC LIMIT 51 OFFSET ?`, ...a, (p - 1) * 50);
  const n = (w) => db.get('SELECT count(*) n FROM users WHERE email IS NOT NULL' + w).n; return V.members(c, { q, show, p, more: r.length > 50, list: r.slice(0, 50), n: { all: n(''), waiting: n(SHOW.waiting), suspended: n(SHOW.suspended), week: n(' AND created>' + (now() - 7 * DAY)) } });
}
function adminPage(c, msg, x = {}) {
  const n = (s, ...a) => db.get('SELECT count(*) n FROM ' + s, ...a).n, m = str(c.url.searchParams.get('m'), 100), u = parseInt(c.url.searchParams.get('u'), 10) || 0;
  const reports = db.all('SELECT kind,target,count(*) n FROM reports WHERE done=0 GROUP BY kind,target ORDER BY n DESC LIMIT 100').map((r) => { const x = db.get(`SELECT x.*,u.name uname,u.id uid FROM ${KIND[r.kind]} x JOIN users u ON u.id=x.user_id WHERE x.id=?`, r.target); return x && { ...r, uid: x.uid, name: x.uname, hidden: listed(r.kind) ? x.status !== 'live' : x.hidden, text: (x.title || x.body).slice(0, 300), link: TALK[r.kind] ? `${TALK[r.kind][1]}${x[TALK[r.kind][0]]}#c${x.id}` : r.kind === 'job' ? '/jobs/' + x.id : r.kind === 'ad' ? '/market/' + x.id : '/t/' + x.id }; }).filter(Boolean);
  flush(); return V.admin(c, { msg, m, ...x, space: space(), keep: KEEP_FREE, changes: db.all("SELECT a.*,u.name,u.email FROM ads a JOIN users u ON u.id=a.user_id WHERE status='live' AND draft IS NOT NULL ORDER BY a.id LIMIT 100").map((a) => ({ ...a, d: draftOf(a) })).filter((a) => a.d), visitors: db.get('SELECT count(*) n FROM visit_people WHERE day=?', lagosDay()).n, mail: MAIL?.user, old: db.all('SELECT * FROM messages WHERE done=1 ORDER BY id DESC LIMIT 20'), messages: db.all('SELECT * FROM messages WHERE done=0 ORDER BY id DESC LIMIT 100'), members: u ? db.all('SELECT * FROM users WHERE id=? AND email IS NOT NULL', u).map(memberNames) : m ? db.all(`SELECT * FROM users WHERE email IS NOT NULL AND (${has(['name', 'email'])} OR id IN (SELECT user_id FROM names WHERE ${has(['old'])})) LIMIT 20`, m.toLowerCase(), m.toLowerCase(), m.toLowerCase()).map(memberNames) : [], reports,
    n: { users: n('users WHERE email IS NOT NULL'), topics: n('topics'), comments: n('comments') + n('story_comments') + n('job_comments') + n('ad_comments'), jobs: n("jobs WHERE status='live' AND expires>?", now()), moods: n('moods WHERE day=?', lagosDay()), subs: n('subscribers WHERE confirmed=1') },
    pending: db.all("SELECT j.*,u.name,u.email FROM jobs j JOIN users u ON u.id=j.user_id WHERE status='pending' ORDER BY j.id LIMIT 100"), pendingAds: db.all("SELECT a.*,u.name,u.email FROM ads a JOIN users u ON u.id=a.user_id WHERE status='pending' ORDER BY a.id LIMIT 100"), stories: db.all('SELECT id,title FROM stories ORDER BY id DESC LIMIT 30') });
}

const leaveList = (t) => { db.run('DELETE FROM subscribers WHERE token=?', t); db.run('DELETE FROM letter_to WHERE token=? AND state=0', t); };
const POST = {
  '/mood': (c, f) => {
    const m = Number(f.mood); if (!/^\d$/.test(f.mood) || !V.MOODS[m]) throw new Stop(422, 'Choose one mood.');
    limit('mood:' + c.ip, 600, HOUR);
    let v = c.cookies.hud_v; if (!/^[\w-]{43}$/.test(v || '')) { v = token(); cookie(c, 'hud_v', v, 365 * 86400); }
    db.run('INSERT INTO moods VALUES(?,?,?) ON CONFLICT DO UPDATE SET mood=excluded.mood', lagosDay(), sha(v), m); go(c, '/#mood');
  },
  '/join': (c, f) => again(c, (e) => V.auth(c, 'join', { ...f, next: local(f.next) }, e), async () => {
    const name = need(f.name, 2, 24, 'Name'), email = mail(f.email), pw = String(f.password || '');
    checkName(name);
    strong(pw, email);
    if (f.ok !== '1') throw new Stop(422, 'Please confirm your age and accept the terms.');
    noLinks(c, name); limit('join:' + c.ip, 60, HOUR);
    const h = await hash(pw);
    if (email === adminMail || db.get('SELECT 1 FROM users WHERE email=?', email)) throw new Stop(422, 'That email already has an account. Sign in instead.');
    freeName(name);
    const u = { id: db.run('INSERT INTO users(email,name,pass,created,verified) VALUES(?,?,?,?,?)', email, name, h, now(), MAIL ? 0 : 1).lastInsertRowid, email, name };
    signIn(c, u.id);
    if (f.news === '1') { db.run('INSERT OR IGNORE INTO subscribers(email,token,created) VALUES(?,?,?)', email, token(), now()); if (!MAIL) db.run('UPDATE subscribers SET confirmed=1 WHERE email=?', email); }
    try { sendWelcome(c, u, local(f.next)); } catch (e) { if (!(e instanceof Stop)) throw e; /* too many emails today: the person can ask again later */ }
    go(c, MAIL ? '/confirm?next=' + encodeURIComponent(local(f.next)) : local(f.next));
  }),
  '/join/google': (c, f) => { const r = gRow(c); if (!r) return go(c, '/join'); return again(c, (e) => V.googleJoin(c, f, r.email, e), () => {
    const name = need(f.name, 2, 24, 'Name'); checkName(name); if (f.ok !== '1') throw new Stop(422, 'Please confirm your age and accept the terms.');
    noLinks(c, name); limit('join:' + c.ip, 60, HOUR);
    if (db.get('SELECT 1 FROM users WHERE email=? OR google=?', r.email, r.google)) throw new Stop(422, 'That email already has an account. Sign in instead.');
    freeName(name);
    const ok = r.sure || !MAIL ? 1 : 0, u = { id: db.run('INSERT INTO users(email,name,pass,created,verified,google) VALUES(?,?,NULL,?,?,?)', r.email, name, now(), ok, r.google).lastInsertRowid, email: r.email, name };
    db.run('DELETE FROM gjoin WHERE google=?', r.google); cookie(c, 'hud_j', '', 0); signIn(c, u.id);
    if (f.news === '1') { db.run('INSERT OR IGNORE INTO subscribers(email,token,created) VALUES(?,?,?)', r.email, token(), now()); if (ok) db.run('UPDATE subscribers SET confirmed=1 WHERE email=?', r.email); }
    try { if (ok && MAIL) { limit('welcome', 500, DAY); later({ to: u.email, ...V.welcome(c.site, name, '') }); } else sendWelcome(c, u, r.back); } catch (e) { if (!(e instanceof Stop)) throw e; }
    go(c, ok ? r.back : '/confirm?next=' + encodeURIComponent(r.back));
  }); },
  '/login': (c, f) => again(c, (e) => V.auth(c, 'login', { email: f.email, next: local(f.next) }, e), async () => {
    const email = mail(f.email); limit('login:' + c.ip, 200, HOUR / 4); limit(`login:${email}:${c.ip}`, 10, HOUR / 4); limit('login:' + email, 100, HOUR / 4); // a stranger's wrong tries must not lock the real owner out
    const u = db.get('SELECT * FROM users WHERE email=?', email), ok = await check(String(f.password || '').slice(0, 200), u?.pass);
    if (!ok) throw new Stop(422, 'Email or password is not correct.');
    if (u.banned) throw new Stop(422, 'This account is suspended.');
    hits.delete('login:' + email); hits.delete(`login:${email}:${c.ip}`); signIn(c, u.id); go(c, local(f.next));
  }),
  '/logout': (c) => { if (c.cookies.hud_s) db.run('DELETE FROM sessions WHERE token=?', sha(c.cookies.hud_s)); cookie(c, 'hud_s', '', 0); go(c, '/'); },
  '/password': async (c, f) => {
    member(c); limit('pw:' + c.user.id, 10, HOUR);
    if (!await check(String(f.old || ''), c.user.pass)) { c.status = 422; return me(c, { error: 'Current password is not correct.' }); }
    const p = String(f.password || ''); try { strong(p, c.user.email); } catch (e) { c.status = 422; return me(c, { error: e.message }); }
    db.run('UPDATE users SET pass=? WHERE id=?', await hash(p), c.user.id); db.run('DELETE FROM sessions WHERE user_id=?', c.user.id); db.run('DELETE FROM resets WHERE user_id=?', c.user.id); signIn(c, c.user.id); return me(c, { msg: 'Password changed. Other devices are signed out.' });
  },
  '/confirm': (c, f) => {
    limit('confirm:' + c.ip, 60, HOUR);
    const r = db.get('SELECT user_id,back FROM confirms WHERE token=? AND expires>?', sha(String(f.token || '')), now()); if (!r) { c.status = 422; return V.note(c, 'That link no longer works', 'It has expired, or a newer one was sent.', ['/confirm', 'Get a new link']); }
    return confirmed(c, r);
  },
  '/confirm/send': (c, f) => { member(c); const back = local(f.next); if (!c.unconfirmed) return go(c, back); return again(c, (e) => V.confirm(c, { email: f.email, next: back }, e), () => {
    const email = mail(f.email), u = c.user; limit('confirm:' + c.ip, 60, HOUR); limit('resend:' + u.id, 5, HOUR);
    if (email !== u.email.toLowerCase()) {
      if (email === adminMail || db.get('SELECT 1 FROM users WHERE email=?', email)) throw new Stop(422, 'That email already has an account.');
      // Old links belong to the old address, so they must stop working.
      db.tx(() => { db.run('DELETE FROM confirms WHERE user_id=?', u.id); db.run('DELETE FROM resets WHERE user_id=?', u.id); db.run('UPDATE OR IGNORE subscribers SET email=? WHERE email=? AND confirmed=0', email, u.email); db.run('UPDATE users SET email=? WHERE id=? AND verified=0', email, u.id); }); u.email = email;
    }
    sendWelcome(c, u, back); return V.confirm(c, { email, next: back, sent: true });
  }); },
  '/forgot': (c, f) => again(c, (e) => V.forgot(c, f, e), () => {
    if (!MAIL) throw new Stop(404, 'That page no dey.');
    const email = mail(f.email); limit('forgot:' + c.ip, 60, HOUR); limit('forgot:' + email, 3, HOUR); limit('forgot', 500, DAY);
    // The answer is the same for every address, so nobody can use this page to find out who has an account.
    const u = db.get('SELECT * FROM users WHERE email=? AND banned=0', email);
    if (u) { const t = token(); db.run('INSERT INTO resets VALUES(?,?,?)', sha(t), u.id, now() + HOUR); sendMail({ to: u.email, subject: 'Choose a new HowUDey password', text: `Hello ${u.name},\n\nSomebody asked for a new password for your HowUDey account. Open this link to choose one:\n\n${c.site}/reset?t=${t}\n\nThe link works once, for 1 hour.\n\nIf you did not ask for this, ignore this email. Your password has not changed.\n\nHowUDey team\n${c.site}` }).catch((e) => console.error('Password email was not sent:', e.message)); }
    return V.note(c, 'Check your email', `If ${email} has a HowUDey account, we have sent it a link to choose a new password. The link works for 1 hour. Nothing after a few minutes? Check your spam folder.`, ['/login', 'Back to sign in']);
  }),
  '/reset': async (c, f) => {
    limit('reset:' + c.ip, 60, HOUR); const t = sha(String(f.token || '')), p = String(f.password || '');
    try { strong(p); } catch (e) { c.status = 422; return V.reset(c, str(f.token, 100), e.message); }
    const h = await hash(p), r = db.get('SELECT user_id FROM resets WHERE token=? AND expires>?', t, now()); if (!r) { c.status = 422; return V.note(c, 'That link no longer works', 'It has expired or was already used. Ask for a new one.', MAIL ? ['/forgot', 'Get a new link'] : ['/contact', 'Contact us']); }
    db.tx(() => { db.run('UPDATE users SET pass=?,verified=1 WHERE id=?', h, r.user_id); /* the link came by email, so the address is theirs */ db.run('DELETE FROM resets WHERE user_id=?', r.user_id); db.run('DELETE FROM sessions WHERE user_id=?', r.user_id); });
    const key = 'login:' + db.get('SELECT email FROM users WHERE id=?', r.user_id).email.toLowerCase(); hits.delete(key); hits.delete(`${key}:${c.ip}`);
    return V.note(c, 'Password saved', 'You can sign in with it now.', ['/login', 'Sign in']);
  },
  '/account/delete': async (c, f) => {
    member(c); limit('pw:' + c.user.id, 10, HOUR);
    if (c.user.role === 'admin') { c.status = 422; return me(c, { error: 'The admin account cannot be deleted here.' }); }
    if (c.user.pass ? !await check(String(f.password || ''), c.user.pass) : String(f.password || '').trim().toUpperCase() !== 'DELETE') { c.status = 422; return me(c, { error: c.user.pass ? 'Password is not correct.' : 'Type DELETE to remove your account.' }); }
    erase(c.user);
    cookie(c, 'hud_s', '', 0); c.user = null; return V.note(c, 'Account deleted', 'Go well. You can come back any time.', ['/', 'Go home']);
  },
  '/new': (c, f) => { full(c); return again(c, (e) => V.newTopic(c, f, e), () => {
    const title = need(f.title, 8, 120, 'The topic').replace(/\n/g, ' '), body = need(f.body, 2, 5000, 'The text'), cat = pick(f.cat, Object.keys(V.CATS), 'topic area');
    const o = [...new Set(str(f.poll, 400).split('\n').map((x) => x.trim()).filter(Boolean))]; if (o.length && (o.length < 2 || o.length > 4 || o.some((x) => x.length > 60))) throw new Stop(422, 'A quick vote needs 2 to 4 different answers, each under 60 characters.');
    const old = twice(c, 'topics', 'title', title, body); if (old) return go(c, '/t/' + old);
    noLinks(c, title, body, ...o); limit('topic:' + c.user.id, 8, HOUR);
    go(c, '/t/' + db.run('INSERT INTO topics(user_id,cat,title,body,poll,created) VALUES(?,?,?,?,?,?)', c.user.id, cat, title, body, o.length ? JSON.stringify(o) : null, now()).lastInsertRowid);
  }); },
  '/comment': (c, f) => { full(c); const i = id(f.id); return again(c, (e) => topicPage(c, i, e, f.body, f.to), () => {
    const t = db.get('SELECT hidden,title,user_id FROM topics WHERE id=?', i); if (!t || t.hidden) throw new Stop(404, 'That gist no dey again.');
    addTalk(c, f, 'comment', i, t, t.user_id);
  }); },
  '/story-comment': (c, f) => { full(c); const i = id(f.id); return again(c, (e) => storyPage(c, i, e, f.body, f.to), () => {
    const t = db.get('SELECT title FROM stories WHERE id=?', i); if (!t) throw new Stop(404, 'That story no dey again.');
    addTalk(c, f, 'reply', i, t, 0);
  }); },
  '/job-comment': (c, f) => listingTalk(c, f, 'job', jobPage),
  '/ad-comment': (c, f) => listingTalk(c, f, 'ad', adPage),
  '/edit': (c, f) => { const kind = String(f.kind || ''), x = myPost(c, kind, id(f.id)); return again(c, (e) => V.editPost(c, kind, { ...x, title: f.title, cat: f.cat, body: f.body }, e), () => savePost(c, f, kind, x)); },
  '/vote': (c, f) => { full(c); const [k, i, x] = target(f, ['topic', ...Object.keys(TALK)]); visible(c, k, x); limit('vote:' + c.user.id, 300, HOUR); if (!db.run('DELETE FROM votes WHERE kind=? AND target=? AND user_id=?', k, i, c.user.id).changes) db.run('INSERT INTO votes VALUES(?,?,?)', k, i, c.user.id); go(c, local(f.back)); },
  '/poll': (c, f) => { full(c); const i = id(f.id), t = db.get('SELECT poll,hidden FROM topics WHERE id=?', i), o = Number(f.opt); if (!t || t.hidden || !t.poll || !/^\d$/.test(f.opt) || o >= JSON.parse(t.poll).length) throw new Stop(404, 'That vote no dey.'); db.run('INSERT INTO pollvotes VALUES(?,?,?) ON CONFLICT DO UPDATE SET opt=excluded.opt', i, c.user.id, o); go(c, '/t/' + i); },
  '/report': (c, f) => {
    full(c); const [k, i, x] = target(f, Object.keys(KIND)); visible(c, k, x); limit('report:' + c.user.id, 30, HOUR);
    db.run('INSERT OR IGNORE INTO reports(kind,target,user_id,created) VALUES(?,?,?,?)', k, i, c.user.id, now());
    // Only accounts older than a day can hide a post, so nobody can do it with five fresh accounts. The admin sees every report at once.
    if (db.get("SELECT role FROM users WHERE id=?", x.user_id)?.role !== 'admin' && db.get('SELECT count(*) n FROM reports r JOIN users u ON u.id=r.user_id WHERE r.kind=? AND r.target=? AND r.done=0 AND u.created<?', k, i, now() - DAY).n >= 5) db.run(listed(k) ? `UPDATE ${KIND[k]} SET status='pending' WHERE id=?` : `UPDATE ${KIND[k]} SET hidden=1 WHERE id=?`, i);
    return V.note(c, 'Thank you', 'We will check it.', [k === 'job' ? '/jobs' : k === 'ad' ? '/market' : TALK[k] ? TALK[k][1] + x[TALK[k][0]] : '/community', 'Continue']);
  },
  '/delete': (c, f) => { member(c); const [k, i, x] = target(f, Object.keys(KIND)); if (x.user_id !== c.user.id && c.user.role !== 'admin') throw new Stop(403, 'That one no be your own.'); drop(k, i); go(c, TALK[k] ? TALK[k][1] + x[TALK[k][0]] : k === 'job' ? '/jobs' : k === 'ad' ? '/market' : '/community'); },
  '/save': (c, f) => { member(c); const i = id(f.id), j = db.get('SELECT status FROM jobs WHERE id=?', i); if (!j || j.status !== 'live') throw new Stop(404, 'That job no dey again.'); if (!db.run('DELETE FROM saves WHERE user_id=? AND job_id=?', c.user.id, i).changes) db.run('INSERT INTO saves VALUES(?,?)', c.user.id, i); go(c, '/jobs/' + i); },
  '/jobs/new': (c, f) => { full(c); return again(c, (e) => V.newJob(c, f, e), () => {
    const v = [need(f.title, 3, 90, 'Job title'), need(f.company, 2, 90, 'Employer'), pick(f.place, V.PLACES, 'location'), pick(f.type, V.TYPES, 'type'), need(f.pay, 2, 60, 'Pay'), need(f.about, 20, 4000, 'The description'), need(f.need, 5, 3000, 'What they need')];
    let a = str(f.apply, 300); if (/^https?:\/\//i.test(a)) { if (c.user.role !== 'admin') throw new Stop(422, 'Use an email address for applications. Web links are not allowed.'); try { a = new URL(a).href; } catch { throw new Stop(422, 'Check the application link.'); } } else a = mail(a);
    noLinks(c, ...v); limit('job:' + c.user.id, 10, DAY);
    db.run('INSERT INTO jobs(user_id,title,company,place,type,pay,about,need,apply,created) VALUES(?,?,?,?,?,?,?,?,?,?)', c.user.id, ...v, a, now());
    return V.note(c, 'Job received', 'We will check it before it goes up. You can follow its status on your account page.', ['/account', 'Open my account']);
  }); },
  '/market/new': (c, f) => { full(c); return again(c, (e) => V.newAd(c, f, e), () => {
    const v = adFields(f);
    if (f.ok !== '1') throw new Stop(422, 'Please confirm that your ad follows the selling rules.');
    if (db.get("SELECT count(*) n FROM ads WHERE user_id=? AND status IN ('live','pending') AND (expires IS NULL OR expires>?)", c.user.id, now()).n >= 20) throw new Stop(422, 'You have 20 open ads. Delete one or mark one as sold first.');
    noLinks(c, ...v); limit('ad:' + c.user.id, 10, DAY);
    const pics = savePhotos(f), live = trusted(c.user.id); let n, thumb = null;
    // The small copy is only a help: without it, the lists show the first photo itself.
    if (pics.length && f.thumb && String(f.thumb).length < THUMB_MAX * 1.4) { try { [thumb] = savePhotos({ photo1: f.thumb }); } catch (e) { if (!(e instanceof Stop)) { wipe(pics); throw e; } } }
    try { n = db.run('INSERT INTO ads(user_id,title,cat,price,place,about,phone,photos,thumb,status,approved,created,expires) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)', c.user.id, ...v, JSON.stringify(pics), thumb, live ? 'live' : 'pending', live ? 1 : 0, now(), live ? now() + 30 * DAY : null).lastInsertRowid; } catch (e) { wipe([...pics, thumb]); throw e; }
    if (live) return go(c, '/market/' + n);
    return V.note(c, 'Ad received', 'We will check it before it goes up. You can follow it on your account page.', ['/account', 'Open my account']);
  }); },
  '/market/edit': (c, f) => { full(c); const a = myAd(c, id(f.id)); return again(c, (e) => V.newAd(c, { ...f, id: a.id }, e, a), () => {
    if (saveAd(c, f, a) === 'live') return go(c, '/market/' + a.id);
    return V.note(c, 'Changes saved', db.get('SELECT status FROM ads WHERE id=?', a.id).status === 'live' ? 'We will check them soon. Until then, everybody still sees the old version of your ad.' : 'We will check your ad before it goes up.', ['/market/' + a.id, 'Back to my ad']);
  }); },
  '/market/status': (c, f) => {
    member(c); const i = id(f.id), x = db.get('SELECT * FROM ads WHERE id=? AND user_id=?', i, c.user.id); if (!x) throw new Stop(404, 'That ad no dey.');
    if (f.do === 'sold' && x.status === 'live') db.run("UPDATE ads SET status='sold' WHERE id=?", i);
    else if (f.do === 'renew' && x.status === 'live' && x.expires < now() + 7 * DAY) db.run('UPDATE ads SET expires=? WHERE id=?', now() + 30 * DAY, i);
    else throw new Stop(422, 'You cannot do that to this ad now.');
    go(c, '/account');
  },
  '/contact': (c, f) => again(c, (e) => V.contactForm(c, f, e), () => {
    const name = need(f.name, 2, 60, 'Your name').replace(/\n/g, ' '), email = mail(f.email), topic = pick(f.topic, Object.keys(V.CONTACT), 'subject'), body = need(f.body, 10, 3000, 'Your message');
    const thanks = () => V.note(c, 'Message sent', 'Thank you. We will reply to your email address.', ['/', 'Go home']);
    if (f.site) return thanks(); // only robots fill in the hidden box
    noLinks(c, name, body); limit('contact:' + c.ip, 30, HOUR); limit('contact:' + email, 5, HOUR); limit('contact', 1000, DAY);
    db.run('INSERT INTO messages(user_id,name,email,topic,body,created) VALUES(?,?,?,?,?,?)', c.user ? c.user.id : null, name, email, topic, body, now());
    let tell = !!MAIL; try { limit('notice', 100, DAY); } catch { tell = false; } // keeps room in the mailbox for password emails; every message is still in Admin
    if (tell) sendMail({ to: MAIL.user, replyTo: email, subject: 'New message on HowUDey', text: `From: ${name} (${email})\nAbout: ${V.CONTACT[topic]}\n\n${body}\n\nReply to this email, or open ${c.site}/admin#messages` }).catch((e) => console.error('Contact notice was not emailed:', e.message));
    return thanks();
  }),
  '/subscribe': (c, f) => {
    limit('sub:' + c.ip, 100, HOUR); const email = mail(f.email), known = !MAIL || (c.user && !c.unconfirmed && c.user.email.toLowerCase() === email);
    db.run('INSERT OR IGNORE INTO subscribers(email,token,created) VALUES(?,?,?)', email, token(), now());
    if (known) { db.run('UPDATE subscribers SET confirmed=1 WHERE email=?', email); return go(c, '/?sub=1#news'); }
    // Nobody can put somebody else on the list: the address is confirmed by email. The answer is the same for every address.
    const s = db.get('SELECT * FROM subscribers WHERE email=?', email);
    if (!s.confirmed) { try { limit('subs', 500, DAY); limit('sub:' + email, 3, HOUR); later({ to: email, ...V.joinListMail(c.site, `${c.site}/subscribed/${s.token}`) }); } catch (e) { if (!(e instanceof Stop)) throw e; } }
    go(c, '/?sub=2#news');
  },
  '/subscribed': (c, f) => { if (!db.run('UPDATE subscribers SET confirmed=1 WHERE token=?', String(f.t || '')).changes) throw new Stop(404, 'That link no longer works. Please subscribe again.'); return V.note(c, 'You are on the list', 'Thank you! The next HowUDey update will come to your inbox.', ['/', 'Go to HowUDey']); },
  '/quiet': (c, f) => { db.run('UPDATE users SET notify=0 WHERE nkey=?', String(f.t || '')); return V.note(c, 'Reply emails are off', 'You can turn them on again on your account page.', ['/', 'Go home']); },
  '/account/name': (c, f) => {
    member(c); const bad = (error) => { c.status = 422; return me(c, { error, name: str(f.name, 40) }); };
    if (c.user.role === 'admin') return bad('The admin name cannot be changed here.');
    if (nameWait(c.user.id)) return bad('You can change your name once every 30 days.');
    try { limit('name:' + c.user.id, 20, HOUR); c.user.name = rename(c, c.user, f.name, 0); } catch (e) { if (!(e instanceof Stop)) throw e; return bad(e.message); }
    return me(c, { msg: `Your name is now ${c.user.name}. Your old posts show it too.` });
  },
  '/account/notify': (c, f) => { member(c); db.run('UPDATE users SET notify=? WHERE id=?', f.on === '1' ? 1 : 0, c.user.id); c.user.notify = f.on === '1' ? 1 : 0; return me(c, { msg: f.on === '1' ? 'We will email you when somebody replies.' : 'Reply emails are off.' }); },
  '/unsubscribe': (c, f) => { leaveList(String(f.t || '')); return V.note(c, 'You are off the list', 'We will not email you again.', ['/', 'Go home']); },
  '/admin': async (c, f) => {
    boss(c); const i = id(f.id), done = (m) => adminPage(c, m);
    if (f.kind === 'job' && f.action === 'approve') { db.run("UPDATE jobs SET status='live',expires=? WHERE id=?", now() + 30 * DAY, i); db.run("UPDATE reports SET done=1 WHERE kind='job' AND target=?", i); return done('Job is live for 30 days.'); }
    if (f.kind === 'job' && f.action === 'reject') { db.run("UPDATE jobs SET status='rejected' WHERE id=?", i); db.run("UPDATE reports SET done=1 WHERE kind='job' AND target=?", i); return done('Job rejected.'); }
    if (f.kind === 'ad' && ['accept', 'refuse'].includes(f.action)) {
      const a = db.get('SELECT * FROM ads WHERE id=?', i), d = a && draftOf(a); if (!d || a.status !== 'live') throw new Stop(404, 'Those changes are no longer waiting.');
      if (String(d.at) !== f.at) { c.status = 422; return adminPage(c, '', { error: 'The seller changed this ad again after you opened the page. Please look at the new version.' }); }
      if (f.action === 'accept') db.run('UPDATE ads SET title=?,cat=?,about=?,photos=?,thumb=?,draft=NULL,edited=? WHERE id=?', d.title, d.cat, d.about, JSON.stringify(d.photos), d.thumb, now(), i); else db.run('UPDATE ads SET draft=? WHERE id=?', '{"no":1}', i);
      const keep = adPics(i); wipe(allPics(a).filter((x) => !keep.includes(x))); return done(f.action === 'accept' ? 'The new version is live.' : 'Changes refused. The old version stays up.');
    }
    if (f.kind === 'ad' && ['approve', 'reject', 'keep', 'remove'].includes(f.action)) {
      if (f.action === 'approve' && f.at !== undefined && f.at !== String(db.get('SELECT edited FROM ads WHERE id=?', i)?.edited || 0)) { c.status = 422; return adminPage(c, '', { error: 'The seller changed this ad after you opened the page. Please look at the new version.' }); }
      const yes = f.action === 'approve' || f.action === 'keep';
      if (yes) db.run("UPDATE ads SET status='live',approved=1,expires=max(coalesce(expires,0),?) WHERE id=? AND status!='sold'", now() + (f.action === 'approve' ? 30 : 7) * DAY, i); else { const o = db.get('SELECT user_id FROM ads WHERE id=?', i); if (o) { db.run("UPDATE ads SET status='rejected' WHERE id=?", i); db.run('UPDATE ads SET approved=0 WHERE user_id=?', o.user_id); } }
      db.run("UPDATE reports SET done=1 WHERE kind='ad' AND target=?", i); return done(yes ? 'Ad is live.' : 'Ad rejected.');
    }
    if (KIND[f.kind] && ['keep', 'remove'].includes(f.action)) { const keep = f.action === 'keep'; if (f.kind === 'job') db.run('UPDATE jobs SET status=? WHERE id=?', keep ? 'live' : 'rejected', i); else db.run(`UPDATE ${KIND[f.kind]} SET hidden=? WHERE id=?`, keep ? 0 : 1, i); db.run('UPDATE reports SET done=1 WHERE kind=? AND target=?', f.kind, i); return done(keep ? 'Kept.' : 'Hidden.'); }
    if (f.kind === 'story' && f.action === 'delete') { for (const x of db.all('SELECT id FROM story_comments WHERE story_id=?', i)) drop('reply', x.id); const s = db.get('SELECT img FROM stories WHERE id=?', i); db.run('DELETE FROM stories WHERE id=?', i); if (s) wipe([s.img]); return done('Story deleted.'); }
    if (f.kind === 'message' && f.action === 'reply') {
      const x = db.get('SELECT * FROM messages WHERE id=?', i); if (!x || !MAIL) throw new Stop(404, 'That message no dey.');
      const bad = (e) => { c.status = 422; return adminPage(c, '', { error: e, draft: { id: i, text: f.body } }); };
      if (x.done || sending.has(i)) return bad('That message was already answered.');
      let text; try { text = need(f.body, 2, 5000, 'Your reply'); limit('reply', 60, HOUR); } catch (e) { return bad(e.message); }
      sending.add(i);
      try { await sendMail({ to: x.email, copy: MAIL.user, subject: 'Your message to HowUDey', text: `${text}\n\nHowUDey team\n${c.site}\n\nYou wrote:\n${x.body.replace(/^/gm, '> ')}` }); } catch (e) { console.error('Reply was not sent:', e.message); return bad('Your reply was not sent. ' + e.message); } finally { sending.delete(i); }
      db.run('UPDATE messages SET done=1 WHERE id=?', i); c.unread = unread(); return done(`Reply sent to ${x.email}. A copy is in ${MAIL.user}.`);
    }
    if (f.kind === 'message' && f.action === 'done') { db.run('UPDATE messages SET done=1 WHERE id=?', i); c.unread = unread(); return done('Message marked as done.'); }
    if (f.kind === 'user') {
      const u = db.get('SELECT * FROM users WHERE id=?', i); if (!u || u.role === 'admin') throw new Stop(422, 'You cannot do that to this account.');
      if (f.action === 'ban') { db.run('UPDATE users SET banned=1 WHERE id=?', i); db.run('DELETE FROM sessions WHERE user_id=?', i); for (const t of ['jobs', 'ads']) db.run(`UPDATE ${t} SET status='rejected' WHERE user_id=? AND status IN ('live','pending')`, i); return done(u.name + ' is suspended. Their jobs and ads are off the site.'); }
      if (f.action === 'erase' && u.email) { erase(u, f.posts === '1'); return done(u.name + (f.posts === '1' ? ' and all their posts are deleted.' : ' is deleted. Their posts now show "Former member".')); }
      if (f.action === 'rename' && u.email) { try { return done(`${u.name} is now called ${rename(c, u, f.name, 1)}.`); } catch (e) { if (!(e instanceof Stop)) throw e; c.status = 422; return adminPage(c, '', { error: e.message }); } }
      if (f.action === 'verify') { db.run('UPDATE users SET verified=1 WHERE id=?', i); return done(u.name + ' is confirmed.'); }
      if (f.action === 'unban') { db.run('UPDATE users SET banned=0 WHERE id=?', i); return done(u.name + ' is restored.'); }
      if (f.action === 'reset' && u.email) { const t = token(); db.run('DELETE FROM resets WHERE user_id=?', i); db.run('INSERT INTO resets VALUES(?,?,?)', sha(t), i, now() + DAY); return done(`Send this link only to ${u.email}. It works once, for 24 hours: ${c.site}/reset?t=${t}`); }
    }
    throw new Stop(422, 'Unknown action.');
  },
  '/admin/story': (c, f) => { boss(c); const i = f.id ? id(f.id) : 0, old = i ? db.get('SELECT img FROM stories WHERE id=?', i) : null; if (i && !old) throw new Stop(404, 'That story no dey again.');
    return again(c, (e) => V.editStory(c, { ...f, id: i || '' }, e), () => {
      const v = [need(f.title, 5, 120, 'Headline').replace(/\n/g, ' '), pick(f.cat, Object.keys(V.CATS), 'topic'), pick(f.img, [...Object.keys(V.IMGS), ...(old ? [old.img] : [])], 'picture'), need(f.body, 20, 20000, 'Story')];
      const [own] = savePhotos({ photo1: f.photo1 }); if (own) v[2] = own;
      if (i) { db.run('UPDATE stories SET title=?,cat=?,img=?,body=?,edited=? WHERE id=?', ...v, now(), i); if (old.img !== v[2]) wipe([old.img]); return go(c, '/stories/' + i); }
      go(c, '/stories/' + db.run('INSERT INTO stories(title,cat,img,body,created) VALUES(?,?,?,?,?)', ...v, now()).lastInsertRowid);
    }); },
  '/quiz': (c, f) => {
    const d = quizDay(); if (played(c, d)) return go(c, '/quiz');
    if (f.day !== d.day) { c.status = 409; return quizPage(c, 'A new day don start, so these are new questions. Try them!'); }
    const a = d.list.map((x, i) => (/^[0-3]$/.test(f['q' + i] || '') ? f['q' + i] : '')).join(''); if (!d.list.length || a.length !== d.list.length) { c.status = 422; return quizPage(c, 'Please answer every question.', f); }
    limit('quiz:' + c.ip, 1000, HOUR); const score = marks(d, a).filter(Boolean).length;
    if (c.user) saveScore(c, d, a); else cookie(c, 'hud_q', `${d.day}.${a}`, 86400);
    db.run('UPDATE quiz_days SET plays=plays+1,total=total+? WHERE day=?', score, d.day); go(c, '/quiz#score');
  },
  '/admin/quiz': (c, f) => {
    boss(c); if (f.do === 'off' || f.do === 'on') { db.run('UPDATE quiz SET off=? WHERE id=?', f.do === 'off' ? 1 : 0, id(f.id)); return quizAdmin(c, { msg: f.do === 'off' ? 'Taken out. It will not be used again.' : 'The question is back in.' }); }
    try {
      const line = (v, a, b, n) => need(v, a, b, n).replace(/\n/g, ' '), q = line(f.q, 8, 160, 'The question'), o = ['right', 'w1', 'w2', 'w3'].map((k) => line(f[k], 1, 70, k === 'right' ? 'The right answer' : 'Each wrong answer')), why = line(f.why, 3, 240, 'The short why');
      if (new Set(o.map((x) => x.toLowerCase())).size !== 4) throw new Stop(422, 'The four answers must be different.');
      if (f.id) db.run('UPDATE quiz SET q=?,options=?,why=? WHERE id=?', q, JSON.stringify(o), why, id(f.id)); else db.run('INSERT INTO quiz(q,options,why,mine) VALUES(?,?,?,1)', q, JSON.stringify(o), why);
      return quizAdmin(c, { msg: f.id ? 'Question changed.' : 'Question added. It comes up in the next new quiz.' });
    } catch (e) { if (!(e instanceof Stop)) throw e; c.status = 422; return quizAdmin(c, { error: e.message, v: f }); }
  },
  '/admin/letter': async (c, f) => {
    boss(c); const bad = (e) => { c.status = 422; return letterPage(c, { v: f, error: e }); };
    if (f.do === 'stop') { const l = id(f.id); db.run("UPDATE letters SET status='stopped' WHERE id=? AND status='sending'", l); db.run("DELETE FROM letter_to WHERE letter=? AND EXISTS(SELECT 1 FROM letters WHERE id=? AND status='stopped')", l, l); return letterPage(c, { msg: 'Stopped. Emails that already went out cannot be called back.' }); }
    if (!MAIL) return bad('Set MAIL_PASSWORD in Render first.');
    let l; try { l = { subject: need(f.subject, 3, 120, 'The subject').replace(/\n/g, ' '), body: need(f.body, 20, 10000, 'The message'), stories: f.stories === '1' ? 1 : 0 }; } catch (e) { return bad(e.message); }
    if (f.do !== 'send') { try { limit('lettertest', 20, HOUR); await sendMail({ to: c.user.email, ...letterMail(l, '0'.repeat(43)), subject: '[TEST] ' + l.subject }); } catch (e) { return bad('The test was not sent. ' + e.message); } return letterPage(c, { v: f, msg: `Test sent to ${c.user.email}. Read it on your phone before you send it to everybody.` }); }
    if (f.sure !== '1') return bad('Tick the box to show that you have checked the test email.');
    if (db.get("SELECT 1 FROM letters WHERE status='sending'")) return bad('Another update is still going out. Wait for it to finish.');
    const n = db.get('SELECT count(*) n FROM subscribers WHERE confirmed=1').n; if (!n) return bad('Nobody is on the list yet.');
    db.tx(() => { const x = db.run("INSERT INTO letters(subject,body,stories,status,total,created) VALUES(?,?,?,'sending',?,?)", l.subject, l.body, l.stories, n, now()).lastInsertRowid; db.run('INSERT INTO letter_to(letter,email,token) SELECT ?,email,token FROM subscribers WHERE confirmed=1', x); });
    pump(100); return letterPage(c, { msg: `On its way to ${n} ${n === 1 ? 'person' : 'people'}. You can close this page.` });
  },
  '/admin/backup': (c) => { boss(c); const p = path.join(DATA, `backup-${token()}.db`); try { db.raw.exec(`VACUUM INTO '${p.replace(/'/g, "''")}'`); c.type = 'application/octet-stream'; c.file = `howudey-${lagosDay()}.db`; return fs.readFileSync(p); } finally { fs.rmSync(p, { force: true }); } },
  '/admin/subscribers': (c) => { boss(c); c.type = 'text/csv; charset=utf-8'; c.file = 'subscribers.csv'; const q = (s) => '"' + (/^[=+\-@]/.test(s) ? "'" : '') + s.replace(/"/g, '""') + '"'; return 'email,unsubscribe_link\n' + db.all('SELECT * FROM subscribers WHERE confirmed=1 ORDER BY created').map((s) => `${q(s.email)},${c.site}/unsubscribe/${s.token}`).join('\n'); }
};
function dynamic(c) {
  let m;
  if ((m = /^\/t\/(\d+)$/.exec(c.path))) return topicPage(c, id(m[1]));
  if ((m = /^\/stories\/(\d+)\/edit$/.exec(c.path))) { boss(c); const x = db.get('SELECT * FROM stories WHERE id=?', id(m[1])); if (!x) throw new Stop(404, 'That story no dey again.'); return V.editStory(c, x); }
  if ((m = /^\/stories\/(\d+)$/.exec(c.path))) return storyPage(c, id(m[1]));
  if ((m = /^\/jobs\/(\d+)$/.exec(c.path))) return jobPage(c, id(m[1]));
  if ((m = /^\/edit\/([a-z]+)\/(\d+)$/.exec(c.path))) return V.editPost(c, m[1], myPost(c, m[1], id(m[2])));
  if ((m = /^\/market\/(\d+)\/edit$/.exec(c.path))) { full(c); const a = myAd(c, id(m[1])), d = draftOf(a); return V.newAd(c, { ...a, ...d, ...Object.fromEntries((d ? d.photos : JSON.parse(a.photos)).map((x, n) => ['photo' + (n + 1), x])) }, '', a); }
  if ((m = /^\/market\/(\d+)$/.exec(c.path))) return adPage(c, id(m[1]));
  if ((m = /^\/photos\/([\w-]{22}\.jpg)$/.exec(c.path))) { try { const b = fs.readFileSync(path.join(PICS, m[1])); c.type = 'image/jpeg'; c.cache = 'private, max-age=2592000, immutable'; return b; } catch { throw new Stop(404, 'That photo no dey.'); } }
  if ((m = /^\/unsubscribe\/([\w-]{43})$/.exec(c.path))) return V.leave(c, m[1]);
  if ((m = /^\/quiet\/([\w-]{43})$/.exec(c.path))) return V.quiet(c, m[1]);
  if ((m = /^\/subscribed\/([\w-]{43})$/.exec(c.path))) return V.joinList(c, m[1]);
  throw new Stop(404, 'That page no dey.');
}

const MIME = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8' };
const STATIC = new Map(); (function walk(d, u) { for (const f of fs.readdirSync(d, { withFileTypes: true })) f.isDirectory() ? walk(path.join(d, f.name), u + f.name + '/') : STATIC.set(u + f.name, { body: fs.readFileSync(path.join(d, f.name)), type: MIME[path.extname(f.name)] || 'application/octet-stream' }); })(PUB, '/');
const ver = sha(Buffer.concat([...STATIC.values()].map((s) => s.body))).slice(0, 10);
const HEAD = { 'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'", 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Opener-Policy': 'same-origin', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()', ...(PROD ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}) };

async function readForm(req, max) {
  if (!/^application\/x-www-form-urlencoded/i.test(req.headers['content-type'] || '')) throw new Stop(415, 'Wrong form type.');
  const parts = []; let n = 0;
  // Too much data: read and drop the rest, so the person sees a message and not a broken page.
  for await (const b of req) { n += b.length; if (n <= max) parts.push(b); else { parts.length = 0; if (n > 8e6) { req.destroy(); break; } } }
  if (n > max) throw new Stop(413, 'That is too much to send at once. Use fewer or smaller photos.');
  return Object.fromEntries(new URLSearchParams(Buffer.concat(parts).toString('utf8')));
}
async function handle(req, res) {
  const c = { method: req.method === 'HEAD' ? 'GET' : req.method, set: [], status: 200, type: 'text/html; charset=utf-8', v: ver, home: siteUrl(), mail: !!MAIL, google: !!GOOGLE && !/FBAN|FBAV|Instagram|; wv\)/.test(req.headers['user-agent'] || ''), contact: MAIL ? MAIL.user : str(E.CONTACT_EMAIL, 200), user: null, cookies: {} };
  let out;
  try {
    const host = req.headers.host || 'localhost';
    try { c.url = new URL(req.url, 'http://local'); c.path = c.url.pathname; } catch { c.url = new URL('http://local/'); throw new Stop(400, 'Bad address.'); }
    // On Render's own address, links use that address. On howudey.com they use SITE_URL.
    c.site = (OWN && OWN.host === host ? OWN.origin : E.SITE_URL || 'http://' + host).replace(/\/+$/, '');
    const s = STATIC.get(c.path);
    if (s && c.method === 'GET') { res.writeHead(200, { ...HEAD, 'Content-Type': s.type, 'Content-Length': s.body.length, 'Cache-Control': c.url.search || /woff2|jpg/.test(c.path) ? 'public, max-age=31536000, immutable' : 'public, max-age=3600' }); return res.end(req.method === 'HEAD' ? undefined : s.body); }
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean); c.ip = (IPH && String(req.headers[IPH] || '').trim()) || (HOPS && xff[Math.max(0, xff.length - HOPS)]) || req.socket.remoteAddress;
    for (const p of (req.headers.cookie || '').split(';')) { const i = p.indexOf('='); if (i > 0) c.cookies[p.slice(0, i).trim()] = p.slice(i + 1).trim(); }
    if (c.cookies.hud_s) c.user = db.get('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>? AND u.banned=0', sha(c.cookies.hud_s), now()) || null;
    if (c.user?.role === 'admin') c.unread = unread();
    c.unconfirmed = !!MAIL && !!c.user && !c.user.verified && c.user.role !== 'admin';
    if (c.method === 'GET' && c.path !== '/health' && c.site !== c.home && OWN?.host === host && now() >= MOVE) c.redirect = c.home + c.path + c.url.search;
    else if (c.method === 'GET') out = await (Object.hasOwn(GET, c.path) ? GET[c.path](c) : dynamic(c));
    else if (c.method === 'POST') {
      // The "Unsubscribe" button that mail programs show sends this without a website. The secret code in the address is the proof.
      const quick = /^\/(unsubscribe|quiet)\/([\w-]{43})$/.exec(c.path);
      if (quick) { req.resume(); limit('quick:' + c.ip, 300, HOUR); if (quick[1] === 'quiet') db.run('UPDATE users SET notify=0 WHERE nkey=?', quick[2]); else leaveList(quick[2]); res.writeHead(200, { ...HEAD, 'Content-Type': 'text/plain' }); return res.end('Done'); }
      let from; try { from = new URL(req.headers.origin).host; } catch { /* none */ }
      if (from !== host) throw new Stop(403, 'This form came from another site. Open HowUDey and try again.');
      if (!Object.hasOwn(POST, c.path)) throw new Stop(404, 'That page no dey.');
      c.form = await readForm(req, (c.path === '/market/new' || c.path === '/market/edit') && c.user ? 27e5 : c.path === '/admin/story' && c.user?.role === 'admin' ? 8e5 : 1e5); out = await POST[c.path](c, c.form);
    } else throw new Stop(405, 'Not allowed.');
  } catch (e) {
    if (!(e instanceof Stop)) { console.error(new Date().toISOString(), req.method, c.path, e); e = new Stop(500, 'Something spoil for our side. Try again soon.'); }
    if (e.code === 401) c.redirect = e.to || '/login?next=' + encodeURIComponent(e.next);
    else { c.status = e.code; c.type = 'text/html; charset=utf-8'; c.file = null; out = V.note(c, e.code === 404 ? 'We no see am' : 'Wahala small', e.message, ['/', 'Go home']); }
  }
  const h = { ...HEAD, 'Cache-Control': (c.status === 200 && c.cache) || 'no-store', 'Content-Type': c.type }; if (c.set.length) h['Set-Cookie'] = c.set; if (c.file) h['Content-Disposition'] = `attachment; filename="${c.file}"`;
  if (c.redirect) { h.Location = c.redirect; c.status = 303; out = ''; }
  try { countVisit(c, req, String(req.headers.host || '').toLowerCase()); } catch (e) { console.error('Visit count:', e.message); }
  const b = Buffer.isBuffer(out) ? out : Buffer.from(String(out ?? '')); h['Content-Length'] = b.length; res.writeHead(c.status, h); res.end(req.method === 'HEAD' ? undefined : b);
}

function tidy() {
  // Ads that ended two months ago are removed with their photos.
  for (const a of db.all("SELECT id FROM ads WHERE (status IN ('live','sold') AND expires<?) OR (status='rejected' AND created<?)", now() - 60 * DAY, now() - 120 * DAY)) drop('ad', a.id);
  db.run('DELETE FROM messages WHERE created<?', now() - 365 * DAY);
  flush(); const d = lagosDay();
  for (const x of db.all('SELECT DISTINCT day FROM visit_people WHERE day<?', d)) { db.run('UPDATE visit_days SET visitors=(SELECT count(*) FROM visit_people WHERE day=?) WHERE day=?', x.day, x.day); db.run('DELETE FROM visit_people WHERE day=?', x.day); }
  db.run('UPDATE visit_days SET salt=NULL WHERE day<?', d); db.run('DELETE FROM visit_pages WHERE day<?', lagosDay(now() - 90 * DAY)); db.run('DELETE FROM visit_days WHERE day<?', lagosDay(now() - 730 * DAY));
  db.run('DELETE FROM notices WHERE at<?', now() - 2 * DAY); db.run('DELETE FROM subscribers WHERE confirmed=0 AND created<?', now() - 30 * DAY);
  const t = now(); db.run('DELETE FROM sessions WHERE expires<?', t); db.run('DELETE FROM resets WHERE expires<?', t); db.run('DELETE FROM gjoin WHERE expires<?', t); db.run('DELETE FROM confirms WHERE expires<?', t);
  // Accounts that were never confirmed are removed after 30 days. They could not post, so nothing else goes.
  if (MAIL) for (const u of db.all("SELECT * FROM users WHERE verified=0 AND email IS NOT NULL AND role!='admin' AND created<? LIMIT 200", t - 30 * DAY)) erase(u);
  db.run("UPDATE moods SET visitor='x'||lower(hex(randomblob(16))) WHERE day<? AND visitor NOT LIKE 'x%'", lagosDay());
  for (const [k, h] of hits) if (h.until < t) hits.delete(k);
}
async function start() {
  if (adminMail && E.ADMIN_PASSWORD) {
    if (E.ADMIN_PASSWORD.length < 12) throw new Error('ADMIN_PASSWORD must have 12 characters or more.');
    const u = db.get('SELECT * FROM users WHERE email=?', adminMail);
    if (!u) db.run("INSERT INTO users(email,name,pass,role,created,verified) VALUES(?,'HowUDey team',?,'admin',?,1)", adminMail, await hash(E.ADMIN_PASSWORD), now());
  } else if (!db.get("SELECT 1 FROM users WHERE role='admin'")) console.warn('No admin yet. Set ADMIN_EMAIL and ADMIN_PASSWORD, then restart.');
  const boss = db.get("SELECT id FROM users WHERE role='admin'");
  if (boss && !db.get('SELECT 1 FROM topics') && db.raw.prepare('PRAGMA user_version').get().user_version === 0) { for (const [cat, t, b, p] of require('./lib/starters')) db.run('INSERT INTO topics(user_id,cat,title,body,poll,created) VALUES(?,?,?,?,?,?)', boss.id, cat, t, b, p ? JSON.stringify(p) : null, now()); db.raw.exec('PRAGMA user_version=1'); }
  tidy(); setInterval(tidy, 10 * 60e3).unref(); setInterval(flush, 20e3).unref(); pump(5000 * !E.MAIL_GAP + 200);
  const server = http.createServer((q, r) => handle(q, r).catch((e) => { console.error(e); if (!r.headersSent) r.writeHead(500); r.end(); }));
  server.requestTimeout = 30e3; server.listen(Number(E.PORT) || 3000, E.HOST || undefined, () => console.log('HowUDey is running on port ' + server.address().port));
  const stop = () => { stopping = true; if (!inflight) clearTimeout(pumping); server.close(async () => { await inflight; flush(); db.raw.close(); process.exit(0); }); // an email on its way is finished first
    server.closeIdleConnections(); setTimeout(() => process.exit(0), 15e3).unref(); }; process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
start().catch((e) => { console.error(e.message); process.exit(1); });
