// Small extras only. Every page and form also works without JavaScript.
document.addEventListener('submit', (e) => {
  const f = e.target;
  if (f.dataset.confirm && !confirm(f.dataset.confirm)) return e.preventDefault();
  if (f.method === 'post' && !f.getAttribute('action').startsWith('/admin/')) { if (f.dataset.sent) return e.preventDefault(); f.dataset.sent = '1'; }
});
addEventListener('pageshow', () => document.querySelectorAll('form[data-sent]').forEach((f) => delete f.dataset.sent));

// Reply boxes: one open at a time, ready to type in.
document.addEventListener('toggle', (e) => { const d = e.target; if (!d.open || !d.matches('.rep')) return; document.querySelectorAll('.rep[open]').forEach((x) => { if (x !== d && !x.querySelector('textarea').value.trim()) x.open = false; }); d.querySelector('textarea').focus(); }, true);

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

// Ad photos and story pictures: make them small on the phone before sending, to save data.
{
  const f = document.querySelector('form[data-photos]'), max = f && Number(f.dataset.photos), kb = f && Number(f.dataset.kb) * 1000;
  if (f && window.createImageBitmap) {
    const box = f.querySelector('.photos'), pick = f.querySelector('#pics'), row = f.querySelector('.thumbs'), list = [];
    box.hidden = false;
    const put = (name, v) => { const h = document.createElement('input'); h.type = 'hidden'; h.name = name; h.value = v; f.append(h); };
    const code = (c, q) => c.toDataURL('image/jpeg', q).split(',')[1].replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    // A small copy of the first photo, so lists load fast. The ad also works without it.
    const src = (p) => p.endsWith('.jpg') ? '/photos/' + p : 'data:image/jpeg;base64,' + p.replace(/-/g, '+').replace(/_/g, '/'); // one the ad already has, or a new one
    let turn = 0;
    const small = () => {
      const me = ++turn; f.querySelectorAll('input[name=thumb]').forEach((x) => x.remove()); if (max === 1 || !list.length) return;
      const im = new Image(); im.onload = () => {
        if (me !== turn) return;
        const k = Math.min(1, Math.max(480 / im.width, 360 / im.height)), w = Math.min(480, Math.round(im.width * k)), h = Math.min(360, Math.round(im.height * k)), c = document.createElement('canvas'); c.width = Math.max(1, w); c.height = Math.max(1, h);
        const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(im, (w - im.width * k) / 2, (h - im.height * k) / 2, im.width * k, im.height * k); put('thumb', code(c, .72));
      };
      im.src = src(list[0]);
    };
    const draw = () => {
      row.replaceChildren(...list.map((p, i) => { const d = document.createElement('div'), b = document.createElement('button'); b.type = 'button'; b.textContent = 'Remove'; b.setAttribute('aria-label', 'Remove photo ' + (i + 1)); b.onclick = () => { list.splice(i, 1); draw(); }; const im = new Image(); im.alt = 'Photo ' + (i + 1); im.src = src(p); d.append(im, b); return d; }));
      f.querySelectorAll('input[name^=photo]').forEach((x) => x.remove());
      list.forEach((p, i) => put('photo' + (i + 1), p)); small();
    };
    f.querySelectorAll('.kept').forEach((x) => { list.push(x.value); x.remove(); }); draw();
    const shrink = async (file) => {
      const bmp = await createImageBitmap(file);
      for (const [size, q] of [[1280, .8], [1100, .7], [900, .6], [700, .5], [600, .4]]) {
        const k = Math.min(1, size / Math.max(bmp.width, bmp.height)), c = document.createElement('canvas'); c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
        const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(bmp, 0, 0, c.width, c.height);
        const s = c.toDataURL('image/jpeg', q).split(',')[1]; if (s.length * .75 < kb) return s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      }
      throw new Error('too big');
    };
    pick.onchange = async () => {
      const files = [...pick.files], btn = f.querySelector('button.btn'); pick.value = ''; let bad = 0; btn.disabled = true;
      for (const x of files) { if (max === 1) list.length = 0; if (list.length >= max) { bad++; continue; } try { list.push(await shrink(x)); } catch { bad++; } }
      btn.disabled = false; draw(); if (bad) row.append(Object.assign(document.createElement('p'), { textContent: max > 1 && list.length >= max ? 'You can add ' + max + ' photos.' : 'One photo could not be opened. Try another.' }));
    };
  }
}

// The top box on the home page: one story after another. It waits while somebody points at it, and stops for good once they choose.
{
  const box = document.querySelector('.hero'), dots = box && box.querySelector('.dots');
  if (dots) {
    const all = [...box.querySelectorAll('.slide')], dot = [...dots.querySelectorAll('.dot')], stop = dots.querySelector('.stop');
    let at = 0, run = !matchMedia('(prefers-reduced-motion: reduce)').matches, wait = false, x0 = null;
    const load = (n) => { const im = all[n].querySelector('img'); if (im.dataset.src) { im.src = im.dataset.src; delete im.dataset.src; } return im; };
    const show = (n) => { at = (n + all.length) % all.length; load(at); all.forEach((s, i) => { s.classList.toggle('on', i === at); s.inert = i !== at; dot[i].toggleAttribute('aria-current', i === at); }); };
    const set = (on) => { run = on; stop.classList.toggle('off', !on); stop.setAttribute('aria-label', on ? 'Stop the changing stories' : 'Start the changing stories'); };
    dot.forEach((d, i) => { d.onclick = () => { set(false); show(i); }; });
    stop.onclick = () => { set(!run); if (run) { wait = false; show(at + 1); } };
    box.onmouseenter = () => { wait = true; }; box.onmouseleave = () => { wait = false; };
    box.addEventListener('focusin', (e) => { if (e.target !== stop) wait = true; }); box.addEventListener('focusout', () => { wait = false; });
    box.addEventListener('touchstart', (e) => { x0 = e.touches[0].clientX; }, { passive: true });
    box.addEventListener('touchend', (e) => { const d = e.changedTouches[0].clientX - x0; if (Math.abs(d) > 45) { set(false); show(at + (d < 0 ? 1 : -1)); } }, { passive: true });
    set(run); dots.hidden = false;
    // The next picture is fetched two seconds early, and shown only once it is ready.
    let left = 6;
    setInterval(() => {
      if (!run || wait || document.hidden || box.getBoundingClientRect().bottom < 0) return;
      const n = (at + 1) % all.length; left--; if (left === 2) load(n);
      if (left <= 0) { if (load(n).complete || left < -8) { show(n); left = 6; } }
    }, 1000);
  }
}

// Share menu: copy the link, or open the phone's own share list (Instagram, TikTok, Snapchat and the rest).
document.querySelectorAll('[data-copy]').forEach((b) => {
  b.hidden = false;
  b.onclick = async () => {
    try { await navigator.clipboard.writeText(b.dataset.copy); const said = b.parentNode.querySelector('.said'); said.textContent = b.dataset.said || 'Link copied'; setTimeout(() => { said.textContent = ''; }, 2500); }
    catch { const i = document.createElement('input'); i.value = b.dataset.copy; i.readOnly = true; i.setAttribute('aria-label', 'Link'); b.replaceWith(i); i.select(); }
  };
});
if (navigator.share) document.querySelectorAll('[data-share]').forEach((b) => { b.hidden = false; b.onclick = () => navigator.share({ title: b.dataset.text, text: b.dataset.text, url: b.dataset.share }).catch(() => {}); });
