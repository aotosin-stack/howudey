'use strict';
// Database: one SQLite file in DATA_DIR. Tables are created on first start.
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs'), path = require('node:path');

module.exports = function open(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const raw = new DatabaseSync(path.join(dir, 'howudey.db'));
  raw.exec(`
PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=4000;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, email TEXT UNIQUE COLLATE NOCASE, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass TEXT, role TEXT NOT NULL DEFAULT 'member', banned INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS names(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, old TEXT NOT NULL COLLATE NOCASE, admin INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS names_user ON names(user_id);
CREATE INDEX IF NOT EXISTS names_old ON names(old);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS resets(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS confirms(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, back TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS gjoin(token TEXT PRIMARY KEY, google TEXT NOT NULL, email TEXT NOT NULL, name TEXT NOT NULL, sure INTEGER NOT NULL, back TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS topics(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), cat TEXT NOT NULL, title TEXT NOT NULL,
  body TEXT NOT NULL, poll TEXT, hidden INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS topics_cat ON topics(cat, created);
CREATE TABLE IF NOT EXISTS comments(id INTEGER PRIMARY KEY, topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id), body TEXT NOT NULL, hidden INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS comments_topic ON comments(topic_id);
CREATE TABLE IF NOT EXISTS votes(kind TEXT NOT NULL, target INTEGER NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY(kind, target, user_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS pollvotes(topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE, user_id INTEGER NOT NULL, opt INTEGER NOT NULL, PRIMARY KEY(topic_id, user_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS reports(kind TEXT NOT NULL, target INTEGER NOT NULL, user_id INTEGER NOT NULL, created INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(kind, target, user_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS jobs(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), title TEXT NOT NULL, company TEXT NOT NULL, place TEXT NOT NULL,
  type TEXT NOT NULL, pay TEXT NOT NULL, about TEXT NOT NULL, need TEXT NOT NULL, apply TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created INTEGER NOT NULL, expires INTEGER);
CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status, expires);
CREATE TABLE IF NOT EXISTS saves(user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, PRIMARY KEY(user_id, job_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS moods(day TEXT NOT NULL, visitor TEXT NOT NULL, mood INTEGER NOT NULL, PRIMARY KEY(day, visitor)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS stories(id INTEGER PRIMARY KEY, title TEXT NOT NULL, cat TEXT NOT NULL, img TEXT NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS ads(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), title TEXT NOT NULL, cat TEXT NOT NULL, price TEXT NOT NULL, place TEXT NOT NULL,
  about TEXT NOT NULL, phone TEXT NOT NULL, photos TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'pending', approved INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, expires INTEGER);
CREATE INDEX IF NOT EXISTS ads_status ON ads(status, expires);
CREATE TABLE IF NOT EXISTS story_comments(id INTEGER PRIMARY KEY, story_id INTEGER NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id), body TEXT NOT NULL, hidden INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS story_comments_story ON story_comments(story_id);
CREATE TABLE IF NOT EXISTS job_comments(id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id), body TEXT NOT NULL, hidden INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS job_comments_job ON job_comments(job_id);
CREATE TABLE IF NOT EXISTS ad_comments(id INTEGER PRIMARY KEY, ad_id INTEGER NOT NULL REFERENCES ads(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id), body TEXT NOT NULL, hidden INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ad_comments_ad ON ad_comments(ad_id);
CREATE TABLE IF NOT EXISTS quiz(id INTEGER PRIMARY KEY, key TEXT UNIQUE, q TEXT NOT NULL, options TEXT NOT NULL, why TEXT NOT NULL, mine INTEGER NOT NULL DEFAULT 0, off INTEGER NOT NULL DEFAULT 0, used TEXT);
CREATE TABLE IF NOT EXISTS quiz_days(day TEXT PRIMARY KEY, ids TEXT NOT NULL, plays INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS quiz_scores(user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, day TEXT NOT NULL, answers TEXT NOT NULL, score INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(user_id, day)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS quiz_scores_day ON quiz_scores(day);
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT NOT NULL, email TEXT NOT NULL, topic TEXT NOT NULL, body TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS notices(user_id INTEGER NOT NULL, kind TEXT NOT NULL, target INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(user_id, kind, target)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS letters(id INTEGER PRIMARY KEY, subject TEXT NOT NULL, body TEXT NOT NULL, stories INTEGER NOT NULL, status TEXT NOT NULL, total INTEGER NOT NULL, sent INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, error TEXT, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS letter_to(letter INTEGER NOT NULL REFERENCES letters(id) ON DELETE CASCADE, email TEXT NOT NULL, token TEXT NOT NULL, state INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(letter, token)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS visit_days(day TEXT PRIMARY KEY, salt TEXT, views INTEGER NOT NULL DEFAULT 0, visitors INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS visit_people(day TEXT NOT NULL, who TEXT NOT NULL, PRIMARY KEY(day, who)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS visit_pages(day TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(day, kind, name)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS subscribers(email TEXT PRIMARY KEY COLLATE NOCASE, token TEXT NOT NULL UNIQUE, created INTEGER NOT NULL);
`);
  // Added later: remembers when a story was changed.
  if (!raw.prepare('PRAGMA table_info(stories)').all().some((c) => c.name === 'edited')) raw.exec('ALTER TABLE stories ADD COLUMN edited INTEGER');
  // Added later: email confirmation. Everybody who joined before it counts as confirmed.
  if (!raw.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'verified')) raw.exec('BEGIN; ALTER TABLE users ADD COLUMN verified INTEGER NOT NULL DEFAULT 0; UPDATE users SET verified=1; COMMIT');
  // Added later: reply emails can be turned off, and newsletter addresses are confirmed. People already on the list stay on it.
  if (!raw.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'notify')) raw.exec('BEGIN; ALTER TABLE users ADD COLUMN notify INTEGER NOT NULL DEFAULT 1; ALTER TABLE users ADD COLUMN nkey TEXT; ALTER TABLE subscribers ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 0; UPDATE subscribers SET confirmed=1; COMMIT');
  // Added later: sign in with Google. The number is Google's own ID for the account.
  if (!raw.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'google')) raw.exec('BEGIN; ALTER TABLE users ADD COLUMN google TEXT; CREATE UNIQUE INDEX users_google ON users(google) WHERE google IS NOT NULL; COMMIT');
  // Added later: a small copy of an ad's first photo, for the lists.
  if (!raw.prepare('PRAGMA table_info(ads)').all().some((c) => c.name === 'thumb')) raw.exec('ALTER TABLE ads ADD COLUMN thumb TEXT');
  // Added later: sellers can edit an ad.
  if (!raw.prepare('PRAGMA table_info(ads)').all().some((c) => c.name === 'edited')) raw.exec('ALTER TABLE ads ADD COLUMN edited INTEGER');
  // Added later: changes to a live ad that wait for the admin. Everybody sees the old version until then.
  if (!raw.prepare('PRAGMA table_info(ads)').all().some((c) => c.name === 'draft')) raw.exec('ALTER TABLE ads ADD COLUMN draft TEXT');
  // Added later: people can edit their discussions and comments.
  for (const t of ['topics', 'comments', 'story_comments', 'job_comments', 'ad_comments']) if (!raw.prepare(`PRAGMA table_info(${t})`).all().some((c) => c.name === 'edited')) raw.exec(`ALTER TABLE ${t} ADD COLUMN edited INTEGER`);
  // Added later: answers to a comment. root is the comment at the top of the thread, to_id is the one that was answered.
  for (const t of ['comments', 'story_comments', 'job_comments', 'ad_comments']) if (!raw.prepare(`PRAGMA table_info(${t})`).all().some((c) => c.name === 'root')) raw.exec(`BEGIN; ALTER TABLE ${t} ADD COLUMN root INTEGER; ALTER TABLE ${t} ADD COLUMN to_id INTEGER; COMMIT`);
  const cache = new Map();
  const prep = (sql) => { let s = cache.get(sql); if (!s) cache.set(sql, (s = raw.prepare(sql))); return s; };
  return {
    raw,
    get: (sql, ...a) => prep(sql).get(...a),
    all: (sql, ...a) => prep(sql).all(...a),
    run: (sql, ...a) => prep(sql).run(...a),
    tx(fn) { raw.exec('BEGIN IMMEDIATE'); try { const r = fn(); raw.exec('COMMIT'); return r; } catch (e) { raw.exec('ROLLBACK'); throw e; } }
  };
};
