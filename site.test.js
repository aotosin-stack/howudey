'use strict';
const { test, before, after } = require('node:test'), assert = require('node:assert/strict'), { spawn } = require('node:child_process'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const PORT = 4100 + process.pid % 800, B = 'http://localhost:' + PORT, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-'));
let proc;
const boot = () => new Promise((ok, no) => { proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, PORT, DATA_DIR: dir, NODE_ENV: '', ADMIN_EMAIL: 'boss@example.com', ADMIN_PASSWORD: 'a-long-admin-pass' } }); proc.stdout.on('data', ok); proc.stderr.on('data', (d) => console.error(String(d))); proc.on('exit', no); });
const kill = () => new Promise((r) => { proc.removeAllListeners('exit'); proc.on('exit', r); proc.kill(); });
before(boot); after(async () => { await kill(); fs.rmSync(dir, { recursive: true }); });
class Person {
  jar = {};
  async go(p, form, extra = {}) {
    const r = await fetch(B + p, { redirect: 'manual', method: form ? 'POST' : 'GET', body: form && new URLSearchParams(form), headers: { origin: B, cookie: Object.entries(this.jar).map((x) => x.join('=')).join('; '), ...extra } });
    for (const c of r.headers.getSetCookie()) { const [k, v] = c.split(';')[0].split('='); this.jar[k] = v; }
    return { code: r.status, to: r.headers.get('location'), body: await r.text(), h: r.headers };
  }
  join(name) { return this.go('/join', { name, email: name.toLowerCase().replace(/\W/g, '') + '@example.com', password: 'password-1234', ok: '1', next: '/' }); }
}
const ada = new Person(), obi = new Person(), boss = new Person(), guest = new Person();
let topic;
const JOB = { title: 'Junior accountant', company: 'Test Ltd', place: 'Lagos', type: 'Full time', pay: '₦220,000 a month', about: 'Record daily sales and prepare reports.', need: 'Spreadsheet skills', apply: 'https://example.com/apply' };

