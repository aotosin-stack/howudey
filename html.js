'use strict';
// html`...` escapes every value unless it is already html`...` output.
class Safe { constructor(s) { this.s = s; } toString() { return this.s; } }
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const show = (v) => v == null || v === false || v === true ? '' : v instanceof Safe ? v.s : Array.isArray(v) ? v.map(show).join('') : esc(v);
const html = (p, ...v) => new Safe(p.reduce((o, s, i) => o + show(v[i - 1]) + s));
module.exports = { html, raw: (s) => new Safe(s) };
