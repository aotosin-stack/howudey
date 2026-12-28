// Small extras only. Every page and form also works without JavaScript.
document.addEventListener('submit', (e) => {
  const f = e.target;
  if (f.dataset.confirm && !confirm(f.dataset.confirm)) return e.preventDefault();
  if (f.method === 'post' && !f.getAttribute('action').startsWith('/admin/')) { if (f.dataset.sent) return e.preventDefault(); f.dataset.sent = '1'; }
});
addEventListener('pageshow', () => document.querySelectorAll('form[data-sent]').forEach((f) => delete f.dataset.sent));

// Phone extras: works-offline message, and an offer to put HowUDey on the home screen.
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
{
  const get = (k) => { try { return localStorage.getItem(k); } catch { return null; } }, put = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };
  const app = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const visits = Number(get('hud_visits') || 0) + 1; put('hud_visits', visits);
  const ok = !app && !get('hud_noinstall') && visits > 2;
  const offer = (text, label, run) => {
    if (document.querySelector('.install')) return;
    const box = document.createElement('div'); box.className = 'install'; box.setAttribute('role', 'region'); box.setAttribute('aria-label', 'Add to home screen');
    const p = document.createElement('p'); p.textContent = text; box.append(p);
    if (run) { const b = document.createElement('button'); b.className = 'btn yellow'; b.textContent = label; b.onclick = () => { box.remove(); run(); }; box.append(b); }
    const no = document.createElement('button'); no.className = 'no'; no.textContent = run ? 'Not now' : 'Got it'; no.onclick = () => { put('hud_noinstall', '1'); box.remove(); }; box.append(no);
    document.body.append(box);
  };
  addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); if (ok) offer('Put HowUDey on your phone. It opens like an app.', 'Add it', () => e.prompt()); });
  if (ok && /iPhone|iPod/.test(navigator.userAgent)) offer('Put HowUDey on your phone: tap Share, then "Add to Home Screen".');
}
