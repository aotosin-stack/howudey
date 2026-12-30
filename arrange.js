'use strict';
// GitHub's file picker drops folders. If the files were uploaded in one pile, this puts them back where the site expects them.
const fs = require('node:fs'), path = require('node:path');
const want = {
  lib: ['db.js', 'html.js', 'logo.js', 'quiz.js', 'starters.js', 'views.js'],
  public: ['app.js', 'sw.js', 'style.css', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png', 'og.png', 'email-logo.png', 'jakarta.woff2', 'jakarta-ext.woff2', 'font-license.txt'],
  'public/img': ['hero.jpg', 'music.jpg', 'football.jpg', 'bridge.jpg', 'jollof.jpg', 'london.jpg']
};
const missing = [];
for (const [dir, files] of Object.entries(want)) {
  fs.mkdirSync(path.join(__dirname, dir), { recursive: true });
  for (const f of files) {
    const to = path.join(__dirname, dir, f), from = path.join(__dirname, f);
    if (fs.existsSync(from)) fs.copyFileSync(from, to); else if (!fs.existsSync(to)) missing.push(dir + '/' + f);
  }
}
if (missing.length) { console.error('These files are missing from GitHub:\n' + missing.join('\n')); process.exit(1); }
console.log('All site files are in place.');
