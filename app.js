// Small extras only. Every page and form also works without JavaScript.
document.addEventListener('submit', (e) => {
  const f = e.target;
  if (f.dataset.confirm && !confirm(f.dataset.confirm)) return e.preventDefault();
  if (f.method === 'post' && !f.getAttribute('action').startsWith('/admin/')) { if (f.dataset.sent) return e.preventDefault(); f.dataset.sent = '1'; }
});
addEventListener('pageshow', () => document.querySelectorAll('form[data-sent]').forEach((f) => delete f.dataset.sent));