test('public pages open', async () => { for (const p of ['/', '/community', '/community?c=food&s=new', '/jobs', '/stories', '/search?q=jollof', '/join', '/login', '/rules', '/privacy', '/terms', '/robots.txt', '/sitemap.xml', '/health', '/style.css', '/t/1']) assert.equal((await guest.go(p)).code, 200, p); assert.equal((await guest.go('/nope')).code, 404); assert.equal((await guest.go('/t/99999999999999999999')).code, 404); assert.equal((await guest.go('/../server.js')).code, 404); assert.equal((await guest.go('/%2e%2e%2fserver.js')).code, 404); });
test('join, sign out and sign in', async () => {
  assert.equal((await ada.join('Ada')).to, '/'); assert.equal((await obi.join('Obi')).code, 303);
  assert.equal((await new Person().join('ada')).code, 422); assert.equal((await new Person().join('HowUDey Admin')).code, 422);
  assert.equal((await new Person().go('/join', { name: 'Fake', email: 'boss@example.com', password: 'password-1234', ok: '1' })).code, 422);
  await ada.go('/logout', { x: 1 }); assert.match((await ada.go('/account')).to, /^\/login/);
  assert.equal((await ada.go('/login', { email: 'ada@example.com', password: 'wrong' })).code, 422);
  assert.equal((await ada.go('/login', { email: 'ADA@example.com', password: 'password-1234', next: '//evil.com' })).to, '/');
  assert.equal((await boss.go('/login', { email: 'boss@example.com', password: 'a-long-admin-pass', next: '/admin' })).to, '/admin');
});
test('discussion, vote, comment and text safety', async () => {
  const r = await ada.go('/new', { title: 'Is <script>alert(1)</script> safe?', body: 'Hello "world" & co', cat: 'tech', poll: 'Yes\nNo' }); assert.equal(r.code, 303); topic = r.to.match(/\d+/)[0];
  const p = await obi.go(r.to); assert.ok(!p.body.includes('<script>alert(1)')); assert.match(p.body, /&lt;script&gt;/);
  await obi.go('/vote', { kind: 'topic', id: topic, back: r.to }); assert.match((await obi.go(r.to)).body, /&#9650; 1/);
  await obi.go('/vote', { kind: 'topic', id: topic, back: r.to }); assert.match((await obi.go(r.to)).body, /&#9650; 0/);
  await obi.go('/poll', { id: topic, opt: '1' }); assert.match((await obi.go(r.to)).body, /100%/); assert.equal((await obi.go('/poll', { id: topic, opt: '3' })).code, 404);
  assert.match((await obi.go('/comment', { id: topic, body: 'E safe <b>die</b>' })).to, /#c1$/); assert.match((await guest.go(r.to)).body, /E safe &lt;b&gt;/);
  assert.equal((await guest.go('/comment', { id: topic, body: 'hi there' })).to, '/login?next=' + encodeURIComponent('/t/' + topic));
});
test('people cannot delete or manage what is not theirs', async () => {
  assert.equal((await obi.go('/delete', { kind: 'topic', id: topic })).code, 403); assert.equal((await obi.go('/admin')).code, 404);
  for (const p of ['/admin', '/admin/backup', '/admin/subscribers', '/admin/story']) assert.equal((await obi.go(p, { action: 'approve', kind: 'job', id: 1 })).code, 404);
  assert.equal((await ada.go('/vote', { kind: 'topic', id: topic }, { origin: 'http://evil.com' })).code, 403); assert.equal((await ada.go('/vote', { kind: 'topic', id: topic }, { origin: 'null' })).code, 403);
  assert.equal((await ada.go('/vote', { kind: 'users', id: 1 })).code, 422);
});
test('jobs wait for approval', async () => {
  assert.equal((await obi.go('/jobs/new', { ...JOB, apply: 'javascript:alert(1)' })).code, 422); assert.equal((await obi.go('/jobs/new', JOB)).code, 200);
  assert.ok(!(await guest.go('/jobs')).body.includes('Junior accountant')); assert.equal((await guest.go('/jobs/1')).code, 404); assert.equal((await obi.go('/jobs/1')).code, 200);
  assert.match((await boss.go('/admin')).body, /Junior accountant/); await boss.go('/admin', { action: 'approve', kind: 'job', id: 1 });
  assert.match((await guest.go('/jobs?q=ACCOUNT&place=Lagos')).body, /Junior accountant/); assert.ok(!(await guest.go('/jobs?place=Kano')).body.includes('Junior accountant'));
  await ada.go('/save', { id: 1 }); assert.match((await ada.go('/account')).body, /Junior accountant/);
});
test('mood counts each visitor once', async () => { await guest.go('/mood', { mood: 0 }); await guest.go('/mood', { mood: 1 }); await ada.go('/mood', { mood: 1 }); const h = (await guest.go('/')).body; assert.match(h, /2 people have answered/); assert.match(h, /100%/); assert.equal((await guest.go('/mood', { mood: 9 })).code, 422); });
test('reports hide after five people, admin restores', async () => {
  await obi.go('/report', { kind: 'topic', id: topic }); await obi.go('/report', { kind: 'topic', id: topic }); assert.equal((await guest.go('/t/' + topic)).code, 200);
  for (const n of ['P one', 'P two', 'P three', 'P four']) { const p = new Person(); await p.join(n); await p.go('/report', { kind: 'topic', id: topic }); }
  assert.equal((await guest.go('/t/' + topic)).code, 404); assert.equal((await obi.go('/comment', { id: topic, body: 'still here' })).code, 404);
  await boss.go('/admin', { action: 'keep', kind: 'topic', id: topic }); assert.equal((await guest.go('/t/' + topic)).code, 200);
});
test('password reset link and suspension', async () => {
  const id = (await boss.go('/admin?m=obi')).body.match(/value="user"><input type="hidden" name="id" value="(\d+)"/)[1];
  const t = (await boss.go('/admin', { action: 'reset', kind: 'user', id })).body.match(/reset\?t=([\w-]{43})/)[1];
  assert.equal((await guest.go('/reset', { token: t, password: 'brand-new-pass' })).code, 200); assert.equal((await guest.go('/reset', { token: t, password: 'brand-new-pass' })).code, 422);
  assert.match((await obi.go('/account')).to, /login/); assert.equal((await obi.go('/login', { email: 'obi@example.com', password: 'brand-new-pass' })).code, 303);
  await boss.go('/admin', { action: 'ban', kind: 'user', id }); assert.match((await obi.go('/account')).to, /login/); assert.equal((await obi.go('/login', { email: 'obi@example.com', password: 'brand-new-pass' })).code, 422);
});
test('stories, email list and backup', async () => {
  const s = await boss.go('/admin/story', { title: 'First story', cat: 'music', img: 'music', body: 'A real story with enough words.' }); assert.match((await guest.go(s.to)).body, /First story/); assert.match((await guest.go('/')).body, /First story/);
  await guest.go('/subscribe', { email: 'fan@example.com' }); const csv = (await boss.go('/admin/subscribers', { x: 1 })).body; const l = csv.match(/\/unsubscribe\/[\w-]+/)[0];
  assert.match((await guest.go(l)).body, /take me off/); await guest.go('/unsubscribe', { t: l.split('/')[2] }); assert.ok(!(await boss.go('/admin/subscribers', { x: 1 })).body.includes('fan@'));
  assert.match((await boss.go('/admin/backup', { x: 1 })).body.slice(0, 15), /SQLite format 3/);
});
test('delete account removes personal data', async () => { assert.equal((await ada.go('/account/delete', { password: 'no' })).code, 422); assert.equal((await ada.go('/account/delete', { password: 'password-1234' })).code, 200); assert.match((await guest.go('/t/' + topic)).body, /Former member/); assert.equal((await ada.go('/login', { email: 'ada@example.com', password: 'password-1234' })).code, 422); });
test('repeated wrong passwords are stopped', async () => { let r; for (let i = 0; i < 12; i++) r = await guest.go('/login', { email: 'boss@example.com', password: 'x' + i }); assert.equal(r.code, 429); });
test('data survives a restart', async () => { await kill(); await boot(); assert.match((await guest.go('/t/' + topic)).body, /safe\?/); assert.match((await guest.go('/')).body, /2 people have answered/); });
