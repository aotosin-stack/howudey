// Keeps pictures, fonts and styling on the phone to save data. Pages always come fresh from the site and are never stored.
const STORE = 'howudey-2';
const OFFLINE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>No network | HowUDey</title><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#3b0a78;color:#fff;font:18px/1.5 system-ui,sans-serif"><div style="padding:24px;text-align:center"><h1 style="font-size:30px;margin:0 0 8px">Network don go</h1><p style="margin:0 0 20px">Check your data or Wi-Fi, then try again.</p><a href="" style="display:inline-block;padding:13px 24px;border-radius:12px;background:#ffc21a;color:#2b0659;font-weight:800;text-decoration:none">Try again</a></div></body></html>`;
addEventListener('install', () => skipWaiting());
addEventListener('activate', (e) => e.waitUntil(caches.delete('howudey-1').then(() => clients.claim())));
addEventListener('fetch', (e) => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== location.origin) return;
  if (r.mode === 'navigate') return e.respondWith(fetch(r).catch(() => new Response(OFFLINE, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } })));
  if (!/\.(css|js|jpg|woff2)$/.test(u.pathname) || u.pathname === '/sw.js' || u.pathname.startsWith('/photos/')) return;
  e.respondWith((async () => {
    const c = await caches.open(STORE), hit = await c.match(r); if (hit) return hit;
    const res = await fetch(r);
    if (res.ok) { const copy = res.clone(); e.waitUntil(c.delete(r, { ignoreSearch: true }).then(() => c.put(r, copy)).catch(() => {})); }
    return res;
  })());
});
