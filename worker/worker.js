// ============================================================================
// المكتبة الإسلامية الشاملة — Telegram book-search bot
// Cloudflare Worker: webhook + Mini App API + crawler ingest, D1 storage.
// Bindings: DB (D1). Secrets: BOT_TOKEN, INGEST_SECRET, WEBHOOK_SECRET,
// ADMIN_SETUP_CODE. Vars: MINIAPP_URL, BOT_USERNAME, MAIN_CHANNEL.
// Bump on every Mini App change: Telegram's WebView caches pages per URL,
// so the web_app links carry ?v= to force a fresh load after each deploy.
const APP_VERSION = '20261228y';   // لازم يساوي نسخة الميني آب (كاش-باستر)
function miniUrl(env, extra) {
  return env.MINIAPP_URL + '?v=' + APP_VERSION + (extra ? '&' + extra : '');
}
// ============================================================================

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    title_norm TEXT NOT NULL,
    file_name TEXT DEFAULT '',
    author TEXT DEFAULT '',
    author_norm TEXT DEFAULT '',
    ext TEXT DEFAULT '',
    size_bytes INTEGER DEFAULT 0,
    channel TEXT DEFAULT '',
    message_id INTEGER DEFAULT 0,
    link TEXT DEFAULT '',
    file_id TEXT DEFAULT '',
    delivery TEXT DEFAULT 'link',
    created_at INTEGER DEFAULT (unixepoch()),
    UNIQUE(channel, message_id, title_norm)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_files_title ON files(title_norm)`,
  `CREATE INDEX IF NOT EXISTS idx_files_created ON files(created_at DESC)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(title_norm, author_norm, content='')`,
  `CREATE TRIGGER IF NOT EXISTS files_fts_ai AFTER INSERT ON files BEGIN
     INSERT INTO files_fts(rowid, title_norm, author_norm) VALUES (new.id, new.title_norm, new.author_norm);
   END`,
  `CREATE TRIGGER IF NOT EXISTS files_fts_ad AFTER DELETE ON files BEGIN
     INSERT INTO files_fts(files_fts, rowid, title_norm, author_norm) VALUES('delete', old.id, old.title_norm, old.author_norm);
   END`,
  `CREATE TRIGGER IF NOT EXISTS files_fts_au AFTER UPDATE OF title_norm, author_norm ON files BEGIN
     INSERT INTO files_fts(files_fts, rowid, title_norm, author_norm) VALUES('delete', old.id, old.title_norm, old.author_norm);
     INSERT INTO files_fts(rowid, title_norm, author_norm) VALUES (new.id, new.title_norm, new.author_norm);
   END`,
  `CREATE TABLE IF NOT EXISTS channels (
    username TEXT PRIMARY KEY,
    bot_member INTEGER DEFAULT 0,
    active INTEGER DEFAULT 1,
    added_at INTEGER DEFAULT (unixepoch()),
    last_message_id INTEGER DEFAULT 0,
    backfill_cursor INTEGER DEFAULT 0,
    file_count INTEGER DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS forced_channels (
    username TEXT PRIMARY KEY,
    active INTEGER DEFAULT 1
  )`,
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`,
  `CREATE TABLE IF NOT EXISTS users (
    user_id INTEGER PRIMARY KEY,
    first_name TEXT DEFAULT '',
    username TEXT DEFAULT '',
    is_admin INTEGER DEFAULT 0,
    blocked INTEGER DEFAULT 0,
    first_seen INTEGER DEFAULT (unixepoch()),
    last_seen INTEGER DEFAULT (unixepoch())
  )`,
  `CREATE TABLE IF NOT EXISTS broadcasts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    admin_id INTEGER,
    kind TEXT DEFAULT 'text',
    text TEXT DEFAULT '',
    file_id TEXT DEFAULT '',
    status TEXT DEFAULT 'pending',
    cursor INTEGER DEFAULT 0,
    sent INTEGER DEFAULT 0,
    failed INTEGER DEFAULT 0,
    blocked INTEGER DEFAULT 0,
    err_tally TEXT DEFAULT '',
    created_at INTEGER DEFAULT (unixepoch())
  )`,
  `CREATE TABLE IF NOT EXISTS broadcast_sent (
    bid INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    sent_at INTEGER DEFAULT (unixepoch()),
    PRIMARY KEY (bid, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS searches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER DEFAULT 0,
    q TEXT DEFAULT '',
    results INTEGER DEFAULT 0,
    created_at INTEGER DEFAULT (unixepoch())
  )`,
  `CREATE INDEX IF NOT EXISTS idx_searches_created ON searches(created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS favorites (
    user_id INTEGER NOT NULL,
    file_id INTEGER NOT NULL,
    created_at INTEGER DEFAULT (unixepoch()),
    PRIMARY KEY (user_id, file_id)
  )`,
  // Audiobooks: one row per book (the channel's header post) and one per audio
  // file, in the channel's own order. No bytes are stored: each file keeps its
  // source channel + message id, and the bot copies the message from there.
  `CREATE TABLE IF NOT EXISTS audio_books (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ch TEXT NOT NULL DEFAULT '',
    first_msg INTEGER NOT NULL DEFAULT 0,
    cover_msg INTEGER DEFAULT 0,
    cover_msg_store INTEGER DEFAULT 0,
    cover_file_id TEXT DEFAULT '',
    cover_url TEXT DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    title_norm TEXT DEFAULT '',
    author TEXT DEFAULT '',
    header TEXT DEFAULT '',
    date TEXT DEFAULT '',
    files_count INTEGER DEFAULT 0,
    total_size INTEGER DEFAULT 0,
    total_dur INTEGER DEFAULT 0,
    created_at INTEGER DEFAULT (unixepoch()),
    UNIQUE(ch, first_msg)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_audio_books_first ON audio_books(first_msg DESC)`,
  `CREATE TABLE IF NOT EXISTS audio_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id INTEGER NOT NULL,
    ch TEXT NOT NULL DEFAULT '',
    msg INTEGER NOT NULL DEFAULT 0,
    ord INTEGER DEFAULT 0,
    title TEXT DEFAULT '',
    performer TEXT DEFAULT '',
    descr TEXT DEFAULT '',
    file_name TEXT DEFAULT '',
    ext TEXT DEFAULT '',
    size_bytes INTEGER DEFAULT 0,
    dur INTEGER DEFAULT 0,
    link TEXT DEFAULT '',
    store_msg INTEGER DEFAULT 0,
    file_id TEXT DEFAULT '',
    UNIQUE(ch, msg)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_audio_files_book ON audio_files(book_id, ord)`,
  `CREATE INDEX IF NOT EXISTS idx_audio_files_pending ON audio_files(store_msg)`,
  // What the bot picked up from the storage channel: one row per stored file,
  // keyed by the storage message id, holding the file_id the bot can re-send.
  `CREATE TABLE IF NOT EXISTS audio_store (
    store_msg INTEGER PRIMARY KEY,
    file_id TEXT DEFAULT '',
    kind TEXT DEFAULT '',
    size_bytes INTEGER DEFAULT 0,
    dur INTEGER DEFAULT 0,
    created_at INTEGER DEFAULT (unixepoch())
  )`,
];

let migrated = false;
let migrateFailAt = 0;
async function reindexNormV2(env) {
  const v = await env.DB.prepare("SELECT value FROM settings WHERE key = 'norm_v'").first();
  if (v && v.value === '2') return;
  const rows = await env.DB.prepare('SELECT id, channel, message_id, title, author, file_id, size_bytes FROM files').all();
  const all = rows.results || [];
  const groups = new Map();
  for (const r of all) {
    const k = r.channel + '|' + r.message_id + '|' + norm(r.title);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const drop = [], updates = [];
  for (const [, g] of groups) {
    g.sort((a, b) => ((b.file_id ? 1 : 0) - (a.file_id ? 1 : 0)) || (b.size_bytes - a.size_bytes) || (a.id - b.id));
    for (let i = 1; i < g.length; i++) drop.push(g[i].id);
    updates.push({ id: g[0].id, t: norm(g[0].title), a: norm(g[0].author || '') });
  }
  for (let i = 0; i < drop.length; i += 400) {
    await env.DB.batch(drop.slice(i, i + 400).map(id => env.DB.prepare('DELETE FROM files WHERE id = ?').bind(id)));
  }
  for (let i = 0; i < updates.length; i += 400) {
    await env.DB.batch(updates.slice(i, i + 400).map(u =>
      env.DB.prepare('UPDATE files SET title_norm = ?, author_norm = ? WHERE id = ?').bind(u.t, u.a, u.id)));
  }
  await env.DB.prepare("INSERT INTO settings(key, value) VALUES('norm_v', '2') ON CONFLICT(key) DO UPDATE SET value = '2'").run();
}

const SCHEMA_VERSION = '5';
async function migrate(env) {
  if (migrated) return;
  // After a failed attempt (DB capped/slow), back off a minute instead of
  // paying a hanging DDL round-trip on every request.
  if (Date.now() - migrateFailAt < 60000) return;
  // DDL is a write. Every fresh isolate used to replay the whole schema; one
  // settings read now skips it unless the version really changed.
  try {
    // One read for both flags. fts_ready used to be checked only on the DDL path,
    // so a fresh isolate left ftsOk=false and every D1 search fell back to LIKE
    // (a full scan of ~99k rows per query), which burned the daily read quota.
    const vs = await env.DB.prepare("SELECT key, value FROM settings WHERE key IN ('schema_v','fts_ready')").all();
    const m = {};
    for (const r of (vs.results || [])) m[r.key] = r.value;
    if (m.fts_ready === '1') ftsOk = true;
    if (m.schema_v === SCHEMA_VERSION) { migrated = true; return; }
  } catch (e) { /* no settings table yet (fresh DB) or a transient error: run the DDL */ }
  try {
    await withTimeout((async () => {
      for (const stmt of SCHEMA) await env.DB.prepare(stmt).run();
      try { await env.DB.prepare('ALTER TABLE users ADD COLUMN blocked INTEGER DEFAULT 0').run(); } catch (e) {}
      try { await env.DB.prepare("ALTER TABLE files ADD COLUMN file_name TEXT DEFAULT ''").run(); } catch (e) {}
      // Covers move out of Durable Object storage: the row keeps the Telegram
      // photo's file_id only (free and unlimited), the bytes stay on Telegram.
      try { await env.DB.prepare("ALTER TABLE files ADD COLUMN cover_file_id TEXT DEFAULT ''").run(); } catch (e) {}
      try { await env.DB.prepare('ALTER TABLE channels ADD COLUMN backfill_cursor INTEGER DEFAULT 0').run(); } catch (e) {}
      try { await env.DB.prepare("CREATE TABLE IF NOT EXISTS export_jobs(id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT NOT NULL, channel TEXT NOT NULL, status TEXT DEFAULT 'pending', note TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now')), done_at TEXT DEFAULT '')").run(); } catch (e) {}
    })(), 4000);
  } catch (e) {
    migrateFailAt = Date.now();
    throw e;
  }
  migrated = true;
  try { await env.DB.prepare("INSERT INTO settings(key, value) VALUES('schema_v', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(SCHEMA_VERSION).run(); } catch (e) {}
  try { await withTimeout(reindexNormV2(env), 4000); } catch (e) { migrated = false; migrateFailAt = Date.now(); }
  try { await withTimeout(backfillFts(env), 4000); } catch (e) {}
}

let ftsOk = false;
async function backfillFts(env) {
  if (ftsOk) return;
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'fts_ready'").first();
  if (row && row.value === '1') { ftsOk = true; return; }
  await env.DB.prepare(
    'INSERT INTO files_fts(rowid, title_norm, author_norm) SELECT id, title_norm, author_norm FROM files'
  ).run();
  await env.DB.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES('fts_ready', '1')").run();
  ftsOk = true;
}
function ftsQuery(words) { return words.map(w => '"' + w.replace(/"/g, '') + '"').join(' AND '); }

// ---------- Arabic normalization ----------
const _normCache = new Map();
const _NORM_MAX = 4000;
function norm(s) {
  const _k = s == null ? '' : String(s);
  const _hit = _normCache.get(_k);
  if (_hit !== undefined) return _hit;
  const _v = _normUncached(_k);
  if (_normCache.size >= _NORM_MAX) _normCache.clear();
  _normCache.set(_k, _v);
  return _v;
}
function _normUncached(s) {
  return (s || '').toString()
    .replace(/[ً-ْٰـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[ؤئ]/g, 'ء')
    .toLowerCase()
    .replace(/[_.\-–—,،;:!?؟()[\]{}«»"'\/\\|~*+=]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function fmtSize(b) {
  b = Number(b) || 0;
  if (b >= 1048576) return (b / 1048576).toFixed(1) + ' MB';
  if (b >= 1024) return (b / 1024).toFixed(0) + ' KB';
  return b > 0 ? b + ' B' : '';
}

// ---------- settings ----------
const DEFAULTS = {
  welcome_on: '1',
  per_page: '20',
  protect_content: '0',
  notify_new: '0',
  admin_ids: '',
  blocked_words: '',
};
let settingsCache = { at: 0, s: null };
let overviewCache = { at: 0, s: null };
// Blocked-words policy must survive a D1 outage on a brand-new instance, so a
// second copy lives in the edge Cache API (written on every change and every
// good load) and a baked floor in the code is the last resort.
// BAKED_BLOCKED_WORDS: refresh by redeploy when the owner's list changes.
// Mirrors the live D1 list as of Dec 4 (normalized: norm() is applied again at
// compare time, so stored forms are stable).
const BAKED_BLOCKED_WORDS = ['نهج البلاغه', 'شرح نهج البلاغه', 'مختصر نهج البلاغه'];
const POLICY_KEY = 'https://policy.internal/blocked_words_v1';
let policyWrittenFor = null;
async function policyCachePut(text) {
  try {
    if (typeof caches === 'undefined' || !caches.default) return;
    await caches.default.put(new Request(POLICY_KEY), new Response(JSON.stringify({ t: String(text || '') }),
      { headers: { 'content-type': 'application/json', 'cache-control': 'max-age=2592000' } }));
    policyWrittenFor = String(text || '');
  } catch (e) {}
}
async function policyFallback() {
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const hit = await caches.default.match(new Request(POLICY_KEY));
      if (hit) { const j = await hit.json(); if (j && typeof j.t === 'string') return j.t; }
    }
  } catch (e) {}
  return BAKED_BLOCKED_WORDS.join('\n');
}
async function degradedSettings(base) {
  // D1 unreadable and no good in-memory copy: defaults + the best known policy,
  // never "empty policy" unless that is really what was last stored.
  return { ...(base || DEFAULTS), blocked_words: await policyFallback() };
}
async function getSettings(env) {
  if (settingsCache.s && Date.now() - settingsCache.at < 300000) return settingsCache.s;
  if (snapOn && !snapMaybeProbe()) return settingsCache.s || await degradedSettings();
  const s = { ...DEFAULTS };
  try {
    const rows = await withTimeout(env.DB.prepare('SELECT key, value FROM settings').all(), 2500);
    for (const r of rows.results || []) s[r.key] = r.value;
    snapRecovered();
    settingsCache = { at: Date.now(), s };
    if (policyWrittenFor !== String(s.blocked_words || '')) await policyCachePut(s.blocked_words);
  } catch (e) { snapNote(); }
  return settingsCache.s || await degradedSettings();
}

// ---------- blocked words (owner-managed; a matching search gets "غير متوفر") ----------
const BLOCKED_REPLY = 'غير متوفر';
function blockedList(settings) {
  return String((settings && settings.blocked_words) || '').split('\n').map(x => x.trim()).filter(Boolean);
}
function stripAl(t) { return t.length > 3 && t.startsWith('ال') ? t.slice(2) : t; }
function isBlockedQuery(settings, q) {
  const list = blockedList(settings);
  if (!list.length) return false;
  const nq = norm(q).trim();
  if (!nq) return false;
  const toks = nq.split(/\s+/).filter(Boolean);
  const tokSet = new Set();
  for (const t of toks) { tokSet.add(t); tokSet.add(stripAl(t)); if (t.length > 1 && t[0] === 'و') tokSet.add(stripAl(t.slice(1))); }
  const padded = ' ' + toks.map(stripAl).join(' ') + ' ';
  for (const raw of list) {
    const w = norm(raw).trim();
    if (!w) continue;
    const parts = w.split(/\s+/).map(stripAl);
    if (parts.length === 1) { if (tokSet.has(parts[0])) return true; }
    else if (padded.includes(' ' + parts.join(' ') + ' ')) return true;
  }
  return false;
}

// ---------- relevance scoring (shared by both suggesters) ----------
// Per query word, best match quality against a row's title/author tokens:
// exact 1.0, prefix 0.85, contained 0.7, typo(1) 0.6, typo(2) 0.4.
// Rows rank by token coverage first (every query word matched beats one
// strong match), then total quality; author matches add a small bonus.
// Consonant skeleton: drops ا و ي ه after the first letter, so ه/و/ي confusions and
// extra vowel letters ("التنبيوات" vs "التنبيهات") compare equal.
function skel(x) { return x.length < 4 ? x : x[0] + x.slice(1).replace(/[اويهىء]/g, ''); }
// Same as the builder's skel2: the definite article is dropped first.
function skel2(w) { if (w.startsWith('ال') && w.length >= 5) w = w.slice(2); return skel(w); }
function wordQuality(w, titleToks, authorToks) {
  let best = 0;
  for (const t of titleToks) {
    let q = 0;
    if (t === w) q = 1.0;
    else if (t.startsWith(w) || w.startsWith(t)) q = 0.85;
    else if (t.includes(w)) q = 0.7;
    else if (t[0] === w[0] && Math.abs(t.length - w.length) <= 3) {
      const d = editDist(w, t, 2);
      q = d === 1 ? 0.6 : d === 2 ? 0.4 : 0;
    }
    if (q === 0 && w.length >= 3 && Math.abs(t.length - w.length) <= 2) {
      const pw = phon(w), pt = phon(t);
      if (pw === pt) q = 0.6;
      else if (pw.length >= 4 && editDist(pw, pt, 1) <= 1) q = 0.5;
    }
    if (q === 0 && w.length >= 4 && t.length >= 4 && skel(w) === skel(t)) q = 0.6;
    if (q > best) best = q;
    if (best === 1) break;
  }
  let abest = 0;
  for (const t of authorToks) {
    if (t === w) { abest = 1; break; }
    if (t.startsWith(w) || t.includes(w)) abest = Math.max(abest, 0.9);
  }
  return { title: best, author: abest };
}
function scoreRow(words, titleNorm, authorNorm) {
  const titleToks = (titleNorm || '').split(/\s+/).filter(Boolean).slice(0, 40);
  const authorToks = (authorNorm || '').split(/\s+/).filter(Boolean).slice(0, 12);
  let cover = 0, total = 0, authorHit = 0;
  for (const w of words) {
    const q = wordQuality(w, titleToks, authorToks);
    if (q.title > 0 || q.author > 0) cover++;
    total += Math.max(q.title, q.author * 0.95);
    if (q.author > 0) authorHit = 1;
  }
  // Whole-title similarity: extra title words the query did not ask for cost a
  // little, so the closest (shortest matching) title ranks first on equal coverage.
  const extra = Math.max(0, titleToks.length - words.length);
  return { cover, score: total + authorHit * 0.3 - Math.min(0.3, extra * 0.02) };
}
function rankScored(rows, limit, seenT) {
  rows.sort((a, b) => b.cover - a.cover || b.score - a.score);
  const out = [];
  for (const r of rows) {
    const pt = r.pretty;
    if (!pt) continue;
    const key = pt.replace(/[\d٠-٩]+/g, ' ').replace(/[^\p{L} ]/gu, ' ').replace(/\s+/g, ' ').trim();
    if (seenT.has(key)) continue;
    seenT.add(key);
    out.push({ id: r.id, title: pt, row: r.row || undefined });
    if (out.length >= limit) break;
  }
  return out;
}

// ---------- snapshot fallback (static search while D1 is unavailable) ----------
// The Mini App repo (GitHub Pages) hosts a sharded snapshot built from a D1
// export: an inverted index (idx/), row chunks (rows/) and an id map (byid/).
// When a D1 read errors (e.g. the daily free read cap), snapOn flips and
// search/latest/stats/delivery keep working from the snapshot until D1
// recovers; every request retries D1 first whenever snapOn did not trip yet.
let snapOn = false;
function snapNote() { snapOn = true; }
function snapRecovered() { snapOn = false; }
// While snapOn, D1 is probed at most once a minute; every other caller goes
// straight to the snapshot instead of paying a failing round trip per call.
let snapProbeAt = 0;
function snapMaybeProbe() {
  if (!snapOn) return true;
  if (Date.now() - snapProbeAt < 60000) return false;
  snapProbeAt = Date.now();
  return true;
}
function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('db timeout')), ms))]);
}
// Non-critical work off the reply path: tracking, logging.
function defer(ctx, p) {
  const q = p.catch(e => console.error('deferred failed:', (e && e.message) || e));
  if (ctx && ctx.waitUntil) ctx.waitUntil(q);
}
let SNAP_BASE = 'https://moharjb2-books.github.io/islamic-library/snapshot';
let snapMetaCache = { at: 0, meta: null };

// Snapshot files are immutable per build: once meta.generated_at is known, every
// non-meta file is fetched under ?v=<generated_at> and edge-cached for a day, so a
// new build never mixes with stale shards and warm requests skip the origin.
let snapVer = '';
// In-isolate memo of parsed snapshot files (and in-flight fetches): every fetch() counts
// against the free plan's 50-subrequest limit, so a repeated or concurrent file costs nothing.
const snapMemo = new Map();
globalThis.__snapMemoClear = () => { snapMemo.clear(); snapMemoSize.clear(); snapMemoBytes = 0; snapChunkCache.clear(); };
// Memory guard: the free plan kills an isolate (error 1102) at 128 MB, and parsed
// JSON is several times its text size. Keep the memo small and byte-budgeted.
let snapMemoBytes = 0;
const snapObjBytes = new WeakMap();
const snapMemoSize = new Map();
function snapMemoDrop(k) {
  snapMemo.delete(k);
  snapMemoBytes -= snapMemoSize.get(k) || 0;
  snapMemoSize.delete(k);
}
function snapGet(path) {
  const k = (snapVer && path !== '/meta.json' && path !== '/latest.json' ? snapVer : '') + path;
  if (snapMemo.has(k)) return snapMemo.get(k);
  const p = snapGetRaw(path);
  snapMemo.set(k, p);
  p.then(v => {
    const n = (v && typeof v === 'object' && snapObjBytes.get(v)) || 0;
    if (!snapMemo.has(k)) return;
    snapMemoSize.set(k, n); snapMemoBytes += n;
    while ((snapMemoBytes > 10000000 || snapMemo.size > 70) && snapMemo.size > 1) {
      const first = snapMemo.keys().next().value;
      if (first === k) break;
      snapMemoDrop(first);
    }
  }, () => { if (snapMemo.get(k) === p) snapMemoDrop(k); });
  return p;
}
// Plain-text title chunks (t/cNNN.txt, one tab-separated row per line): split lines and
// parse only the rows a query needs. Far cheaper than JSON.parse of the whole chunk.
const snapTxtMemo = new Map();
function snapGetLines(path) {
  const k = snapVer + path;
  if (snapTxtMemo.has(k)) return snapTxtMemo.get(k);
  const p = (async () => {
    const url = SNAP_BASE + path + (snapVer ? '?v=' + snapVer : '');
    const mk = () => ({ cf: { cacheEverything: true, cacheTtl: 86400 }, signal: AbortSignal.timeout(6000) });
    let r;
    try { r = await fetch(url, mk()); } catch (e) { r = await fetch(url, mk()); }
    if (!r.ok) { const err = new Error('snapshot ' + r.status + ' ' + path); err.status = r.status; throw err; }
    return (await r.text()).split('\n');
  })();
  if (snapTxtMemo.size >= 12) snapTxtMemo.delete(snapTxtMemo.keys().next().value);
  snapTxtMemo.set(k, p);
  p.catch(() => { if (snapTxtMemo.get(k) === p) snapTxtMemo.delete(k); });
  return p;
}
async function snapGetRaw(path) {
  const versioned = snapVer && path !== '/meta.json' && path !== '/latest.json';
  const url = SNAP_BASE + path + (versioned ? '?v=' + snapVer : '');
  const mk = () => ({ cf: { cacheEverything: true, cacheTtl: versioned ? 86400 : 120 }, signal: AbortSignal.timeout(6000) });
  let r;
  try { r = await fetch(url, mk()); }
  catch (e) { r = await fetch(url, mk()); }
  if (!r.ok && r.status !== 404) {
    // one retry: Pages can hiccup right after a deploy
    try { const r2 = await fetch(url, mk()); if (r2.ok) r = r2; } catch (e) {}
  }
  if (!r.ok) {
    const err = new Error('snapshot ' + r.status + ' ' + path);
    err.status = r.status;
    throw err;
  }
  const obj = await r.json();
  if (obj && typeof obj === 'object') snapObjBytes.set(obj, Number(r.headers.get('content-length')) || 100000);
  return obj;
}
async function snapMeta() {
  if (snapMetaCache.meta && Date.now() - snapMetaCache.at < 300000) return snapMetaCache.meta;
  const meta = await snapGet('/meta.json');
  if (meta && meta.generated_at) snapVer = String(meta.generated_at);
  snapMetaCache = { at: Date.now(), meta };
  return meta;
}
async function totalLine() {
  try {
    const m = await snapMeta();
    return `\n📚 إجمالي المكتبة الآن: ${Number(m.files).toLocaleString('en-US')} كتاب`;
  } catch (e) { return ''; }
}
// لينك بوست في قناة: القنوات الرقمية (-100…) بتتفتح على t.me/c/<id بدون -100>/<msg>،
// مش t.me/-100…/<msg> (ده لينك ميت).
function postLink(channel, msg) {
  const c = String(channel || '').trim(), m = Number(msg) || 0;
  if (!c || !m) return '';
  if (/^-100\d+$/.test(c)) return 'https://t.me/c/' + c.slice(4) + '/' + m;
  if (/^\d+$/.test(c)) return 'https://t.me/c/' + c + '/' + m;
  return 'https://t.me/' + c.replace(/^@/, '') + '/' + m;
}
function snapRowFile(r) {
  return { id: r[0], title: r[1], file_name: r[2], author: r[3], ext: r[4], size_bytes: r[5],
           channel: r[6], message_id: r[7], link: r[8], file_id: r[9], delivery: r[10], created_at: r[11] };
}
function extFilterOk(e, ext, includeAudio) {
  e = String(e || '').toLowerCase();
  const aud = isAudioExt(e);
  if (ext && ext !== 'all') return ext === 'audio' ? aud : e === ext.toLowerCase();
  return includeAudio || !aud;
}
// Snapshot chunk cache: rows/cNNN.json files are immutable between rebuilds,
// so caching them keeps repeated searches and paging fast inside an isolate.
const snapChunkCache = new Map();
async function snapChunk(ci) {
  const key = String(ci);
  if (snapChunkCache.has(key)) return snapChunkCache.get(key);
  const rows = await snapGet('/rows/c' + key.padStart(3, '0') + '.json');
  if (snapChunkCache.size > 8) snapChunkCache.clear();
  snapChunkCache.set(key, rows);
  return rows;
}
// Shard key rule (must match scripts/build_snapshot.py): 2-char shards, any
// prefix listed in meta.split is split one char deeper (repeat), so no shard is big.
async function shardKey(t) {
  let m = null;
  try { m = await snapMeta(); } catch (e) {}
  if (!m || !Array.isArray(m.split)) return (t.startsWith('ال') && t.length >= 4) ? t.slice(0, 4) : t.slice(0, 2);
  if (!m._splitSet) m._splitSet = new Set(m.split);
  let n = 2;
  while (n < t.length && m._splitSet.has(t.slice(0, n))) n++;
  return t.slice(0, n);
}
async function snapShard(key) {
  // 404 on a deeper key: walk back to the shorter parent shard (holds tokens that end there).
  for (let n = key.length; n >= 2; n--) {
    try { return await snapGet('/idx/' + encodeURIComponent(key.slice(0, n)) + '.json'); }
    catch (e) { if (!(e && e.status === 404) || n === 2) throw e; }
  }
}
// Fuzzy variant: a typo in the last prefix char names a sibling shard that may not
// exist; then load up to 4 sibling shards one edit away (meta.kids lists children).
async function snapShardFuzzy(key) {
  try { return await snapGet('/idx/' + encodeURIComponent(key) + '.json'); }
  catch (e) { if (!(e && e.status === 404)) throw e; }
  let m = null;
  try { m = await snapMeta(); } catch (e) {}
  const parent = key.slice(0, -1);
  const kids = m && m.kids && m.kids[parent];
  if (!kids) return snapShard(key);
  const near = kids.filter(k => k !== key && editDist(k, key, 1) <= 1).slice(0, 4);
  const out = {};
  for (const k of near) { try { Object.assign(out, await snapGet('/idx/' + encodeURIComponent(k) + '.json')); } catch (e) {} }
  return out;
}
async function snapPostings(word) {
  let shard;
  try { shard = await snapShard(await shardKey(word)); }
  catch (e) {
    if (e && e.status === 404) return [];  // no shard for this prefix = no matches
    throw e;  // snapshot unreachable: let searchFiles fall back to D1
  }
  if (!shard || typeof shard !== 'object') return [];
  if (shard[word]) return shard[word];
  const out = [];
  for (const k of Object.keys(shard)) {
    if (k.startsWith(word)) {
      for (const i of shard[k]) { out.push(i); if (out.length >= 20000) break; }
    }
    if (out.length >= 20000) break;
  }
  out.sort((a, b) => a - b);
  return out;
}
// Forgiving fallback: when a query finds fewer than 5 exact results (typos,
// a wrong word, partial words), fill up with the closest titles, ranked by
// word coverage then closeness (prefix / contained / 1-2 typos), junk-filtered.
async function fuzzyFill(q, pool, ext, includeAudio, want) {
  let sug = [];
  try { sug = await snapSuggest(q, 14, 0.35, true); } catch (e) { return pool; }
  const seen = new Set(pool.map(r => titleKey(r.file_name || r.title)));
  const have = new Set(pool.map(r => r.id));
  const out = pool.slice();
  for (const g of sug) {
    const row = g.row;
    if (!row || have.has(row.id)) continue;
    if (junkRow(row) || !extFilterOk(row.ext, ext, includeAudio)) continue;
    const key = titleKey(row.file_name || row.title) || String(row.id);
    if (seen.has(key)) continue;
    seen.add(key); have.add(row.id);
    out.push(row);
    if (out.length >= want) break;
  }
  return out;
}
// نسخ مكررة مخفية: أثناء بناء السنابشوت بيتحسب لكل مجموعة (عنوان+حجم) صف واحد
// ممثّل، والباقي بيتكتب في /hidden.bin (أرقام id مرتبة، ٤ بايت للرقم). الفلترة
// بتحصل هنا قبل تقطيع الصفحة، فالتكرار بالعنوان مابيظهرش حتى بين صفحات مختلفة.
let hiddenIds = null;
async function hiddenTable() {
  if (hiddenIds) return hiddenIds;
  try {
    const url = SNAP_BASE + '/hidden.bin' + (snapVer ? '?v=' + snapVer : '');
    const r = await fetch(url, { cf: { cacheEverything: true, cacheTtl: 86400 }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error('hidden ' + r.status);
    hiddenIds = new Int32Array(await r.arrayBuffer());
  } catch (e) { hiddenIds = new Int32Array(0); }
  return hiddenIds;
}
let deadIds = null;
let deadAt = 0;
async function deadTable() {
  // الملف بيتحدث مع كل نشر: نتخزنه ١٠ دقايق بس، والفاضي مايتخزنش.
  if (deadIds && deadIds.length && Date.now() - deadAt < 600000) return deadIds;
  if (deadIds && !deadIds.length && Date.now() - deadAt < 120000) return deadIds;
  deadAt = Date.now();
  try {
    const url = SNAP_BASE + '/dead.bin' + (snapVer ? '?v=' + snapVer : '');
    const r = await fetch(url, { cf: { cacheEverything: true, cacheTtl: 86400 }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error('dead ' + r.status);
    deadIds = new Int32Array(await r.arrayBuffer());
  } catch (e) { deadIds = new Int32Array(0); }
  return deadIds;
}
// كتاب رسالته الأصلية مش موجودة: ميتعرضش للتحميل عشان مايوهّمش المستخدم.
async function filterDead(env, rows) {
  try {
    const arr = await deadTable();
    if (!arr.length) return rows;
    return rows.filter(r => !idHidden(arr, Number(r && r.id)));
  } catch (e) { return rows; }
}
function idHidden(arr, id) {
  let lo = 0, hi = arr.length - 1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    const v = arr[m];
    if (v === id) return true;
    if (v < id) lo = m + 1; else hi = m - 1;
  }
  return false;
}
async function snapSearch(q, ext, rawOffset, limit, includeAudio, afterId, env) {
  // إزاحة واحدة بسيطة: rawOffset هو موضع البداية في قائمة المطابقات، والصفحة
  // بتاخد limit صف من عنده. مفيش نوافذ ولا cursor بالـid — الاتنين كانوا بيعملوا
  // فجوات وتراكب مع الواجهة المنشورة.
  const startPos = 0;
  const offset = 0;
  const scanFrom = Math.max(0, rawOffset | 0);
  const nq = norm(q);
  const words = nq.split(/\s+/).filter(Boolean).slice(0, 8).map(x => x.slice(0, 20)).filter(x => x.length > 1).filter(x => !(x.startsWith('ال') && x.length === 3));
  if (!words.length && !nq) {
    const latest = await snapGet('/latest.json');
    let rows = (latest.items || []).map(snapRowFile)
      .filter(f => !junkRow(f) && extFilterOk(f.ext, ext, includeAudio));
    // «أحدث الإضافات» لازم تشوف اللي اتضاف بعد بناء السنابشوت. الكتب الجديدة
    // بتاخد id أصغر من صفوف 9000018xx، فمقارنة الـid مكانت بتشوفها خالص.
    if (!scanFrom) {
      try {
        // مفيش D1 في أي قراءة: أحدث الكتب بتتكتب في ملف ثابت بعد كل مزامنة.
        const ln = await snapGet('/latest_new.json').catch(() => null);
        const live = (Array.isArray(ln) ? ln : []).map(snapRowFile)
          .filter(f => !junkRow(f) && extFilterOk(f.ext, ext, includeAudio));
        const have = new Set(rows.map(x => titleKey(x.file_name || x.title)));
        const add = live.filter(x => !have.has(titleKey(x.file_name || x.title)));
        if (add.length) {
          rows = add.concat(rows).sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0));
        }
      } catch (e) { snapNote(); }
    }
    // إضافات اللحظة من الـoverlay: كتاب الأدمن اتضاف بعد بناء السنابشوت.
    if (!scanFrom) {
      try {
        const ov = (await recentAddGet(env)).map(snapRowFile).filter(f => !junkRow(f) && extFilterOk(f.ext, ext, includeAudio));
        if (ov.length) {
          const have = new Set(rows.map(x => titleKey(x.file_name || x.title)));
          const keep = ov.filter(x => !have.has(titleKey(x.file_name || x.title)));
          if (keep.length) rows = keep.concat(rows);
        }
      } catch (e) { snapNote(); }
    }
    rows = await filterDeleted(env, rows);
    rows = await filterDead(env, rows);
    return { items: rows.slice(scanFrom, scanFrom + limit), hasMore: scanFrom + limit < rows.length, counts: null };
  }
  if (!words.length) return { items: [], hasMore: false };
  // Arabic titles glue the conjunction to the word («وأدلته»), so a query word
  // «أدلته» would never meet it. Match each word with and without the leading و.
  const wordLists = await Promise.all(words.map(async w => {
    const vs = w.length > 3 ? [w, w.startsWith('و') ? w.slice(1) : 'و' + w] : [w];
    const ls = await Promise.all(vs.map(v => snapPostings(v).catch(() => [])));
    const set = new Set();
    for (const l of ls) for (const id of l) set.add(id);
    return [...set].sort((a, b) => a - b);
  }));
  const lists = wordLists.filter(l => l.length);
  if (!lists.length) {
    if (offset === 0 && q) {
      const fz = await fuzzyFill(q, [], ext, includeAudio, 10);
      if (fz.length) return { items: fz.slice(0, limit), hasMore: false, counts: { all: fz.length, capped: false }, fuzzy: true };
    }
    return { items: [], hasMore: false };
  }
  let cand = [];
  let orRanked = null;
  if (lists.length === words.length) {
    // Every word hit: intersect for the precise match set.
    lists.sort((a, b) => a.length - b.length);
    cand = lists[0];
    for (let i = 1; i < lists.length && cand.length; i++) {
      const s = new Set(lists[i]);
      cand = cand.filter(x => s.has(x));
    }
  }
  if (!cand.length) {
    // OR fallback. A word the title does not carry ("موسوعة", "الطبعة الرابعة")
    // used to empty the result set; rank by how many query words each book hits
    // instead, so the extra words only push a book down, never hide it.
    const score = new Map();
    for (const l of lists) for (const id of l) score.set(id, (score.get(id) || 0) + 1);
    orRanked = [...score.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(e => e[0]);
    cand = orRanked;
  }
  // Forced-channel (cr_wrr) rows form a contiguous id block. Scan that block
  // first so the owner's channel always tops the results, then the rest
  // newest-first. Without this, common words surface only the latest channel.
  let ordered = orRanked;  // OR ranking is already the scan order
  try {
    const meta = await snapMeta();
    if (!orRanked && meta && meta.forced_lo != null && meta.forced_hi != null && cand.length > 1) {
      let a = 0, b = cand.length;
      while (a < b) { const m = (a + b) >> 1; if (cand[m] < meta.forced_lo) a = m + 1; else b = m; }
      const lo = a;
      a = lo; b = cand.length;
      while (a < b) { const m = (a + b) >> 1; if (cand[m] <= meta.forced_hi) a = m + 1; else b = m; }
      const hi = a - 1;
      if (lo <= hi) {
        ordered = [];
        for (let i = hi; i >= lo; i--) ordered.push(cand[i]);   // forced block, newest first
        for (let i = cand.length - 1; i > hi; i--) ordered.push(cand[i]);  // newer channels
        for (let i = lo - 1; i >= 0; i--) ordered.push(cand[i]);           // older channels
      }
    }
  } catch (e) {}
  // Deterministic result pool. The same query always walks the same candidate
  // sequence with the same fetch budget, so pages line up, no row repeats and
  // the count never depends on who searched before. The pool is deduped and
  // volume-sorted BEFORE paging, so multi-volume books come out 1, 2, 3 ...
  // ascending across pages and displayed counts match the offsets the client
  // sends back.
  // في وضع الـcursor محتاجين صفحة كاملة (per) بالظبط: سقف الشرائح الأعلى
  // بيمنع الصفحات الناقصة لما مطابقات الكلمة متفرقة على شرائح كتير.
  const POOL_MAX = afterId ? Math.max(60, limit) : 150;
  const CHUNK_FETCH_MAX = afterId ? 40 : 16;
  const SCAN_MAX = afterId ? 20000 : 9000;
  const BATCH = 60;
  // مع cursor بالـid بنمشي على cand المرتّبة بالـid (مش ordered بالصلة)،
  // وإلا الفهرس اللي بنحسب عليه مختلف عن اللي بنمشي عليه.
  const seq = afterId ? null : ordered;
  const total = seq ? seq.length : cand.length;
  const gAt = k => (seq ? seq[k] : cand[total - 1 - k]);
  const hidden = await hiddenTable();
  const pool = [];
  let lastPos = -1;   // موضع آخر صف دخل الصفحة في قائمة المطابقات
  const posOf = new Map();   // id -> موضعه في قائمة المطابقات
  const seenT = new Set();
  const touched = new Set();  // chunk indexes this query is allowed to read
  // keyset: العميل بيبعت آخر id شافه، وبنبدأ المشي من عنده بالظبط — مفيش
  // إزاحة، فمفيش صفحة ناقصة ولا عنصر بيتكرر ولا بيتوه.
  let cursorPos = scanFrom;
  if (afterId) {
    let lo = 0, hi = total - 1, ans = total;   // ans = أول فهرس id >= afterId
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const g = cand[mid];
      const ci = Math.floor(g / 500);
      const ch = await snapChunk(ci).catch(() => null);
      const rr = ch && ch[g % 500];
      const idm = rr ? Number(rr[0]) : 0;
      if (idm >= afterId) { ans = mid; hi = mid - 1; } else { lo = mid + 1; }
    }
    cursorPos = Math.max(0, total - ans);
  }
  let i = cursorPos;
  let stopPos = cursorPos;
  let spent = false;
  while (i < total && pool.length < POOL_MAX && i < scanFrom + SCAN_MAX) {
    // Look ahead over the next batch and pull every chunk it needs in parallel:
    // a cold query touches ~20 chunk files and sequential fetches dominated the
    // latency. The budget counts chunk indexes touched, not network fetches, so
    // a warm call returns exactly the same pool and count as a cold one.
    const need = [];
    const inBatch = new Set();
    for (let k = i; k < Math.min(total, i + BATCH); k++) {
      const ci = Math.floor(gAt(k) / 500);
      if (!touched.has(ci) && !inBatch.has(ci)) { inBatch.add(ci); need.push(ci); }
    }
    const room = Math.max(0, CHUNK_FETCH_MAX - touched.size);
    const take = need.slice(0, room);
    if (take.length) {
      await Promise.all(take.map(ci => snapChunk(ci).catch(() => null)));
      for (const ci of take) touched.add(ci);
    }
    for (let k = i; k < Math.min(total, i + BATCH) && pool.length < POOL_MAX; k++) {
      const g = gAt(k);
      const ci = Math.floor(g / 500);
      if (!touched.has(ci)) { spent = true; break; }  // budget spent before this candidate: window ends here
      stopPos = k + 1;
      let chunk = snapChunkCache.get(String(ci));
      if (!chunk) chunk = await snapChunk(ci).catch(() => null);
      if (!chunk) {
        // فشل مؤقت في تحميل الشريحة: بنوقف الصفحة هنا بدل ما نتخطى الصف بصمت.
        // التخطي الصامت كان بيخلي stopPos مايتقدمش فالصفحة الجاية ترجع لنفس
        // النافذة (تكرار) أو تفقد صفوف.
        spent = true;
        break;
      }
      const r = chunk[g % 500];
      if (!r) continue;
      if (!extFilterOk(r[4], ext, includeAudio)) continue;
      const row = snapRowFile(r);
      if (junkRow(row)) continue;
      if (hidden.length && idHidden(hidden, Number(row.id))) continue;
      const key = titleKey(row.file_name || row.title) || String(row.id);
      if (seenT.has(key)) continue;
      seenT.add(key);
      pool.push(row);
      lastPos = k;
      posOf.set(Number(row.id), k);
    }
    if (spent) break;
    i += BATCH;
  }
  // في وضع الـcursor الترتيب هو ترتيب المشي نفسه (id تنازلي): volSort بيعيد
  // ترتيب الصفحة فبيخلط حدودها.
  // إزالة تكرار العناوين بتحصل هنا (نفس دالة العرض) قبل تقطيع الصفحة، فاللي
  // بيتسلّم للعميل = اللي اتحسب في الموضع بالظبط، ومفيش صف بيتخطى ولا بيتكرر.
  let sortedAll = pool;
  try { sortedAll = dedupeRows(pool); } catch (e) {}
  let fuzzy = false;
  if (rawOffset === 0 && sortedAll.length < 5) {
    const filled = await fuzzyFill(q, sortedAll, ext, includeAudio, 10);
    if (filled.length > sortedAll.length) { sortedAll = filled; fuzzy = true; }
  }
  // More pages: first the rest of this window, then the next window of the
  // match list, until every candidate has been scanned.
  const more = stopPos < total && stopPos < scanFrom + SCAN_MAX + 1 && !fuzzy;
  let next = null;
  const pageRows = sortedAll.slice(0, limit);
  // إزاحة متسقة: next = موضع آخر عنصر رجع + ١.
  // next = الموضع اللي بعده في قائمة المطابقات، مش عدد الصفوف: الصفوف المفلترة
  // (junk/مكرر) بتخلي العدّ مختلف، وده كان بيسبب تراكب بين الصفحات.
  // الإزاحة = موضع آخر صف تسلّم فعلًا + ١. جرّبنا off + عدد الصفوف ورجّع
  // تكرار (١١ id مكرر في ١٢٠ صف على «حديث») لأن الصفحة الجاية بتعيد مسح مواضع
  // اتسلّمت خلاص. الموضع الحقيقي هو اللي بيضمن صفر تكرار وصفر فجوة.
  if (pageRows.length && (pageRows.length >= limit || more)) {
    const lastId = Number(pageRows[pageRows.length - 1].id);
    const lp = posOf.has(lastId) ? posOf.get(lastId) : lastPos;
    next = (lp >= 0 ? lp + 1 : scanFrom + pageRows.length);
  }
  if (!more && pageRows.length < limit) next = null;
  const hasMore = next !== null;
  // العدّاد = كل المطابقات في الفهرس، مش حجم الشريحة اللي اتفحصت في الصفحة دي.
  const allCount = Math.max(sortedAll.length, Array.isArray(cand) ? cand.length : 0);
  return { items: pageRows, hasMore, next,
           counts: { all: allCount, capped: more, total: allCount }, fuzzy };
}
// Volume-aware ordering: parts of one book (same opening words, differing only
// in a volume number) come out 1, 2, 3 ... ascending instead of whatever order
// the index happened to produce (which showed vol 8 before vol 7). Numbers are
// read from Latin or Arabic-Indic digits, or from Arabic ordinal words, and the
// grouping key is the first significant words of the title, so "17 ب تفسير
// الطبري من سورة الصف" and "16 تفسير الطبري من سورة سبأ" land in one group.
const AR_DIGIT = { '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4', '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9' };
const AR_ORDINAL = {
  'الاول': 1, 'الحادي': 11, 'الثاني': 2, 'الثالث': 3, 'الرابع': 4, 'الخامس': 5,
  'السادس': 6, 'السابع': 7, 'الثامن': 8, 'التاسع': 9, 'العاشر': 10,
  'الحادى': 11, 'الثانى': 2, 'الثالثه': 3,
};
const VOL_WORDS = new Set(['ج', 'جزء', 'الجزء', 'مجلد', 'المجلد', 'القسم', 'ط', 'ب', 'أ', 'ا']);
const PART_LETTER = { 'أ': 1, 'ا': 1, 'ب': 2, 'ج': 3, 'د': 4, 'هـ': 5, 'ه': 5 };
const ORD_UNIT = { 'الاول': 1, 'الاولى': 1, 'الثاني': 2, 'الثانية': 2, 'الثاني': 2, 'الثالث': 3, 'الثالثة': 3,
  'الرابع': 4, 'الرابعة': 4, 'الخامس': 5, 'الخامسة': 5, 'السادس': 6, 'السادسة': 6, 'السابع': 7, 'السابعة': 7,
  'الثامن': 8, 'الثامنة': 8, 'التاسع': 9, 'التاسعة': 9, 'العاشر': 10, 'العاشرة': 10,
  'الحادي': 1, 'الحادية': 1, 'الحاديه': 1 };
const ORD_TEN = { 'العشرون': 20, 'الثلاثون': 30, 'الاربعون': 40, 'الخمسون': 50, 'الستون': 60,
  'السبعون': 70, 'الثمانون': 80, 'التسعون': 90 };
// "المجلد الثاني عشر" is volume 12, not 2: compounds are read before single words.
function ordinalVol(tokens) {
  const t = tokens.join(' ');
  for (let i = 0; i < tokens.length; i++) {
    const unit = ORD_UNIT[tokens[i]];
    if (unit === undefined) {
      if (ORD_TEN[tokens[i]] !== undefined) return ORD_TEN[tokens[i]];
      continue;
    }
    const next = tokens[i + 1] || '';
    if (next === 'عشر' || next === 'عشره' || next === 'العشر') return 10 + unit;
    if (/عشرون/.test(next)) return 20 + unit;
    if (next === 'و' && /عشرون/.test(tokens[i + 2] || '')) return 20 + unit;
    return unit;
  }
  return null;
}
function volInfo(title) {
  const raw = String(title || '').replace(/[٠-٩]/g, d => AR_DIGIT[d]);
  const rawTokens = raw.split(/\s+/).filter(Boolean);
  let vol = null, part = null;
  const numTok = rawTokens.findIndex((t, k) => /\d{1,4}/.test(t) && !/^(اجزاء|أجزاء|مجلدات)$/.test(rawTokens[k + 1] || '') );
  if (numTok >= 0) {
    vol = parseInt(rawTokens[numTok].match(/\d{1,4}/)[0], 10);
    // "14 أ" / "14 ب": two halves of one volume, أ before ب.
    const next = (rawTokens[numTok].match(/\d{1,4}/)[0].length === rawTokens[numTok].length)
      ? (rawTokens[numTok + 1] || '') : rawTokens[numTok].replace(/^.*\d{1,4}/, '');
    if (next && PART_LETTER[next] !== undefined) part = PART_LETTER[next];
  }
  const tokens = norm(raw.replace(/\d{1,4}/g, ' ')).split(/\s+/).filter(Boolean);
  const kept = [];
  for (const t of tokens) {
    if (VOL_WORDS.has(t)) continue;
    if (vol === null && /^(ال|الح)/.test(t) && (ORD_UNIT[t] !== undefined || ORD_TEN[t] !== undefined)) { kept.push(t); continue; }
    kept.push(t);
  }
  if (vol === null) vol = ordinalVol(kept);
  const sig = kept.filter(t => t.length > 1 && ORD_UNIT[t] === undefined && ORD_TEN[t] === undefined);
  // Parts of one book share its name: group on the first three significant
  // words so every volume of one edition sorts together, 1, 2, 3 ... while a
  // different edition ("تفسير الطبري ت محمود شاكر") stays its own group.
  const stem = sig.length >= 2 ? sig.slice(0, 3).join(' ') : kept.join(' ');
  return { stem, vol, part };
}
function volSort(items) {
  // Group by book stem (first appearance decides group order). Inside a group
  // the copies are split into sets: a set holds one copy of each volume, taken
  // in pool order (first-added channel first). A volume number that is already
  // taken in every set so far starts a new set, so a duplicate edition restarts
  // at 1 after the first set instead of interleaving as 1,1,2,2.
  const groups = new Map();
  items.forEach((f, i) => {
    const v = volInfo(cleanTitle(f.title || f.file_name));
    const key = v.stem || ('#' + f.id);
    let g = groups.get(key);
    if (!g) { g = { first: i, list: [] }; groups.set(key, g); }
    g.list.push({ f, vol: v.vol, part: v.part, i });
  });
  // Volumes that lead with their number ("97 كتاب التوحيد فتح الباري شرح صحيح
  // البخاري") each form a one-item group by their opening words. Merge such
  // singletons that share the same closing words (the book name) into one group.
  const tails = new Map();
  for (const [key, g] of groups) {
    if (g.list.length !== 1 || g.list[0].vol === null) continue;
    const toks = norm(String(g.list[0].f.file_name || g.list[0].f.title || '').replace(/[٠-٩\d]+/g, ' '))
      .split(/\s+/).filter(t => t.length > 1);
    if (toks.length < 5) continue;
    const tk = toks.slice(-4).join(' ');
    if (!tails.has(tk)) tails.set(tk, []);
    tails.get(tk).push(key);
  }
  for (const keys of tails.values()) {
    if (keys.length < 3) continue;
    const head = groups.get(keys[0]);
    for (const k of keys.slice(1)) {
      const g = groups.get(k);
      head.list.push(...g.list); head.first = Math.min(head.first, g.first);
      groups.delete(k);
    }
  }
  const cmp = (a, b) =>
    ((a.vol === null ? Infinity : a.vol) - (b.vol === null ? Infinity : b.vol)) ||
    ((a.part === null ? 0 : a.part) - (b.part === null ? 0 : b.part)) || (a.i - b.i);
  const out = [];
  for (const g of [...groups.values()].sort((a, b) => a.first - b.first)) {
    // Channel order = first appearance in the pool (first-added channel first).
    const byCh = new Map();
    for (const m of g.list) {
      const ck = String(m.f.channel || '');
      if (!byCh.has(ck)) byCh.set(ck, []);
      byCh.get(ck).push(m);
    }
    for (const list of byCh.values()) {
      const sets = [];
      for (const m of list) {   // pool order
        const slot = (m.vol === null ? 'n' : m.vol + ':' + (m.part || 0));
        let s2 = sets.find(x => !x.used.has(slot));
        if (!s2) { s2 = { used: new Set(), list: [] }; sets.push(s2); }
        s2.used.add(slot); s2.list.push(m);
      }
      for (const s2 of sets) { s2.list.sort(cmp); for (const m of s2.list) out.push(m.f); }
    }
  }
  return out;
}
async function snapGetFileById(id) {
  const lst = await snapGet('/byid/b' + (id % 64) + '.json');
  let g = -1;
  for (const pair of lst) { if (pair[0] === id) { g = pair[1]; break; } }
  if (g < 0) return null;
  const chunk = await snapGet('/rows/c' + String(Math.floor(g / 500)).padStart(3, '0') + '.json');
  const r = chunk[g % 500];
  return r ? snapRowFile(r) : null;
}
let altSplitSet = null;
async function snapAltKey(w) {
  if (!altSplitSet) {
    try { altSplitSet = new Set(await snapGet('/alt_split.json')); } catch (e) { return null; }
  }
  let n = w.startsWith('ال') ? 4 : 3;
  while (n < 9 && n < w.length && altSplitSet.has(w.slice(0, n))) n++;
  try { return await snapGet('/alt/' + encodeURIComponent(w.slice(0, n)) + '.json'); } catch (e) { return null; }
}
async function snapSuggest(q, limit, minScore = 0.8, withRow = false) {
  let words = norm(q).split(/\s+/).filter(x => x.length >= 2).slice(0, 8).map(x => x.slice(0, 20));
  if (minScore < 0.8) {
    // fuzzy mode: drop filler words and bare numbers, they carry no title signal
    words = words.filter(x => !(x.length <= 3 && [...STOP_Q].some(s2 => s2.length <= 3 && (s2 === x || (s2.length <= 2 && editDist(x, s2, 1) <= 1)))) && !STOP_Q.has(x) && !(x.length <= 4 && STOP_Q.has(x.replace(/[وي]$/, ''))) && !/^[\d٠-٩]+$/.test(x));
  }
  if (!words.length) return [];
  // Per word: matched index tokens (exact/prefix/typo) with quality and size.
  const perWord = [];
  let altBudget = 5;
  for (const w of words) {
    let shard = {};
    const prefs = new Set([await shardKey(w)]);
    if (minScore < 0.8) {
      // sound-alike letters (ض/ظ, س/ص/ث, ت/ط, د/ذ/ز, ك/ق) live in other shards
      const alt = { 'ض': 'ظ', 'ظ': 'ض', 'س': 'ص', 'ص': 'س', 'ث': 'س', 'ت': 'ط', 'ط': 'ت', 'د': 'ذ', 'ذ': 'د', 'ز': 'ذ', 'ك': 'ق', 'ق': 'ك' };
      for (let k = 0; k < Math.min(2, w.length); k++) {
        const a2 = alt[w[k]];
        if (a2) prefs.add(await shardKey(w.slice(0, k) + a2 + w.slice(k + 1)));
      }
    }
    for (const pf of prefs) {
      try { Object.assign(shard, await snapShardFuzzy(pf)); } catch (e) {}
    }
    const tokens = [];
    let budget = 500;
    for (const k of Object.keys(shard)) {
      if (k.length < 2) continue;
      let q = 0;
      if (k === w) q = 1.0;
      else if (k.startsWith(w) && (w.length >= 4 || minScore >= 0.8)) q = 0.85;
      else if (k.includes(w) && w.length >= 3 && (w.length >= 4 || minScore >= 0.8)) q = 0.7;
      else if (Math.abs(k.length - w.length) <= 3 && (k[0] === w[0] || (minScore < 0.8 && phon(k[0]) === phon(w[0])))) {
        if (budget-- <= 0) break;
        const d = editDist(w, k, 2);
        q = d === 1 ? 0.6 : d === 2 ? 0.4 : 0;
        if (q === 0 && minScore < 0.8 && w.length >= 3 && phon(w) === phon(k)) q = 0.6;
        if (minScore < 0.8 && w.length >= 4 && q < 0.65 && skel(w) === skel(k)) q = 0.65;
      }
      if (q > 0) tokens.push({ t: k, q, n: shard[k].length });
    }
    if (minScore < 0.8 && w.length >= 4) {
      // vowel-letter typos anywhere in the word: look the consonant skeleton up directly
      try {
        const sk = skel2(w);
        if (sk.length >= 3) {
          const sm = await snapGet('/skel/' + encodeURIComponent(sk.slice(0, 3)) + '.json');
          for (const [t2, n2] of (sm[sk] || [])) {
            if (!tokens.some(x => x.t === t2)) tokens.push({ t: t2, q: t2 === w ? 1 : (t2.startsWith('ال') === w.startsWith('ال') ? 0.66 : 0.5), n: n2 });
          }
        }
      } catch (e) {}
    }
    if (minScore < 0.8 && w.length >= 4) {
      // build-time typo table (scripts/build_alts.py): typo form -> real words, one direct lookup
      try {
        const ex = tokens.find(x => x.t === w);
        if ((!ex || ex.n < 3000) && altBudget-- > 0) {
          const as = await snapAltKey(w);
          const hit = as && as[w];
          if (hit) for (const [t2, n2] of hit) { const e2 = tokens.find(x => x.t === t2); if (e2) e2.q = Math.max(e2.q, 0.93); else tokens.push({ t: t2, q: 0.93, n: n2 }); }
        }
      } catch (e) {}
    }
    tokens.sort((a, b) => b.q - a.q || b.n - a.n);
    perWord.push({ w, tokens: tokens.slice(0, 5) });
  }
  // Candidate rows come from the RAREST word's best tokens (bounded), then
  // every candidate is scored against ALL query words, coverage first.
  const ranked = perWord.filter(p => p.tokens.length)
    .map(p => ({ ...p, size: p.tokens.reduce((a, t) => a + Math.min(t.n, 20000) * t.q, 0) }))
    .sort((a, b) => a.size - b.size);
  if (!ranked.length) return [];
  const rare = ranked[0];
  const candIdx = [];
  for (const t of rare.tokens) {
    const shard = await snapShard(await shardKey(t.t)).catch(() => null);
    const posts = shard ? shard[t.t] : null;
    if (!posts) continue;
    // Prefer the forced channel's id block (cr_wrr) over the newest channels,
    // same as snapSearch, then fill from the rest newest-first.
    let chosen = posts.slice(-120);
    try {
      const meta = await snapMeta();
      if (meta && meta.forced_lo != null && meta.forced_hi != null) {
        const inBlock = posts.filter(g => g >= meta.forced_lo && g <= meta.forced_hi);
        chosen = inBlock.slice(-120);
        if (chosen.length < 120) {
          chosen = chosen.concat(posts.filter(g => g < meta.forced_lo || g > meta.forced_hi).slice(-(120 - chosen.length)));
        }
      }
    } catch (e) {}
    for (const g of chosen) candIdx.push(g);
    if (candIdx.length >= 260) break;
  }
  // Typo'd words rarely share a shard with the right title. When 2+ query words exist
  // exactly in the index, their posting intersection is a dense, accurate candidate set.
  if (minScore < 0.8) {
    try {
      const exactW = ranked.filter(p => p.tokens[0].q >= 0.85 && p.tokens[0].n < 20000 + 1).slice(0, 3);
      if (exactW.length >= 2 && words.length >= 2) {
        const loadList = async p => {
          const tk = [p.tokens[0]];
          if (p.tokens[0].q >= 0.9) for (const x of p.tokens.slice(1, 3)) if (x.q >= 0.9) tk.push(x);
          let merged = [];
          for (const x of tk) {
            const sh = await snapShard(await shardKey(x.t)).catch(() => null);
            if (sh && sh[x.t]) merged = merged.length ? merged.concat(sh[x.t]) : sh[x.t];
          }
          if (tk.length > 1) merged = Array.from(new Set(merged)).sort((a, b) => a - b);
          return merged;
        };
        const l0 = await loadList(exactW[0]);
        const l1 = await loadList(exactW[1]);
        if (l0.length && l1.length) {
          const set = new Set(l0);
          let both = l1.filter(g => set.has(g));
          if (both.length > 100 && exactW[2]) {
            const l2 = await loadList(exactW[2]);
            if (l2.length) {
              const s3 = new Set(l2);
              const b3 = both.filter(g => s3.has(g));
              if (b3.length) both = b3;
            }
          }
          if (both.length) {
            const m2 = await snapMeta().catch(() => null);
            let pref = both;
            if (m2 && m2.forced_lo != null) pref = both.filter(g => g >= m2.forced_lo && g <= m2.forced_hi).concat(both.filter(g => g < m2.forced_lo || g > m2.forced_hi));
            candIdx.unshift(...pref.slice(0, 150));
          }
        }
      }
    } catch (e) {}
  }
  const chunks = {};
  let fetches = 0;
  const scoredRows = [];
  for (const g of candIdx.slice(0, 300)) {
    const ci = Math.floor(g / 500);
    if (!chunks[ci]) {
      if (fetches >= 10) break;
      try { chunks[ci] = await snapGetLines('/t/c' + String(ci).padStart(3, '0') + '.txt'); fetches++; }
      catch (e) { continue; }
    }
    const line = chunks[ci][g % 500];
    if (!line) continue;
    const r = line.split('\t');
    const title = String(r[1] || '').trim();
    if (!title || junkRow({ title, file_name: r[7] || title, ext: r[3], channel: r[4] })) continue;
    const s = scoreRow(words, norm(title), norm(String(r[2] || '')));
    if (s.cover === 0) continue;
    if (minScore < 0.8) {
      if (s.cover < Math.ceil(words.length / 3) || s.score + 0.3 < (words.length <= 2 ? 0.5 : words.length === 3 ? 0.4 : 0.3) * words.length) continue;
    } else if (s.score < minScore) continue;
    scoredRows.push({ id: Number(r[0]), g, pretty: prettyTitle(title), row: withRow ? snapRowFile([Number(r[0]), r[1], r[7] || (r[1] + '.' + r[3]), r[2], r[3], Number(r[5]), r[4], Number(r[6]), 'https://t.me/' + r[4] + '/' + r[6], '', 'copy', 0]) : null, ...s });
  }
  return rankScored(scoredRows, limit, new Set());
}
async function getFileById(env, id) {
  const _row = await _getFileById(env, id);
  if (_row && Number(id) === PINNED_ID) {
    return Object.assign({}, _row, { title: PINNED_TITLE, delivery: 'copy', channel: PINNED_STORE_CH, message_id: PINNED_STORE_MSG });
  }
  return _row;
}
async function _getFileById(env, id) {
  // Delivery ids come from search results. The snapshot covers the full
  // catalog, D1 only a subset, so a D1 miss must fall through to the snapshot
  // instead of answering "file no longer available".
  if (!snapOn) {
    try {
      const row = await env.DB.prepare('SELECT * FROM files WHERE id = ?').bind(id).first();
      if (row) return row;
    } catch (e) { snapNote(); }
  }
  try { return await snapGetFileById(id); } catch (e) { return null; }
}
async function setSetting(env, key, value) {
  await env.DB.prepare(
    'INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
  ).bind(key, String(value)).run();
  settingsCache.at = 0;
}

// ---------- external sources (link-only; archive.org was removed at the owner's request) ----------
// Sunni-curated external libraries: link-only federated fallback (no API key needed).
const EXT_LIBS = [
  ['📚 الشاملة', e => 'https://shamela.ws/search?q=' + e],
  ['🕌 الوقفية', e => 'https://waqfeya.net/search?q=' + e],
  ['📿 الدرر السنية', e => 'https://dorar.net/site/search?skeys=' + e],
  ['🌐 إسلام هاوس', e => 'https://islamhouse.com/ar/search/?q=' + e],
];
function extLibRows(query) {
  const e = encodeURIComponent(query);
  const btns = EXT_LIBS.map(([label, f]) => ({ text: label, url: f(e), style: 'primary' }));
  return [btns.slice(0, 2), btns.slice(2)];
}

// Non-Sunni markers: external corpora are broad; drop obvious off-manhaj hits.
const NON_SUNNI_RE = /(الشيع|الإمامية|الزيدية|الخميني|الكليني|المجلسي|الطوسي|الطباطبائي|زيد بن علي|الحر العاملي|الإسماعيلي|البهائية|القاديانية|الأحمدية|النصيرية|الدرزية|بابي)/;
function sunniOk(...fields) { return !NON_SUNNI_RE.test(fields.filter(Boolean).join(' ')); }
// IA bulk packs (whole-library zips) are noise for a single-book query.

// aljam3.com (الجامع): free open API, ~63k Sunni-curated books. Search has no
// files; a bounded detail call per hit resolves direct PDF/DOCX/TXT links.
const ajCache = new Map();
async function ajSearch(env, q, limit = 3) {
  const key = (q || '').toLowerCase().trim();
  if (!key) return [];
  const hit = ajCache.get(key);
  if (hit && Date.now() - hit.at < 600000) return hit.items;
  const base = env.AJ_API_BASE || 'https://aljam3.com';
  const strip = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  const ua = { 'user-agent': 'IslamicLibraryBot/1.0 (+https://t.me/ISLAMIC_BOOKS_LIBRbot)' };
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 2000);
  try {
    const u = new URL(base + '/api/v1/books');
    u.searchParams.set('q', q);
    u.searchParams.set('limit', String(limit));
    const r = await fetch(u.toString(), { signal: ctrl.signal, headers: ua });
    const j = await r.json();
    // Fetch a couple extra: same book in several editions ranks as separate hits.
    const books = ((j && j.books) || []).slice(0, limit + 2).filter(b => b && b.id);
    const items = await Promise.all(books.map(async (b) => {
      const author = strip(b.author && b.author.name);
      const rawTitle = cleanTitle(strip(b.title));
      if (!sunniOk(rawTitle, author)) return null;
      const rel = relScore(rawTitle, author, q);
      if (!rel) return null;
      const title = rawTitle.slice(0, 30) + (author ? ' · ' + author.slice(0, 12) : '');
      let pdf = null, alt = null, altKind = '';
      try {
        const c2 = new AbortController();
        const t2 = setTimeout(() => c2.abort(), 2000);
        try {
          const dres = await fetch(`${base}/api/v1/books/${b.id}?expand[]=files`, { signal: c2.signal, headers: ua });
          const d = await dres.json();
          const f0 = (d.files || [])[0];
          if (f0 && f0.urls) {
            pdf = f0.urls.pdf || null;
            if (f0.urls.docx) { alt = f0.urls.docx; altKind = 'DOCX'; }
            else if (f0.urls.txt) { alt = f0.urls.txt; altKind = 'TXT'; }
          }
        } finally { clearTimeout(t2); }
      } catch (e) {}
      if (!pdf && !alt) return null;
      return { title, url: pdf || alt, alt: pdf ? alt : null, altKind, kind: pdf ? 'PDF' : altKind, sizeMb: 0, rel, lib: strip(b.library && b.library.name) };
    }));
    // Dedupe editions: same direct file, or same author + same normalized title
    // (punctuation/edition markers ignored), keeps only its first hit.
    const seen = new Set();
    const out = items.filter(Boolean).sort((x, y) => y.rel - x.rel).filter(i => {
      const k1 = 'u:' + i.url;
      const k2 = 't:' + i.title.replace(/[\s\-–—:()«»]+/g, '').replace(/[أإآ]/g, 'ا').slice(0, 22);
      if (seen.has(k1) || seen.has(k2)) return false;
      seen.add(k1); seen.add(k2);
      return true;
    }).slice(0, limit);
    ajCache.set(key, { at: Date.now(), items: out });
    if (ajCache.size > 500) ajCache.clear();
    return out;
  } catch (e) { return []; } finally { clearTimeout(t); }
}

// ketabonline.com: free open API, Shamela-based Sunni library. One search
// call returns title/authors/files; some books carry a direct PDF zip.
const kbCache = new Map();
async function kbSearch(env, q, limit = 3) {
  const key = (q || '').toLowerCase().trim();
  if (!key) return [];
  const hit = kbCache.get(key);
  if (hit && Date.now() - hit.at < 600000) return hit.items;
  const base = env.KB_API_BASE || 'https://backend.ketabonline.com';
  const u = new URL(base + '/api/v2/books');
  u.searchParams.set('q', q);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 2000);
  try {
    const r = await fetch(u.toString(), { signal: ctrl.signal, headers: { 'user-agent': 'IslamicLibraryBot/1.0 (+https://t.me/ISLAMIC_BOOKS_LIBRbot)' } });
    const j = await r.json();
    const strip = (s) => String(s || '').replace(/<[^>]+>/g, '').trim();
    const items = ((j && j.data) || [])
      .filter(b => b && b.id && b.lang === 'ar' && (b.is_free === 1 || b.is_free === true))
      .filter(b => sunniOk(strip(b.title), (b.authors || []).map(a => strip(a.name)).join(' '), (b.categories || []).map(c => strip(c.name)).join(' ')))
      .map(b => ({ b, rel: relScore(strip(b.title), (b.authors || []).map(a => strip(a.name)).join(' '), q) }))
      .filter(x => x.rel > 0)
      .sort((a2, b2) => b2.rel - a2.rel)
      .slice(0, limit)
      .map(x => x.b)
      .map(b => {
        const author = (b.authors || []).map(a => strip(a.name)).filter(Boolean).join('، ');
        const title = strip(b.title).slice(0, 28) + (author ? ` · ${author.slice(0, 14)}` : '');
        const pdf = b.files && b.files.pdf && b.files.pdf.url ? b.files.pdf : null;
        return {
          title,
          url: `https://ketabonline.com/ar/books/${b.id}`,
          pdf: pdf ? pdf.url : null,
          pdfSize: pdf && pdf.size ? Math.round(Number(pdf.size) / 1e6) : 0,
          kind: pdf ? 'PDF' : '',
        };
      });
    kbCache.set(key, { at: Date.now(), items });
    if (kbCache.size > 500) kbCache.clear();
    return items;
  } catch (e) { return []; } finally { clearTimeout(t); }
}

// waqfeya.net (المكتبة الوقفية): link-only. Public search API of its own site,
// results link to the book page on waqfeya.net. Nothing hosted or stored.
const wqCache = new Map();
async function wqSearch(env, q, limit = 3) {
  const key = (q || '').toLowerCase().trim();
  if (!key) return [];
  const hit = wqCache.get(key);
  if (hit && Date.now() - hit.at < 600000) return hit.items;
  const base = env.WQ_API_BASE || 'https://waqfeya-backend-r9rw8.ondigitalocean.app';
  const strip = (x) => String(x || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 2000);
  try {
    const u = new URL(base + '/book/search/' + encodeURIComponent(q));
    u.searchParams.set('page', '1');
    u.searchParams.set('pageSize', '12');
    const r = await fetch(u.toString(), { signal: ctrl.signal, headers: { 'user-agent': 'IslamicLibraryBot/1.0 (+https://t.me/ISLAMIC_BOOKS_LIBRbot)' } });
    const j = await r.json();
    const seen = new Set();
    const items = ((j && j.data) || [])
      .filter(b => b && b.permalink && b.name)
      .map(b => {
        const author = strip(b.author && b.author.name).split(/[؛;]/)[0].trim();
        const cat = strip(b.category && b.category.name);
        const rawTitle = cleanTitle(strip(b.name));
        return { b, rawTitle, author, cat };
      })
      .filter(x => sunniOk(x.rawTitle, x.author, x.cat))
      .map(x => ({ x, rel: relScore(x.rawTitle, x.author, q) }))
      .filter(y => y.rel > 0)
      .sort((a2, b2) => b2.rel - a2.rel)
      .filter(y => { const k = y.x.rawTitle.replace(/[\s\-–—:()«»]+/g, '').slice(0, 22) + '|' + y.x.author.slice(0, 8); if (seen.has(k)) return false; seen.add(k); return true; })
      .slice(0, limit)
      .map(y => ({
        title: y.x.rawTitle.slice(0, 28) + (y.x.author ? ' · ' + y.x.author.slice(0, 14) : ''),
        url: 'https://waqfeya.net/books/' + y.x.b.permalink,
        kind: '', sizeMb: 0,
      }));
    wqCache.set(key, { at: Date.now(), items });
    if (wqCache.size > 500) wqCache.clear();
    return items;
  } catch (e) { return []; } finally { clearTimeout(t); }
}

// ---------- Telegram API ----------
async function tg(env, method, body) {
  const base = env.TG_API_BASE || 'https://api.telegram.org';
  const res = await fetch(`${base}/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return res.json();
}

// Owner inbox mirror: every message users send the bot (private chats, and
// group search queries) is copied to the owner's own chat with the bot,
// with sender identity. Fire-and-forget; never blocks or breaks replies.
const ownerNoticeAt = new Map();  // sender id -> last owner notice
async function notifyOwnerMsg(env, msg, kind) {
  try {
    if (!env.OWNER_ID) return;
    const from = msg.from || {};
    if (String(from.id) === String(env.OWNER_ID)) return;
    // A stranger must not be able to flood the owner's inbox: one notice per
    // sender per 30s still shows what people send.
    const nowN = Date.now();
    if (nowN - (ownerNoticeAt.get(from.id) || 0) < 30000) return;
    if (ownerNoticeAt.size > 5000) ownerNoticeAt.clear();
    ownerNoticeAt.set(from.id, nowN);
    const who = [from.first_name, from.last_name].filter(Boolean).join(' ')
      || (msg.sender_chat && msg.sender_chat.title) || 'مجهول';
    const un = from.username ? ` @${from.username}` : '';
    const id = from.id ? `\n🆔 ${from.id}` : '';
    const text = String(msg.text || msg.caption || '').slice(0, 800);
    const media = msg.document ? `📎 ${msg.document.file_name || 'ملف'}`
      : msg.photo ? '📎 صورة' : msg.audio ? '📎 صوت' : msg.video ? '📎 فيديو'
      : msg.voice ? '📎 رسالة صوتية' : '';
    if (!text && !media) return;
    await tg(env, 'sendMessage', { chat_id: env.OWNER_ID, text: `📩 ${kind}\n👤 ${who}${un}${id}\n💬 ${text || media}` });
  } catch (e) {}
}

// Owner export ingest: Telegram Desktop result.json sent to the bot privately.
// Acks at once, parses, and batch-inserts into D1 (admin parity; the public
// search snapshot is merged separately from the same file). Never throws.
// Owner JSON export (Telegram Desktop result.json): ingest into the catalog.
// The upload is first queued in settings (file_id), so if D1 is capped or down
// the file is not lost: the cron retries it (INSERT OR IGNORE, idempotent).
async function ingestExportFile(env, fileId) {
  const gf = await tg(env, 'getFile', { file_id: fileId });
  if (!gf.ok || !gf.result || !gf.result.file_path) throw new Error('getFile: ' + JSON.stringify(gf).slice(0, 120));
  const base = env.TG_API_BASE || 'https://api.telegram.org';
  const res = await fetch(`${base}/file/bot${env.BOT_TOKEN}/${gf.result.file_path}`);
  if (!res.ok) throw new Error('download ' + res.status);
  const data = await res.json();
  const chName = data.name || 'قناة';
  const chKey = 'export_' + (data.id || 'x');
  const msgs = Array.isArray(data.messages) ? data.messages : [];
  const OKEXT = /\.(pdf|docx?|epub|rar|zip|txt|mp3|m4a|wav|ogg|mobi|djvu)$/i;
  const docs = msgs.filter(m => m.file_name && OKEXT.test(m.file_name));
  for (let i = 0; i < docs.length; i += 400) {
    const batch = docs.slice(i, i + 400).map(m => {
      const cap = typeof m.text === 'string' ? m.text : '';
      const title = (cap.trim() || (m.file_name || '').replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/_/g, ' ').trim()).slice(0, 300);
      const ext = ((m.file_name || '').split('.').pop() || '').toLowerCase();
      return env.DB.prepare(
        'INSERT OR IGNORE INTO files(title, title_norm, author, author_norm, ext, size_bytes, channel, message_id, link, delivery, file_name) VALUES(?,?,?,?,?,?,?,?,?,?,?)'
      ).bind(title, norm(title), '', '', ext, m.file_size || 0, chKey, m.id || 0, '', 'link', (m.file_name || '').slice(0, 500));
    });
    await env.DB.batch(batch);
  }
  return { chName, count: docs.length };
}

async function handleExportIngest(env, chatId, msg) {
  const doc = msg.document;
  const pkey = 'owner_json_pending_' + String(doc.file_unique_id || Date.now()).slice(0, 24);
  let queued = false;
  try {
    await setSetting(env, pkey, JSON.stringify({ file_id: doc.file_id, name: doc.file_name || '', chat_id: chatId, at: Date.now() }));
    queued = true;
  } catch (e) { console.error('owner json queue failed:', (e && e.message) || e); }
  try {
    const r = await ingestExportFile(env, doc.file_id);
    if (queued) { try { await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(pkey).run(); } catch (e) {} }
    await tg(env, 'sendMessage', { chat_id: chatId, text: `✅ تم إضافة قناة «${r.chName}»: ${r.count} كتاب. هيظهروا في البحث بعد التحديث القادم (دقائق).` + await totalLine() });
  } catch (e) {
    console.error('handleExportIngest failed:', (e && e.stack) || e);
    await tg(env, 'sendMessage', { chat_id: chatId, text: queued
      ? '📥 استلمت الملف. قاعدة البيانات واقفة دلوقتي (حد يومي)، فهيتضاف تلقائي بعد الريست حوالي 2 الفجر ويظهر في البحث بعدها. مش هيضيع.' + await totalLine()
      : '📥 استلمت الملف، بس التخزين مش متاح دلوقتي. الملف فاضل في الشات وهيتضاف بعد ريست الحد اليومي.' });
  }
}

// Cron: retry queued owner exports (every 10 minutes, a few at a time).
async function retryPendingExports(env) {
  const rows = await withTimeout(env.DB.prepare("SELECT key, value FROM settings WHERE key LIKE 'owner_json_pending_%' LIMIT 2").all(), 3000);
  for (const r of rows.results || []) {
    let rec; try { rec = JSON.parse(r.value); } catch (e) { continue; }
    try {
      const out = await ingestExportFile(env, rec.file_id);
      await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(r.key).run();
      if (rec.chat_id) await tg(env, 'sendMessage', { chat_id: rec.chat_id, text: `✅ «${out.chName}»: تمت إضافة ${out.count} ملف من الملف اللي بعته (${String(rec.name || '').slice(0, 60)}). هيظهروا في البحث بعد التحديث القادم.` });
    } catch (e) { console.error('pending export retry failed:', (e && e.message) || e); }
  }
}

// مقارنة بزمن ثابت: المقارنة العادية بتخرج من أول حرف مختلف، وده بيسرّب
// معلومات عن السر عبر فرق الزمن.
function safeEq(a, b) {
  const x = String(a || ''), y = String(b || '');
  if (x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}
// ---------- Mini App initData validation ----------
async function validateInitData(env, initData) {
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return null;
    params.delete('hash');
    const pairs = [];
    for (const [k, v] of params.entries()) pairs.push(`${k}=${v}`);
    pairs.sort();
    const dataCheck = pairs.join('\n');
    const enc = new TextEncoder();
    const keyMaterial = await crypto.subtle.importKey(
      'raw', enc.encode('WebAppData'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const secretBuf = await crypto.subtle.sign('HMAC', keyMaterial, enc.encode(env.BOT_TOKEN));
    const key = await crypto.subtle.importKey(
      'raw', secretBuf, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(dataCheck));
    const sig = [...new Uint8Array(sigBuf)].map(b => b.toString(16).padStart(2, '0')).join('');
    if (!safeEq(sig, hash)) return null;
    // A signed initData never expires by itself: without this an old (leaked,
    // logged or shared) string would stay a valid admin session forever.
    const authDate = parseInt(params.get('auth_date') || '0', 10) || 0;
    // ١٢ ساعة بدل ٢٤: الجلسة الموقّعة القديمة تموت أسرع.
    if (!authDate || Math.abs(Math.floor(Date.now() / 1000) - authDate) > 43200) return null;
    const user = JSON.parse(params.get('user') || 'null');
    return user;
  } catch (e) { return null; }
}

// allowlist ضيقة: معرّف واحد (نور) + لازم الملف يكون forwarded من قناة
// من القنوات المعتمدة. غير كده يتعامل زي أي مستخدم عادي (مراجعة + إشعار).
const TRUSTED_FORWARDER_ID = '8614798569';
const TRUSTED_SRC_USERNAMES = ['bookpdf3','koutobi','khalaf_books','kutubunmufidatun','AkbarAllah1444','zad_islamic','almeshk​at_net'];
function isTrustedForwarder(fromId, msg) {
  try {
    if (String(fromId) !== TRUSTED_FORWARDER_ID) return false;
    const f = (msg && msg.forward_from_chat) || (msg && msg.forward_origin && msg.forward_origin.chat) || null;
    if (!f) return false;
    const un = String(f.username || '').toLowerCase().replace(/\u200b/g, '');
    if (un && TRUSTED_SRC_USERNAMES.map(x => x.replace(/\u200b/g, '')).includes(un)) return true;
    const cid = String(f.id || '').replace(/^-100/, '');
    return cid === '1269314107';
  } catch (e) { return false; }
}
function isOwner(env, userId) {
  return Boolean(env.OWNER_ID) && String(userId) === String(env.OWNER_ID);
}

async function isAdmin(env, settings, userId) {
  if (!userId) return false;
  if (env.OWNER_ID && String(userId) === String(env.OWNER_ID)) return true;
  if (!snapOn) {
    try {
      const row = await withTimeout(env.DB.prepare('SELECT is_admin FROM users WHERE user_id = ?').bind(userId).first(), 2500);
      if (row && row.is_admin) return true;
    } catch (e) { snapNote(); }
  }
  const ids = (settings.admin_ids || '').split(',').map(x => x.trim()).filter(Boolean);
  if (ids.includes(String(userId))) return true;
  // قائمة أدمن في KV: عشان أوامر الأدمن تشتغل حتى لو D1 مقفولة (settings في D1).
  try {
    let extra = adminKvCache.set;
    if (!extra || Date.now() - adminKvCache.at > 60000) {
      const raw = await env.AUDIO_KV.get('admin:extra');
      extra = new Set(raw ? (JSON.parse(raw) || []).map(String) : []);
      adminKvCache = { at: Date.now(), set: extra };
    }
    return extra.has(String(userId));
  } catch (e) { return false; }
}
let adminKvCache = { at: 0, set: null };

const userWriteAt = new Map();  // userId -> last users-table write
async function trackUser(env, from) {
  if (!from || !from.id) return;
  if (snapOn) return;  // known-down DB: do not pay a failing call on the reply path
  // last_seen does not need minute accuracy: at most one write per user per 6h,
  // but a changed name or username is written straight away.
  const prev = userWriteAt.get(from.id);
  const uname = from.username || '';
  if (prev && prev.username === uname && Date.now() - prev.at < 6 * 3600 * 1000) return;
  if (!(await mayWriteNonEssential(env))) return;
  userWriteAt.set(from.id, { at: Date.now(), username: uname });
  if (userWriteAt.size > 5000) userWriteAt.clear();
  try {
    await env.DB.prepare(
      `INSERT INTO users(user_id, first_name, username, last_seen) VALUES(?,?,?,unixepoch())
       ON CONFLICT(user_id) DO UPDATE SET first_name=excluded.first_name, username=excluded.username, last_seen=unixepoch(), blocked=0`
    ).bind(from.id, from.first_name || '', from.username || '').run();
  } catch (e) { snapNote(); }  // a capped DB must never kill the bot's reply path
}

// Paging state: the "عرض المزيد" button has to say which query it continues.
// Three layers, cheapest first: the query travels inside the callback data when
// it fits in Telegram's 64-byte limit, then an in-memory map, then the colo
// cache, and only as a last resort the search log (which is sampled and stops
// during a write-budget block, so it cannot be the primary source).
const botLastQuery = new Map();  // chatId -> { q, at }
function b64uEncode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64uDecode(str) {
  try {
    const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch (e) { return ''; }
}
function moreData(off, q) {
  const plain = 'more:' + off;
  if (!q) return plain;
  const withQ = plain + ':' + b64uEncode(q);
  return withQ.length <= 64 ? withQ : plain;
}
function rememberQuery(chatId, q) {
  if (!chatId || !q) return;
  const key = String(chatId);
  botLastQuery.set(key, { q: String(q).slice(0, 200), at: Date.now() });
  if (botLastQuery.size > 2000) botLastQuery.clear();
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const req = new Request('https://lastq.internal/' + encodeURIComponent(key));
      caches.default.put(req, new Response(String(q).slice(0, 200), { headers: { 'cache-control': 'max-age=3600' } })).catch(() => {});
    }
  } catch (e) {}
}
function recallQuery(chatId) {
  const hit = botLastQuery.get(String(chatId));
  if (hit && Date.now() - hit.at < 3600 * 1000) return hit.q;
  return '';
}
async function recallQueryCached(chatId) {
  try {
    if (typeof caches !== 'undefined' && caches.default) {
      const res = await caches.default.match(new Request('https://lastq.internal/' + encodeURIComponent(String(chatId))));
      if (res) return (await res.text()) || '';
    }
  } catch (e) {}
  return '';
}

// Search logging is the worker's biggest write source. It is now sampled
// (every zero-result query for quality, plus 1 in 10 of the rest) and it stops
// once the daily write budget is spent. Exact totals are kept in memory and
// flushed to one settings row at most once a minute.
let searchStats = { day: '', n: 0, zero: 0, flushedAt: 0 };
async function logSearch(env, userId, q, results, force) {
  if (!q || !q.trim()) return;
  const day = utcDay();
  if (searchStats.day !== day) searchStats = { day, n: 0, zero: 0, flushedAt: 0 };
  searchStats.n++;
  if (!results) searchStats.zero++;
  if (!(await mayWriteNonEssential(env))) return;
  const keep = force || !results || Math.random() < 0.1;
  if (keep) {
    try {
      await env.DB.prepare('INSERT INTO searches(user_id, q, results) VALUES(?,?,?)')
        .bind(userId || 0, q.trim().slice(0, 200), results).run();
      await addWriteUsage(env, 1);
    } catch (e) {}
  }
  if (Date.now() - searchStats.flushedAt > 60000) {
    searchStats.flushedAt = Date.now();
    const snap = { day, n: searchStats.n, zero: searchStats.zero };
    try {
      await env.DB.prepare("INSERT INTO settings(key, value) VALUES('stats:searches', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(JSON.stringify(snap)).run();
    } catch (e) {}
  }
}
async function searchStatsRow(env) {
  try {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'stats:searches'").first();
    return row ? JSON.parse(row.value) : null;
  } catch (e) { return null; }
}

// ---------- D1 daily write budget ----------
// Free D1 allows 100k rows written per UTC day (the FTS trigger doubles an
// insert). A bulk import can eat that in one run, and once it is gone every
// write fails: the control panel and the bot look broken. Keep a reserve:
// non-essential writes stop at the budget line, while search, delivery and the
// admin panel keep working because they read the snapshot and cached counts.
const D1_WRITE_CAP = 100000;
// حد D1 اليومي للكتابة (Free tier) = ١٠٠ ألف. بنوقف عند ٨٠٪ ومنبه عند ٧٠٪.
const WRITE_LIMIT = 100000;
const WRITE_TRIP = Math.floor(WRITE_LIMIT * 0.8);    // 80,000
const WRITE_ALERT = Math.floor(WRITE_LIMIT * 0.7);   // 70,000
const WRITE_BUDGET = WRITE_TRIP;  // 80% of the daily cap
let writeUsageCache = { at: 0, used: 0, day: '' };
function utcDay() { return new Date().toISOString().slice(0, 10); }
async function writeUsed(env) {
  const day = utcDay();
  if (writeUsageCache.day === day && Date.now() - writeUsageCache.at < 60000) return writeUsageCache.used;
  try {
    const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind('w:' + day).first();
    const used = parseInt((row && row.value) || '0', 10) || 0;
    writeUsageCache = { at: Date.now(), used, day };
    return used;
  } catch (e) { return writeUsageCache.used || 0; }
}
async function addWriteUsage(env, n) {
  const day = utcDay();
  const used = (writeUsageCache.day === day ? writeUsageCache.used : 0) + n;
  writeUsageCache = { at: Date.now(), used, day };
  try {
    await env.DB.prepare("INSERT INTO settings(key, value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + ? AS TEXT)")
      .bind('w:' + day, String(n), n).run();
  } catch (e) {}
}
// Non-essential writes (search log, last_seen, crawler ingest) are allowed only
// below the budget line. Everything a user needs to search and download is
// read-only or served from the static snapshot.
// حاجز الكتابة: بيرجع حالة العدّاد، وبيحوّل أي كتابة فوق الحد لطابور بكرة
// بدل ما تفشل للمستخدم بخطأ داخلي.
async function writeGuard(env) {
  const used = await writeUsed(env);
  return { used, limit: WRITE_LIMIT, tripped: used >= WRITE_TRIP, alert: used >= WRITE_ALERT };
}
async function deferWrite(env, kind, payload) {
  try {
    if (!env.AUDIO_KV) return false;
    const day = utcDay();
    const key = 'defer:' + day + ':' + kind + ':' + Date.now() + Math.random().toString(36).slice(2, 7);
    return await kvPut(env, key, JSON.stringify(payload || {}), { expirationTtl: 172800 });
  } catch (e) { return false; }
}
async function mayWriteNonEssential(env) {
  return (await writeUsed(env)) < WRITE_BUDGET;
}

// ---------- search ----------
const AUDIO_EXT_LIST = ['mp3','m4a','ogg','oga','opus','wav','aac','flac','weba','audio'];
const AUDIO_EXTS = "('" + AUDIO_EXT_LIST.join("','") + "')";
function isAudioExt(e) { return AUDIO_EXT_LIST.includes(String(e || '').toLowerCase()); }
// User-facing lists show real books only. Archives (zip/rar/7z), images, video
// and raw code-named dumps are indexed but never surfaced as library entries.
const BOOK_EXT_LIST = ['pdf','epub','doc','docx','txt','rtf','mobi','azw3','azw','djvu','chm','ppt','pptx','xls','xlsx'];
const BOOK_EXTS = "('" + BOOK_EXT_LIST.join("','") + "')";
// Owner rule (25 Dec): the admin may add a book from any source, so the eight-
// source list is now only the fallback used when the owner switches the gate
// back on. settings.ingest_open='0' restores the old limit; absent or '1' means
// any source is accepted. The source is still recorded on every row.
const ALLOWED_SOURCES = new Set(['bookpdf3','koutobi','khalaf_books','kutubunmufidatun','akbarallah1444','zad_islamic','almeshkat_net']);
function sourceAllowed(ch) { return ALLOWED_SOURCES.has(String(ch || '').toLowerCase()); }
function ingestOpen(s) { return String((s && s.ingest_open) || '1') !== '0'; }
// Delivery hold: rows added on 2026-12-20 live only in D1 (the snapshot stops
// below them), so while D1 is read-locked the snapshot fallback would hand back
// a different book that happens to share the id. Until the daily cap resets,
// ids at or above today's first added row answer "still registering" instead.
function isBookExt(e) { return BOOK_EXT_LIST.includes(String(e || '').toLowerCase()); }
// Junk titles: scraped code names (Aqidah06050, osoul_3_alanguary_n2) and
// leftovers that are not readable book names. Latin titles stay when they read
// like a name; anything carrying digits or a bare short token is hidden.
function junkTitle(t) {
  const s = String(t || '').trim();
  if (!s) return true;
  const hasArabic = /[\u0621-\u064A]/.test(s);
  if (!hasArabic) {
    if (/\d/.test(s)) return true;
    if (/[_]{1,}/.test(s)) return true;
    if (s.length < 4) return true;
    return false;
  }
  if (s.replace(/[^\p{L}]/gu, '').length < 3) return true;
  return false;
}
// A row is worth showing when its format is a book and its name reads like one.
const ARCHIVE_BOOK_CHANNELS = new Set(['ilmiya_pdf', 'bahith_pdf', 'bahith_word', 'waqfeya_pdf']);
function junkRow(r) {
  const ext = String((r && r.ext) || '').toLowerCase();
  const archiveBook = (ext === 'zip' || ext === 'rar') && r && ARCHIVE_BOOK_CHANNELS.has(String(r.channel || '').toLowerCase());
  if (!archiveBook && !isBookExt(ext) && !isAudioExt(ext)) return true;
  return junkTitle((r && (r.file_name || r.title)) || '');
}

async function searchFilesDB(env, q, ext, offset, limit, includeAudio) {
  const nq = norm(q);
  const words = nq.split(/\s+/).filter(Boolean).slice(0, 8).map(x => x.slice(0, 20));
  let from = 'files f';
  let where = '1=1';
  const binds = [];
  if (words.length && ftsOk) {
    // FTS5 reads only matching rows; LIKE would scan the whole table per search
    // (D1 free tier caps daily rows read, so full scans do not scale).
    from += ' JOIN files_fts x ON x.rowid = f.id';
    where += ' AND files_fts MATCH ?';
    binds.push(ftsQuery(words));
  } else {
    // D1 limits LIKE patterns to 50 bytes; Arabic chars are 2 bytes, so match
    // word-by-word (each clamped) instead of one long phrase pattern.
    for (const w of words) {
      where += ' AND (f.title_norm LIKE ? OR f.author_norm LIKE ?)';
      binds.push(`%${w}%`, `%${w}%`);
    }
  }
  if (ext === 'audio') { where += ` AND f.ext IN ${AUDIO_EXTS}`; }
  else if (ext && ext !== 'all') { where += ' AND f.ext = ?'; binds.push(ext.toLowerCase()); }
  else if (includeAudio) { where += ` AND (f.ext IN ${BOOK_EXTS} OR f.ext IN ${AUDIO_EXTS})`; }
  else { where += ` AND f.ext IN ${BOOK_EXTS}`; }
  binds.push(limit + 2, offset);
  const rows = await env.DB.prepare(
    `SELECT f.* FROM ${from} WHERE ${where}
     ORDER BY f.created_at DESC, f.id DESC LIMIT ? OFFSET ?`
  ).bind(...binds).all();
  const raw = rows.results || [];
  // بلا استعلام (أحدث الإضافات) الترتيب زمني بحت: volSort بيجمّع المجلدات
  // فبيبعتر الأحدث ويحط كتاب قديم فوقه.
  const items = nq ? volSort(raw.filter(r => !junkRow(r))) : raw.filter(r => !junkRow(r));
  const hasMore = items.length > limit || raw.length > items.length;
  return { items: items.slice(0, limit), hasMore };
}

const extCountCache = new Map();
async function countExtDB(env, q) {
  const nq = norm(q);
  const ckq = 'extc:' + nq.slice(0, 80);
  const mem = extCountCache.get(ckq);
  if (mem && Date.now() - mem.at < 6 * 3600 * 1000) return mem.v;
  if (typeof caches !== 'undefined' && caches.default) {
    try {
      const hit = await caches.default.match(new Request('https://countcache.internal/' + encodeURIComponent(ckq)));
      if (hit) { const j = await hit.json(); extCountCache.set(ckq, { at: Date.now(), v: j }); return j; }
    } catch (e) {}
  }
  const out = await countExtDBRaw(env, nq);
  extCountCache.set(ckq, { at: Date.now(), v: out });
  if (extCountCache.size > 500) extCountCache.clear();
  if (typeof caches !== 'undefined' && caches.default) {
    try { await caches.default.put(new Request('https://countcache.internal/' + encodeURIComponent(ckq)), new Response(JSON.stringify(out), { headers: { 'cache-control': 'max-age=21600' } })); } catch (e) {}
  }
  return out;
}
async function countExtDBRaw(env, nq) {
  const words = nq.split(/\s+/).filter(Boolean).slice(0, 8).map(x => x.slice(0, 20));
  let from = 'files f';
  let where = '1=1';
  const binds = [];
  if (words.length && ftsOk) {
    from += ' JOIN files_fts x ON x.rowid = f.id';
    where += ' AND files_fts MATCH ?';
    binds.push(ftsQuery(words));
  } else {
    for (const w of words) { where += ' AND (f.title_norm LIKE ? OR f.author_norm LIKE ?)'; binds.push(`%${w}%`, `%${w}%`); }
  }
  where += ` AND (f.ext IN ${BOOK_EXTS} OR f.ext IN ${AUDIO_EXTS})`;
  const rows = await env.DB.prepare(
    `SELECT CASE WHEN f.ext IN ${AUDIO_EXTS} THEN 'audio' ELSE f.ext END AS k, COUNT(*) AS c
     FROM ${from} WHERE ${where} GROUP BY k`
  ).bind(...binds).all();
  const out = {};
  let total = 0;
  for (const r of rows.results || []) { out[r.k || 'other'] = r.c; total += r.c; }
  out.all = total - (out.audio || 0);
  return out;
}


// Fallback-aware wrappers: try D1 first, flip to the static snapshot on error.
// Last time the snapshot base failed to load (separate from snapOn, which
// tracks D1 being down). Retried at most once a minute.
let snapBaseDown = 0;
// ---------- smart search: retry with the meaningful part of a phrase ----------
// "كتاب تفسير ابن كثير الطبعة القديمة دار السلام" matches nothing although the
// library has the book. When a search comes back empty the bot re-searches with
// the words that carry meaning: what follows an author marker (للكاتب/تأليف/
// بقلم), the head of the title, the trailing author name, or the longest word.
// "كتاب تفسير ابن كثير" searches for "تفسير ابن كثير": a leading word كتاب is
// the user naming the thing, not part of the title. Stripped for every query
// length, before anything else.
function stripLeadingBookWord(text) {
  const t = String(text || '').trim();
  const m = t.match(/^كتاب[\u064B-\u0652]*(?=$|[\s:،,.;\-–—])\s*[:،,.;\-–—]*\s*(.*)$/);
  if (!m) return t;
  const rest = (m[1] || '').trim();
  return rest.length >= 2 ? rest : t;
}

const SMART_STOP = new Set(['كتاب', 'الكتاب', 'كتب', 'الكتب', 'اريد', 'عايز', 'محتاج', 'ابحث',
  'بحث', 'عن', 'في', 'من', 'على', 'الى', 'مع', 'او', 'ثم', 'لو', 'سمحت', 'ممكن', 'هل', 'ما',
  'هو', 'هي', 'هذا', 'هذه', 'نسخه', 'طبعه', 'دار', 'مكتبه', 'تحميل', 'رابط', 'ملف', 'pdf',
  'doc', 'docx', 'للتحميل', 'كامله', 'نسخ', 'اجزاء', 'كل', 'جميع', 'افضل', 'احسن']);
const SMART_AUTHOR_MARK = /(?:للكاتب|للمؤلف|للمولف|تأليف|تاليف|بقلم)\s+(.+)$/;
function smartQueries(text) {
  const raw = String(text || '')
    .replace(/[«»"'’‘“”()\[\]{}،.,:;!?؟\-–—_/\\|]+/g, ' ')
    .replace(/\s+/g, ' ').trim();
  const tokens = raw.split(' ').filter(Boolean);
  const out = [];
  const base = norm(raw);
  const push = q => {
    const v = String(q || '').replace(/\s+/g, ' ').trim();
    if (v.length >= 3 && v.split(' ').length <= 6 && !out.includes(v) && norm(v) !== base) out.push(v);
  };
  const m = raw.match(SMART_AUTHOR_MARK);
  if (m) push(m[1]);
  const last = tokens[tokens.length - 1] || '';
  if (/^لل.{3,}$/.test(last)) push(last.slice(2));
  const sig = tokens.filter(t => t.length > 1 && !SMART_STOP.has(norm(t)));
  if (sig.length >= 3) push(sig.slice(0, 3).join(' '));
  if (sig.length >= 2) push(sig.slice(0, 2).join(' '));
  if (tokens.length >= 3) push(tokens.slice(-2).join(' '));
  if (tokens.length >= 4) push(tokens.slice(-3).join(' '));
  if (sig.length) {
    const longest = sig.slice().sort((a, b) => b.length - a.length)[0];
    if (longest && longest.length >= 4) push(longest);
  }
  return out.slice(0, 4);
}
async function smartSearch(env, text, perPage, audioAsked) {
  for (const cand of smartQueries(text)) {
    try {
      const r = await searchFiles(env, cand, 'all', 0, perPage, audioAsked);
      const items = await dropDeleted(env, polishLocal(r.items, env.MAIN_CHANNEL));
      if (items.length) return { q: cand, items, hasMore: r.hasMore, next: r.next, counts: r.counts };
    } catch (e) {}
  }
  return null;
}

async function searchFiles(env, q, ext, offset, limit, includeAudio, afterId) {
  // The static snapshot is the permanent catalog base: it holds every row from
  // the complete D1 dump plus every staged export (341k+), so a D1 daily cap,
  // a reset or a partial re-ingest can never shrink what users can find or the
  // count they see. D1 is queried as a live extension on page 0 so books added
  // after the snapshot was built show up immediately; the next rebuild folds
  // them into the base.
  let base = null;
  if (Date.now() - snapBaseDown > 5000) {
    try { base = await snapSearch(q, ext, offset, limit, includeAudio, afterId || 0, env); }
    catch (e) { snapBaseDown = Date.now(); }  // snapshot unreachable: serve from D1
  }
  if (!base) {
    if (offset >= 1000) return { items: [], hasMore: false };
    try { return await searchFilesDB(env, q, ext, offset, limit, includeAudio); }
    catch (e) { return { items: [], hasMore: false, degraded: true }; }  // never throw: callers always reply
  }
  // Live extension on page 0: the static base is only as fresh as its last
  // build, so a book uploaded or posted after that build used to be invisible
  // whenever the snapshot had any hit for the query. D1 rows above
  // env.SNAP_MAX_ID (the snapshot's last row id, set in wrangler vars) are the
  // post-build ones; they come back newest-first, so they are merged on top and
  // deduped by title. Paging beyond page 0 stays snapshot-only.
  // البحث النصي لازم يشوف D1 كمان ولو السنابشوت شغال: كتاب جديد أو عنوان
  // اتصلح بعد بناء السنابشوت مكانش بيظهر خالص في البحث.
  // دمج D1 الحيّ بيحصل على الصفحة الأولى بس. لو معانا cursor، الصفحة دي مش
  // الأولى: الدمج كان بيرجّع نفس الصفوف الحيّة فوق كل صفحة فالصفحات بتتكرر.
  // صفحة كاملة من السنابشوت = مش محتاجين D1. بنضرب D1 بس لو الصفحة ناقصة
  // (يعني ممكن يكون فيه كتاب جديد لسه مش في السنابشوت).
  if (q && offset === 0 && !afterId && (base.items || []).length < limit) {
    try {
      const live = await withTimeout(searchFilesDB(env, q, ext, offset, limit, includeAudio), 800);
      const liveItems = live.items || [];
      if (!base.items.length) {
        if (liveItems.length) return { items: liveItems, hasMore: live.hasMore, counts: await countExt(env, q).catch(() => null) };
      } else {
        // مفيش فلترة بالـid: صف قديم اتصلح عنوانه (أو كان ناقص في السنابشوت)
        // لازم يظهر برضه. التكرار بيتشال بمطابقة العنوان.
        const fresh = liveItems;
        const have = new Set(base.items.map(x => titleKey(x.file_name || x.title)));
        const add = fresh.filter(r => !have.has(titleKey(r.file_name || r.title)));
        if (add.length) base.items = add.concat(base.items).slice(0, limit);
      }
    } catch (e) {}
  }
  let liveNewestRow = null;
  if (!q && offset === 0) {
    // "Latest additions" is a date list. Merge the live D1 rows with the
    // snapshot page and sort the whole page by created_at — never by id, whose
    // order has nothing to do with when a book was added (bulk imports carry
    // huge ids and used to sit on top of everything added since).
    try {
      const live = await withTimeout(searchFilesDB(env, q, ext, offset, limit, includeAudio), 2500);
      const have = new Set(base.items.map(x => titleKey(x.file_name || x.title)));
      const add = (live.items || []).filter(r => !have.has(titleKey(r.file_name || r.title)));
      const all = add.concat(base.items);
      all.sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0));
      // أحدث صف في D1 بيتثبّت أول القائمة مهما كان: القسم تراكمي والجديد فوق،
      // وممنوع أي شرط/تشابه عناوين يمنعه من الظهور.
      const liveTop = (live.items || []).slice().sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0))[0];
      liveNewestRow = liveTop || null;
      if (liveTop) {
        const lid = Number(liveTop.id);
        const rest = all.filter(x => Number(x.id) !== lid);
        base.items = [liveTop].concat(rest).slice(0, limit);
      } else {
        base.items = all.slice(0, limit);
      }
    } catch (e) {}
  }
  // One search for both the bot and the mini app: the bundle-only books (ids
  // from NEW_BASE up, added after the snapshot was built) are merged here, and
  // the page is re-ranked by how many query words each title carries. Doing it
  // inside searchFiles is what keeps the bot and the app showing the same order
  // for the same query — two separate merge sites drifted apart once already.
  // الصفحات اللي بتيجي بـcursor مش صفحة أولى: إضافة «أحدث المطابقات» فوقها
  // كانت بتكرر نفس الصفوف في أول كل صفحة.
  if (offset === 0 && !afterId) {
    // Same cleaning and same channel order for every caller (bot + app).
    base.items = polishLocal(base.items || [], env.MAIN_CHANNEL, base.fuzzy || !q);
    // الصفحة ممنوع تنقص عن اللي رجّعه السنابشوت: إضافة «أحدث المطابقات» كانت
    // بتزحم الصفحة فتقصّ نتائج كتالوج موجودة (٢٠ من ٣٠ ظاهرين).
    const pageCount = (base.items || []).length;
    const seen = new Set((base.items || []).map(f => f.id));
    const fresh = recentMatches(q, ext, limit).filter(f => !seen.has(f.id));
    if (fresh.length) base.items = fresh.concat(base.items || []).slice(0, Math.max(limit * 2, fresh.length));
    if (q && base.items.length > 1) {
      const qw = norm(q).split(/\s+/).filter(w => w.length > 1);
      const nqFull = norm(q);
      const score = f => {
        const nt = norm(f.title);
        const t = nt + ' ' + norm(f.author || '');
        let n = 0;
        for (const w of qw) if (t.includes(w) || t.includes(w.replace(/^و/, ''))) n++;
        if (nqFull && nt.includes(nqFull)) n += 3;
        return n;
      };
      const scored = base.items.map((f, i) => ({ f, i, s: score(f) }));
      scored.sort((a, b) => b.s - a.s || a.i - b.i);
      base.items = scored.map(x => x.f).slice(0, Math.max(limit, pageCount));
    }
  }
  // آخر خطوة: أحدث كتاب دخل الكتالوج يبقى أول «أحدث الإضافات» مهما عمل
  // polishLocal أو recentMatches أو volSort بعده.
  if (!q && offset === 0) {
    // آخر ٥ صفوف في الكتالوج (استعلام رخيص)، وأول واحد منهم مش عنوان مكسور
    // هو اللي بيتثبّت فوق — مش معتمد على البحث الكامل اللي ممكن يتأخر أو يفشل.
    try {
      const top = await withTimeout(env.DB.prepare(
        'SELECT id, title, title_norm, file_name, author, author_norm, ext, size_bytes, channel, message_id, created_at FROM files ORDER BY created_at DESC, id DESC LIMIT 5'
      ).all(), 5000);
      // أحدث صف **عنوانه مقروء**: أسماء الهاش/الكود (59e104d4...mp3) ممنوعة
      // تظهر للمستخدم، فبنتخطاها وناخد اللي بعدها.
      const rows = (top.results || []).filter(r => !junkRow(r));
      if (rows.length) liveNewestRow = rows[0];
    } catch (e) {}
  }
  if (!q && offset === 0 && liveNewestRow) {
    const lid = Number(liveNewestRow.id);
    base.items = [liveNewestRow].concat((base.items || []).filter(x => Number(x.id) !== lid)).slice(0, limit);
  }
  return base;
}
async function countExt(env, q) {
  if (snapOn) return null;
  try { return await countExtDB(env, q); } catch (e) { snapNote(); return null; }
}
async function suggestTitles(env, q, limit = 5) {
  if (!snapOn) { try { return await suggestTitlesDB(env, q, limit); } catch (e) { snapNote(); } }
  return snapSuggest(q, limit);
}

// ---------- local result polish: clean titles, dedupe, channel ranking ----------
// Reversed or letter-split titles ("ا_لاح_ت_س_اب", "ل ى ش") come from some scraped sources: never show them.
function garbledTitle(t) {
  const s = String(t || '');
  const parts = s.split(/[\s_]+/).filter(Boolean);
  if (parts.length < 5) return false;
  return parts.filter(p => p.length <= 2).length / parts.length > 0.5;
}
function cleanTitle(name) {
  let s = String(name || '');
  s = s.replace(/\.(pdf|epub|docx?|txt|mp3|m4a|wav|ogg|zip|rar|7z|mobi|azw3?)$/i, '');
  s = s.replace(/[_.]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s;
}
function titleKey(name) {
  return norm(cleanTitle(name)).replace(/\s+/g, ' ').trim();
}
// One row per book (largest copy wins), his channel first, clean display titles.
// Sources removed at the owner's request: never shown, even if a stale row exists.
const BLOCKED_CHANNELS = new Set(['storytelchat']);
function polishLocal(items, mainChannel, keepOrder) {
  const seen = new Map();
  for (const f of items) {
    if (BLOCKED_CHANNELS.has(f.channel)) continue;
    if (garbledTitle(f.title) && garbledTitle(f.file_name)) continue;
    const cleanTitle_ = cleanTitle(f.file_name || f.title);
    const clean = { ...f, title: cleanTitle_, file_name: cleanTitle_ };
    const k = titleKey(f.file_name || f.title) || String(f.id);
    const prev = seen.get(k);
    if (!prev || (clean.size_bytes || 0) > (prev.size_bytes || 0)) seen.set(k, clean);
  }
  if (keepOrder) return [...seen.values()];  // fuzzy results stay in closeness order
  const own = [], other = [];
  for (const f of seen.values()) (f.channel === mainChannel ? own : other).push(f);
  return own.concat(other);
}
// External rows look like the channel rows: 📕 title (FORMAT · size), one tap downloads.
function fmtExtLabel(e) {
  const bits = [];
  if (e.kind) bits.push(e.kind);
  const mb = e.sizeMb || e.pdfSize || 0;
  if (mb) bits.push(mb + 'MB');
  return `📕 ${e.title}${bits.length ? ' (' + bits.join(' ') + ')' : ''}`;
}
function extRows(aj, ext, kbk) {
  const rows = [];
  for (const a of aj) {
    const row = [{ text: fmtExtLabel(a), url: a.url, style: 'success' }];
    rows.push(row);
    // other format of the same book: its own full-width row (title + format), never a side button
    if (a.alt) rows.push([{ text: `📕 ${a.title} (${a.altKind || 'ملف'})`, url: a.alt, style: 'success' }]);
  }
  for (const e of ext) rows.push([{ text: fmtExtLabel(e), url: e.url, style: 'primary' }]);
  for (const k of kbk) {
    const row = [{ text: fmtExtLabel(k), url: k.url, style: 'primary' }];
    rows.push(row);
    if (k.pdf) rows.push([{ text: `📕 ${k.title} (PDF${k.pdfSize ? ' ' + k.pdfSize + 'MB' : ''})`, url: k.pdf, style: 'success' }]);
  }
  return rows;
}
function extText(aj, ext, kbk) {
  return ''
    + (kbk.length ? '\n\n📗 من كتاب أونلاين:' : '')
    + (ext.length ? '\n\n📙 من المكتبة الوقفية:' : '');
}

// ---------- external relevance: only real title matches ----------
const QSTOP_RE = /^(كتاب|كتب|تحميل|برابط|مجانا|مجاناً|كامل|بجوده|عالية|pdf|من|في|علي|الي|عن|ان|إن)$/;
function qTerms(q) {
  return norm(q).split(/\s+/).filter(w => w.length > 2 && !QSTOP_RE.test(w));
}
// Every query word must match the title/author (substring, or one typo away
// from a title word). Returns 0 for weak/fuzzy hits; otherwise coverage plus
// a phrase bonus, so callers can rank exact matches first.
function relScore(title, author, q) {
  const words = qTerms(q);
  if (!words.length) return 0;
  const t = norm((title || '') + ' ' + (author || ''));
  const twords = t.split(/\s+/).filter(Boolean);
  let hit = 0;
  for (const w of words) {
    if (t.includes(w)) { hit++; continue; }
    if (twords.some(tw => Math.abs(tw.length - w.length) <= 1 && editDist(w, tw, 1) <= 1)) hit++;
  }
  if (hit < words.length) return 0;
  return hit + (t.includes(norm(q).replace(/\s+/g, ' ').trim()) ? 1 : 0);
}

// ---------- fuzzy suggestions ----------
function editDist(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  // Optimal string alignment (Levenshtein + adjacent swap), early exit past max.
  let p2 = null, p1 = Array.from({ length: b.length + 1 }, (_, k) => k);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(p1[j] + 1, cur[j - 1] + 1, p1[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (p2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, p2[j - 2] + 1);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    p2 = p1; p1 = cur;
  }
  return p1[b.length];
}
// Phonetic key for Arabic spelling slips: look-alike / sound-alike letters share a key.
const PHON = { 'ظ': 'ض', 'ذ': 'ز', 'ث': 'س', 'ص': 'س', 'ط': 'ت', 'ق': 'ك', 'غ': 'ع', 'ء': 'ا', 'ؤ': 'ا', 'ئ': 'ا' };
function phon(w) {
  return String(w).replace(/[ظذثصطقغءؤئ]/g, c => PHON[c] || c).replace(/(.)\1+/g, '$1').replace(/ي(?=ي)/g, '');
}
const STOP_Q = new Set(['كتاب', 'كتب', 'الكتاب', 'غير', 'موجود', 'محليا', 'تحميل', 'حمل', 'pdf', 'في', 'من', 'على', 'عن', 'الى', 'هذا', 'هذه', 'اريد', 'ابغي', 'عايز', 'عاوز', 'ممكن', 'لو', 'سمحت']);

function tokenScore(nq, cand) {
  const qw = nq.split(/\s+/).filter(Boolean).slice(0, 8);
  const cw = String(cand || '').split(/[\s_\-–—.,()]+/).filter(Boolean).slice(0, 40);
  if (!qw.length || !cw.length) return 99;
  let total = 0;
  for (const w of qw) {
    let best = 4;
    for (const c of cw) {
      const nc = norm(c);
      if (!nc || nc.length < 2) continue;
      if (nc.length >= 3 && w.length >= 3 && (nc.includes(w) || w.includes(nc))) { best = Math.min(best, Math.abs(nc.length - w.length) > 2 ? 0.5 : 0); continue; }
      if (nc[0] !== w[0]) continue; // cheap gate: edit distance only within same first letter
      best = Math.min(best, editDist(w, nc, 3));
    }
    total += best;
  }
  return total / qw.length;
}

function prettyTitle(t) {
  let x = String(t || '');
  x = x.replace(/\.[a-z0-9]{2,5}$/i, '');
  x = x.replace(/^[A-Za-z]{3,}\d{3,}[_\s-]+/, '');
  x = x.replace(/[_{}]+/g, ' ').replace(/\s+/g, ' ').trim();
  // «جلد_1» و«جزء 2» لازم يبقوا «المجلد ١» و«الجزء ٢» — الاسم الخام مايتعرضش.
  x = x.replace(/\bجلد\s*(\d+|[٠-٩]+)/g, 'المجلد $1').replace(/\bجزء\s*(\d+|[٠-٩]+)/g, 'الجزء $1');
  x = x.replace(/\s+/g, ' ').trim();
  return x || String(t || '');
}

async function suggestTitlesDB(env, q, limit = 3) {
  const words = norm(q).split(/\s+/).filter(x => x.length >= 2).slice(0, 6).map(x => x.slice(0, 20));
  if (!words.length) return [];
  // Candidates: rows matching ANY word (prefix on each), scored against ALL
  // words in JS. FTS exact tokens do not cover typos; a trigram FTS table is
  // queued post-ingest to make D1-side matching fully typo-tolerant.
  let rows;
  const orQ = words.map(w => '"' + w.replace(/"/g, '') + '" OR "' + w.replace(/"/g, '') + '"*').join(' OR ');
  if (ftsOk) {
    rows = await env.DB.prepare(
      `SELECT f.id, f.title, f.title_norm, f.file_name, f.author_norm FROM files f
       JOIN files_fts x ON x.rowid = f.id
       WHERE files_fts MATCH ? ORDER BY f.id DESC LIMIT 250`
    ).bind(orQ).all();
  } else {
    const where = words.map(() => '(title_norm LIKE ? OR author_norm LIKE ?)').join(' OR ');
    const binds = [];
    for (const w of words) { binds.push(`%${w}%`, `%${w}%`); }
    rows = await env.DB.prepare(
      `SELECT id, title, title_norm, file_name, author_norm FROM files WHERE ${where}
       ORDER BY id DESC LIMIT 250`
    ).bind(...binds).all();
  }
  const scored = [];
  for (const r of rows.results || []) {
    const title = String(r.title || r.file_name || '').trim();
    if (!title) continue;
    const s = scoreRow(words, (r.title_norm || '') + ' ' + norm(r.file_name || ''), r.author_norm || '');
    if (s.cover === 0 || s.score < 0.8) continue;
    scored.push({ id: r.id, pretty: prettyTitle(title), ...s });
  }
  return rankScored(scored, limit, new Set());
}

// ---------- custom button icons (Telegram custom emoji pack owned by the bot) ----------
const ICON = {
  search: '5787597031270785832',
  book: '5785239901679132333',
  star: '5785259254801769652',
  mega: '5787383056000098329',
  info: '5787535952540868498',
  dl: '5787650005397413705',
};

// ---------- file delivery ----------
// Result cards: one per row. A long title is cut by Telegram on the button, so
// when any title is long the full names are listed, numbered, in the message
// text and the buttons carry the same numbers.
function cardList(items, nameOf) {
  const meta = items.map(f => ({ f, t: String(nameOf(f) || '').replace(/\s+/g, ' ').trim() }));
  const long = meta.some(m => m.t.length > 36);
  const rows = meta.map((m, i) => {
    const f = m.f;
    const suffix = ` (${isAudioExt(f.ext) ? 'صوتي' : (f.ext || '').toUpperCase()} ${fmtSize(f.size_bytes)})`;
    const label = long ? `${i + 1}. ${m.t.slice(0, 70)}${suffix}` : `📕 ${m.t.slice(0, 70)}${suffix}`;
    if (f.file_id || f.delivery === 'copy') return [{ text: label, callback_data: 'dl:' + f.id, style: 'primary', icon_custom_emoji_id: ICON.book }];
    return [{ text: label, url: f.link, style: 'primary', icon_custom_emoji_id: ICON.book }];
  });
  let listText = '';
  if (long) {
    listText = meta.map((m, i) => `${i + 1}. ${m.t.slice(0, 150)}`).join('\n\n');
    if (listText.length > 3800) listText = meta.map((m, i) => `${i + 1}. ${m.t.slice(0, 80)}`).join('\n');
    listText = listText.slice(0, 3900);
  }
  return { rows, listText };
}
// The audiobooks list uses the same card pattern as the books search: same
// label shape, same numbering when titles are long, same listText rules, same
// paging and filter buttons. Only the action differs: a card opens the book.
function cardListAudio(books) {
  const meta = books.map(b => ({ b, t: String(b.title || '').replace(/\s+/g, ' ').trim() }));
  const long = meta.some(m => m.t.length > 36);
  const rows = meta.map((m, i) => {
    const b = m.b;
    const suffix = ` (صوتي ${b.size || fmtSize(b.size_bytes)})`;
    const label = long ? `${i + 1}. ${m.t.slice(0, 70)}${suffix}` : `🎧 ${m.t.slice(0, 70)}${suffix}`;
    return [{ text: label, callback_data: 'abk:' + b.id, style: 'primary', icon_custom_emoji_id: ICON.book }];
  });
  let listText = '';
  if (long) {
    listText = meta.map((m, i) => `${i + 1}. ${m.t.slice(0, 150)}`).join('\n\n');
    if (listText.length > 3800) listText = meta.map((m, i) => `${i + 1}. ${m.t.slice(0, 80)}`).join('\n');
    listText = listText.slice(0, 3900);
  }
  return { rows, listText };
}

// The owner's caption rule for every delivered file (19 Dec): the file name
// with its extension, a blank line, then the bot username. Nothing else.
function fileCaption(file, env) {
  let name = String((file && (file.file_name || file.title)) || '').replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
  const ext = String((file && file.ext) || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  // The stored name often already ends with its own extension (x.mp3) while
  // file.ext says mpeg/mp4: never append a second one (x.mp3.mpeg).
  if (ext && !/\.[a-z0-9]{1,5}$/i.test(name)) name += '.' + ext;
  return `📕 ${name}\n\n📚 @${env.BOT_USERNAME}`;
}
async function deliverFile(env, settings, chatId, file) {
  const protect = settings.protect_content === '1';
  // A book that lives in the storage channel is always delivered by copying the
  // channel message: its old file_id (if any) belongs to a previous bot, and
  // falling through to the source-channel link is what opened Telegram X.
  const storedRow = String(file.channel || '') === '6015972238' && Number(file.message_id || 0) > 0;
  if (storedRow) {
    // A channel id stored as plain digits is the -100… supergroup id without
    // its prefix: Telegram only accepts the full form.
    const from0 = String(file.channel).startsWith('-') ? String(file.channel) : ('-100' + String(file.channel));
    const r0 = await tg(env, 'copyMessage', {
      chat_id: chatId, from_chat_id: from0,
      message_id: Number(file.message_id), protect_content: protect,
    });
    if (r0 && r0.ok) {
      try {
        const mid0 = r0.result && r0.result.message_id;
        if (mid0) await tg(env, 'editMessageCaption', { chat_id: chatId, message_id: mid0, caption: fileCaption(file, env) });
      } catch (e) {}
      return r0;
    }
  }
  if (file.file_id) {
    const r = await tg(env, 'sendDocument', {
      chat_id: chatId, document: file.file_id,
      caption: fileCaption(file, env),
      protect_content: protect,
    });
    if (r && r.ok) return r;
    // A file_id belongs to the bot that received it: after a bot change (or a
    // revoked token) it is dead, so fall through to a channel copy or the link
    // instead of failing the download.
  }
  if (file.delivery === 'copy' && file.channel && file.message_id) {
    const fromChat = String(file.channel).startsWith('-') ? String(file.channel)
      : (/^\d+$/.test(String(file.channel)) ? '-100' + String(file.channel) : '@' + file.channel);
    const r = await tg(env, 'copyMessage', {
      chat_id: chatId, from_chat_id: fromChat,
      message_id: file.message_id, protect_content: protect,
    });
    if (r && r.ok) {
      // copyMessage keeps the channel's own caption, so replace it with the
      // owner's format on the copy the bot just sent.
      try {
        const mid = r.result && r.result.message_id;
        if (mid) await tg(env, 'editMessageCaption', { chat_id: chatId, message_id: mid, caption: fileCaption(file, env) });
      } catch (e) {}
      return r;
    }
    // fallback to link
  }
  // صف «link» مش معناه إن مفيش نسخة نقدر نبعتّها: البوت عضو في القناة، فبنجرّب
  // الكوبي منها (وبعده forward) قبل ما نبعت الرابط. ده كان سبب «مفيش ملف بيتبعت».
  if (file.channel && Number(file.message_id) > 0) {
    const fc = String(file.channel).startsWith('-') ? String(file.channel)
      : (/^\d+$/.test(String(file.channel)) ? '-100' + String(file.channel) : '@' + String(file.channel));
    let rc = await tg(env, 'copyMessage', { chat_id: chatId, from_chat_id: fc, message_id: Number(file.message_id), protect_content: protect });
    if (!(rc && rc.ok)) {
      rc = await tg(env, 'forwardMessage', { chat_id: chatId, from_chat_id: fc, message_id: Number(file.message_id), protect_content: protect });
    }
    if (rc && rc.ok) {
      try { const mid = rc.result && rc.result.message_id; if (mid) await tg(env, 'editMessageCaption', { chat_id: chatId, message_id: mid, caption: fileCaption(file, env) }); } catch (e) {}
      return rc;
    }
  }
  if (file.link || (file.channel && file.message_id)) {
    const lnk = file.link || postLink(file.channel, file.message_id);
    return tg(env, 'sendMessage', {
      chat_id: chatId,
      text: `📕 ${file.file_name || file.title}\n📎 ${file.ext ? file.ext.toUpperCase() + ' · ' : ''}${fmtSize(file.size_bytes)}${Number(file.size_bytes || 0) > 50 * 1024 * 1024 ? '\n\n⚠️ الملف أكبر من حد تليجرام للبوتات (٥٠ ميجا)، فبعتلك الرابط المباشر بدل الملف.' : ''}`,
      reply_markup: { inline_keyboard: [[{ text: '⬇️ فتح الملف في القناة', url: lnk }]] },
    });
  }
  return tg(env, 'sendMessage', { chat_id: chatId, text: `تعذر تسليم: ${file.title}` });
}

let forcedCache = { at: 0, list: null };
async function forcedList(env) {
  // No gate: an empty list means every membership check passes. The old
  // per-channel logic is kept below as forcedListLegacy for reference.
  return [];
}
async function forcedListLegacy(env) {
  if (forcedCache.list && (Date.now() - forcedCache.at) < 300000) return forcedCache.list;
  try {
    const rows = await env.DB.prepare('SELECT username FROM forced_channels WHERE active = 1').all();
    let list = (rows.results || []).map(r => r.username);
    if (!list.length && env.MAIN_CHANNEL) {
      // First run: seed the main channel so the gate is on by default; admins can remove it.
      const seeded = await env.DB.prepare("SELECT value FROM settings WHERE key = 'forced_seeded'").first();
      if (!seeded) {
        const mc = String(env.MAIN_CHANNEL).toLowerCase();
        await env.DB.prepare('INSERT OR IGNORE INTO forced_channels(username, active) VALUES(?, 1)').bind(mc).run();
        await env.DB.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES('forced_seeded', '1')").run();
        list = [mc];
      }
    }
    forcedCache = { at: Date.now(), list };
    return forcedCache.list;
  } catch (e) { snapNote(); }
  // D1 unavailable: fall back to the env list, then the snapshot's published
  // list, then the main-channel default. The gate must never silently turn
  // off — fail closed, not open. Fallback lists are deliberately NOT cached
  // in forcedCache so the live config takes over as soon as D1 recovers.
  if (env.FORCED_CHANNELS) {
    const l = String(env.FORCED_CHANNELS).split(',')
      .map(x => x.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
    if (l.length) return l;
  }
  try {
    const meta = await snapMeta();
    if (Array.isArray(meta.forced_channels) && meta.forced_channels.length) return meta.forced_channels;
  } catch (e) {}
  return env.MAIN_CHANNEL ? [String(env.MAIN_CHANNEL).toLowerCase()] : [];
}

const memberCache = new Map();  // userId -> {at, missing}; Telegram calls are the slowest hop
// The owner removed the subscription gate: the bot is open to anyone, on every
// path (/start, search, download, audiobooks). checkForced stays as a no-op so
// every call site keeps working without a rewrite.
// بوابة الاشتراك الإجباري اتشالت بالكامل — مفيش دالة تحقق عضوية.

// ---------- webhook ----------
async function handleUpdate(env, update, ctx2) {
  // أغلفة مرفوعة من حسابات المستخدمين: لازم تتعالج قبل أي قراءة إعدادات،
  // لأن getSettings بيروح D1 ولو وقع التحديث بيضيع قبل ما نوصل.
  if (update.channel_post) {
    try {
      const m0 = update.channel_post;
      const capM0 = String(m0.caption || '').trim().match(/^[cs](\d+)\.jpg$/i);
      if (capM0) {
        const cid0 = Number(capM0[1]);
        const doc0 = m0.document || null;
        const ph0 = Array.isArray(m0.photo) && m0.photo.length ? m0.photo[m0.photo.length - 1] : null;
        const fid0 = doc0 ? String(doc0.file_id || '') : (ph0 ? String(ph0.file_id || '') : '');
        try { if (env.AUDIO_KV) await env.AUDIO_KV.put('dbg:cap2', JSON.stringify({ id: cid0, fid: String(fid0).slice(0, 10), at: Date.now() })); } catch (e) {}
        if (cid0 && fid0) { try { await coverTgPut(env, cid0, fid0); } catch (e) {} }
        return json({ ok: true });
      }
    } catch (e) {}
  }
  const settings = await getSettings(env);

  if (update.message || update.channel_post) {
    const msg = update.message || update.channel_post;
    const chatId = msg.chat.id;

    // Channel post in a channel where the bot is admin: index with file_id
    if (update.channel_post) {
      // غلاف مرفوع من حساب مستخدم (MTProto) في قناة البوت أدمن فيها:
      // الكابشن c<id>.jpg أو s<id>.jpg بيعرّف الكتاب. البوت بياخد الـfile_id
      // من التحديث نفسه ويخزنه غلاف، والرسالة دي مش كتاب فمش بتتفهرس.
      try {
        const capM = String(msg.caption || '').trim().match(/^[cs](\d+)\.jpg$/i);
        if (capM) {
          const cidC = Number(capM[1]);
          const docC = msg.document || null;
          const photoC = Array.isArray(msg.photo) && msg.photo.length ? msg.photo[msg.photo.length - 1] : null;
          const fidC = docC ? String(docC.file_id || '') : (photoC ? String(photoC.file_id || '') : '');
          try { await kvPut(env, 'dbg:cap', JSON.stringify({ id: cidC, fid: fidC.slice(0, 12), chat: msg.chat.id, at: Date.now() })); } catch (e) {}
          if (cidC && fidC) { try { await coverTgPut(env, cidC, fidC); } catch (e) {} }
          return json({ ok: true });
        }
      } catch (e) {}
      // قناة تخزين الكتب: البوت أدمن فيها، فأي نسخة بتوصلها بتيجي معاها
      // channel_post فيه file_id البوت نفسه. بنسجّله بمفتاح خاص بالرسالة
      // عشان التنزيل المباشر جوه الميني آب يلاقيه.
      if (String(msg.chat.id) === String(BOOKS_STORE_CHAT)) {
        const docH = msg.document || msg.audio || msg.video;
        const fidH = docH ? String(docH.file_id || '') : '';
        if (fidH) { try { await env.DB.prepare("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind('bfid:' + msg.message_id, fidH).run(); } catch (e) {} }
      }
      // Our audiobooks storage channel: the bot is an admin there, so every
      // forwarded file reaches it as a channel_post with a file_id the bot can
      // re-send later. Record it and keep it out of the library index.
      const storeName = await storeChannel(env).catch(() => '');
      const chatU = String(msg.chat.username || '').toLowerCase();
      if (storeName && (chatU === String(storeName).replace(/^@/, '').toLowerCase() || String(msg.chat.id) === String(storeName))) {
        const docS = msg.document || msg.audio || msg.video;
        const photoS = Array.isArray(msg.photo) && msg.photo.length ? msg.photo[msg.photo.length - 1] : null;
        const fidS = docS ? String(docS.file_id || '') : (photoS ? String(photoS.file_id || '') : '');
        if (fidS) {
          const kind = msg.audio ? 'audio' : (msg.document ? 'document' : (photoS ? 'photo' : 'video'));
          try {
            await env.DB.prepare('INSERT OR REPLACE INTO audio_store(store_msg, file_id, kind, size_bytes, dur) VALUES(?,?,?,?,?)')
              .bind(msg.message_id, fidS, kind, Number((docS && docS.file_size) || (photoS && photoS.file_size)) || 0, Number((docS && docS.duration)) || 0).run();
            // The catalog row may have been written before this post arrived:
            // attach the file_id now so the bot can send the file directly.
            await env.DB.prepare('UPDATE audio_files SET file_id = ? WHERE store_msg = ? AND file_id = \'\'').bind(fidS, msg.message_id).run();
            await env.DB.prepare('UPDATE audio_books SET cover_file_id = ? WHERE cover_msg_store = ? AND cover_file_id = \'\'').bind(fidS, msg.message_id).run();
          } catch (e) { console.error('audio_store write failed:', (e && e.message) || e); }
        }
        return;
      }
      const doc = msg.document || msg.audio || msg.video;
      if (doc) {
        const username = (msg.chat.username || '').toLowerCase();
        const title = doc.file_name || msg.caption || 'ملف';
        const ext0 = extOf(doc.file_name || '') || (!msg.document && msg.audio ? 'audio' : '');
        await upsertFile(env, {
          title, file_name: doc.file_name || '', author: extractAuthor(title, msg.caption),
          ext: ext0, size_bytes: doc.file_size || 0,
          channel: username, message_id: msg.message_id,
          link: username ? `https://t.me/${username}/${msg.message_id}` : '',
          file_id: doc.file_id, delivery: 'copy',
        });
        if (username) {
          await env.DB.prepare(
            'UPDATE channels SET last_message_id = MAX(last_message_id, ?), bot_member = 1 WHERE username = ?'
          ).bind(msg.message_id, username).run();
        }
      }
      return;
    }

    const from = msg.from || {};
    defer(ctx2, trackUser(env, from));
    if (msg.chat.type === 'private') defer(ctx2, notifyOwnerMsg(env, msg, 'رسالة خاصة للبوت'));

    // Owner export ingest: Telegram Desktop result.json
    if (msg.document && msg.chat.type === 'private' && isOwner(env, from.id) && /\.json$/i.test(msg.document.file_name || '')) {
      await handleExportIngest(env, chatId, msg);
      return;
    }

    // Owner link to a big export file (Drive/direct): queue for crawler pull
    if (msg.chat.type === 'private' && isOwner(env, from.id) && msg.text && /https?:\/\/\S+/.test(msg.text) && /@([A-Za-z0-9_]{3,})/.test(msg.text)) {
      const um = /@([A-Za-z0-9_]{3,})/.exec(msg.text);
      const lm = /https?:\/\/\S+/.exec(msg.text);
      const uname = um[1].toLowerCase();
      const exists = await env.DB.prepare('SELECT username FROM channels WHERE username = ?').bind(uname).first();
      if (exists && /(drive\.google|dropbox|docs\.google|\/result\.json|github\.com.*\/releases)/i.test(lm[0])) {
        await env.DB.prepare('INSERT INTO export_jobs(url, channel) VALUES(?, ?)').bind(lm[0], uname).run();
        await tg(env, 'sendMessage', { chat_id: chatId, text: `📥 سجّلت رابط التصدير لقناة @${uname}. سأفهرسه تلقائيًا في الجولة القادمة وأخبرك بالنتيجة.` });
        return;
      }
    }

    // Owner sends or forwards an audiobook: store it and add it to the catalog.
    if (msg.chat.type === 'private' && isOwner(env, from.id) &&
        (msg.audio || (msg.document && isAudioExt(extOf(msg.document.file_name || ''))))) {
      await ingestOwnerAudio(env, settings, chatId, msg);
      return;
    }

    // غلاف كتاب أضافه الأدمن: بعد ما يختار «بغلاف» يبعت الصورة هنا
    if (msg.photo && msg.chat.type === 'private' &&
        (isOwner(env, from.id) || (await isAdmin(env, settings, from.id)))) {
      // غلاف كتاب صوتي (cva_): الغلاف يتخزن كـ file_id على audio_books
      let aid = 0;
      try {
        const pa = JSON.parse(String(settings['cvpa_' + from.id] || '') || '{}');
        aid = Number(pa && pa.id) || 0;
      } catch (e) { aid = 0; }
      if (aid) {
        const pha = msg.photo[msg.photo.length - 1];
        let okA = false;
        try {
          const ra = await env.DB.prepare('UPDATE audio_books SET cover_file_id = ? WHERE id = ?')
            .bind(String(pha && pha.file_id || ''), aid).run();
          okA = !!(ra && ra.success !== false);
        } catch (e) { okA = false; }
        await setSetting(env, 'cvpa_' + from.id, '');
        await tg(env, 'sendMessage', { chat_id: chatId, text: okA ? '✅ حطيت الصورة غلاف للكتاب الصوتي.' : '⚠️ مقدرتش أحفظ الصورة كغلاف دلوقتي.' });
        return;
      }
      let pid = await coverPendingGet(env, from.id);
      if (!pid) {
        try {
          const pend = JSON.parse(String(settings['cvp_' + from.id] || '') || '{}');
          pid = Number(pend && pend.id) || 0;
        } catch (e) { pid = 0; }
      }
      if (pid) {
        const ph = msg.photo[msg.photo.length - 1];
        let ok = await coverStoreFromPhoto(env, ph && ph.file_id, pid);
        // كتاب متعدد الأجزاء: نفس الغلاف لكل الأجزاء.
        try {
          const ps = await partsStateGet(env, from.id);
          if (ps && ps.stage === 'cover' && Array.isArray(ps.ids) && ps.ids.length > 1) {
            for (const pid2 of ps.ids) { if (Number(pid2) !== Number(pid)) { try { await coverStoreFromPhoto(env, ph && ph.file_id, Number(pid2)); } catch (e) {} } }
            ok = true;
            await partsStateClear(env, from.id);
          } else if (ps && ps.stage === 'cover') { await partsStateClear(env, from.id); }
        } catch (e) {}
        await setSetting(env, 'cvp_' + from.id, '');
        await coverPendingSet(env, from.id, 0);
        await tg(env, 'sendMessage', { chat_id: chatId, text: ok ? '✅ حطيت الصورة غلاف للكتاب.' : '⚠️ مقدرتش أحفظ الصورة كغلاف دلوقتي.' });
        return;
      }
      // مفيش كتاب مستني غلاف: نقولها بوضوح بدل السكوت.
      await tg(env, 'sendMessage', { chat_id: chatId, text: 'مفيش كتاب مستني غلاف دلوقتي. ابعت الملف الأول (أو /admin) وبعدها ابعت صورة الغلاف.' });
      return;
    }

    // Document forwarded/sent to the bot in private: cache file_id
    const doc = msg.document || msg.audio || msg.video;
    // جزء من كتاب متعدد الأجزاء؟ الملف ده جزء، مش كتاب جديد.
    if (doc && msg.chat.type === 'private') {
      try {
        const pst0 = await partsStateGet(env, from.id);
        if (pst0 && pst0.stage === 'collect' &&
            (isOwner(env, from.id) || (await isAdmin(env, settings, from.id)))) {
          await ingestPart(env, chatId, msg, pst0, from);
          return;
        }
      } catch (e) { console.error('parts collect:', (e && e.message) || e); }
    }
    if (doc && msg.chat.type === 'private') {
      // Owner and admins go straight into the catalog. Everyone else goes to a
      // review queue: an open path would let a stranger put a file (or malware)
      // in front of every user.
      if (!isOwner(env, from.id) && !(await isAdmin(env, settings, from.id)) && !isTrustedForwarder(from.id, msg)) {
        const fwd0 = msg.forward_from_chat && msg.forward_from_chat.username
          ? msg.forward_from_chat.username.toLowerCase() : '';
        const title0 = doc.file_name || msg.caption || 'ملف';
        const extP = extOf(doc.file_name || '') || (!msg.document && msg.audio ? 'audio' : '');
        const authorP = extractAuthor(title0, msg.caption) || '';
        const shown = title0.replace(/\.[A-Za-z0-9]{1,5}$/, '');
        if (!isBookExt(extP) && !isAudioExt(extP)) {
          await tg(env, 'sendMessage', {
            chat_id: chatId,
            text: '📥 الملفات المقبولة للمكتبة: PDF، EPUB، Word، أو ملف صوتي.\nابعت الكتاب بصيغة من دول وأنا أعرضه على المشرف.',
          });
          return;
        }
        if (await bumpCounter('submit', from.id, 20)) {
          await tg(env, 'sendMessage', { chat_id: chatId, text: '⏳ وصلتنا ملفات كثيرة من حسابك دلوقتي. جرّب تاني بعد شوية.' });
          return;
        }
        let queued = false;
        try {
          await withPendingTable(env, () => env.DB.prepare(
            `INSERT INTO pending_files(user_id, user_name, title, title_norm, file_name, author, author_norm, ext, size_bytes, file_id, channel, message_id)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
          ).bind(
            from.id, String([from.first_name, from.last_name].filter(Boolean).join(' ') || '').slice(0, 80),
            title0, norm(title0), String(doc.file_name || '').slice(0, 500), authorP, norm(authorP),
            extP, Number(doc.file_size) || 0, String(doc.file_id || ''), fwd0, Number(msg.forward_from_message_id) || 0
          ).run());
          queued = true;
        } catch (e) { console.error('pending insert failed:', (e && e.message) || e); }
        await tg(env, 'sendMessage', {
          chat_id: chatId,
          text: queued
            ? `📥 استلمت «${shown}».\nكتابك قيد المراجعة، وهيتضاف للمكتبة بعد موافقة المشرف.`
            : '📥 استلمت الملف، بس التسجيل مش متاح دلوقتي. ابعت تاني بعد شوية من فضلك.',
        });
        return;
      }
      // Bot API 7+ بيبعت forward_origin بدل forward_from_chat. من غير ده المصدر
      // بيطلع فاضي، فالقناة بتبقى "غير معتمدة" والكتاب بيروح للمراجعة.
      const _fch = (msg.forward_from_chat) || (msg.forward_origin && msg.forward_origin.chat) || null;
      let fwd = '';
      if (_fch) fwd = String(_fch.username || '').toLowerCase() || String(_fch.id || '').replace(/^-100/, '');
      // settings2 is declared further down (bot-menu section); read the cached
      // settings here instead, or this line throws and the whole update is
      // swallowed with no reply.
      const ingestSettings = await getSettings(env).catch(() => null);
      if (!ingestOpen(ingestSettings) && !sourceAllowed(fwd)) {
        await tg(env, 'sendMessage', {
          chat_id: chatId,
          text: '⛔ الإضافة من مصادر تانية مقفولة دلوقتي من لوحة التحكم (ingest_open=0).',
        });
        return;
      }
      const title = doc.file_name || msg.caption || 'ملف';
      const ext0 = extOf(doc.file_name || '') || (!msg.document && msg.audio ? 'audio' : '');
      // The owner's own book also goes into the books storage channel: the bot
      // then serves it from our copy, so the library keeps working even if the
      // original post is deleted or the source channel disappears.
      let bookStoreMsg = 0;
      if (isOwner(env, from.id) && isBookExt(ext0)) {
        try {
          const cr = await tg(env, 'copyMessage', { chat_id: BOOKS_STORE_CHAT, from_chat_id: msg.chat.id, message_id: msg.message_id });
          if (cr && cr.ok) bookStoreMsg = Number(cr.result.message_id) || 0;
        } catch (e) { bookStoreMsg = 0; }
      }
      const row = {
        title, file_name: doc.file_name || '', author: extractAuthor(title, msg.caption),
        ext: ext0, size_bytes: doc.file_size || 0,
        channel: fwd, message_id: msg.forward_from_message_id || 0,
        link: bookStoreMsg ? '' : (fwd && msg.forward_from_message_id ? `https://t.me/${fwd}/${msg.forward_from_message_id}` : ''),
        file_id: doc.file_id, delivery: bookStoreMsg ? 'copy' : 'file_id',
      };
      if (bookStoreMsg) { row.channel = String(BOOKS_STORE_CHAT); row.message_id = bookStoreMsg; }
      let stored = true;
      let queued = false;
      let newFileId = 0;
      try {
        const ins0 = await upsertFile(env, row);
        newFileId = Number(ins0 && ins0.meta && ins0.meta.last_row_id) || 0;
      } catch (e) {
        stored = false;
        console.error('owner file upsert failed:', (e && e.message) || e);
        // Never lose the book: keep it and let the minute cron write it once D1
        // accepts writes again.
        queued = await queueIngestRetry(env, row);
      }
      const bt = title.replace(/\.[A-Za-z0-9]{1,5}$/, '');
      // الغلاف الأول: تليجرام بيولّد صورة مصغّرة لأول صفحة من الملف نفسه، فبنحفظ
      // file_id بتاعها كغلاف من غير ما نخزن أي بايت عندنا.
      let coverOk = false;
      let coverThumbId = '';
      try {
        const th = doc.thumb || (Array.isArray(doc.thumbs) && doc.thumbs.length ? doc.thumbs[doc.thumbs.length - 1] : null);
        if (th && th.file_id) coverThumbId = String(th.file_id);
      } catch (e) { coverThumbId = ''; }
      if (stored && newFileId && coverThumbId) {
        try { coverOk = await coverTgPut(env, newFileId, coverThumbId); } catch (e) { coverOk = false; }
      }
      // إضافة اللحظة: الصف بيتكتب في الـoverlay عشان يظهر في «أحدث الإضافات»
      // والبحث في نفس اللحظة، من غير ما يستنى تحديث السنابشوت.
      let ovId = 0, overlayOk = false;
      {
        try {
          const nowTs = Math.floor(Date.now() / 1000);
          // الداتابيز مقفولة؟ الكتاب بياخد id مؤقت في نطاق منفصل، وبيظهر فورًا؛
          // ولما يتسجل الحقيقي، الصف المؤقت بيتشال من الـoverlay بالعنوان.
          ovId = Number(newFileId) || (9000000000 + (nowTs % 100000000));
          // D1 مقفولة؟ الغلاف بيتحفظ على الـid المؤقت كمان، وإلا الكتاب بيتسجل
          // بلا غلاف ويفضل 404 لحد ما حد يبعت صورة يدويًا.
          if (!coverOk && coverThumbId && ovId) {
            try { coverOk = await coverTgPut(env, Number(ovId), coverThumbId); } catch (e) {}
          }
          overlayOk = await recentAddPush(env, [
            Number(ovId), bt, doc.file_name || bt, extractAuthor(bt, msg.caption) || '',
            ext0, Number(doc.file_size) || 0, String(row.channel || ''), Number(row.message_id) || 0,
            row.link || '', String(doc.file_id || ''), row.delivery || '', nowTs,
          ]);
        } catch (e) {}
      }
      await tg(env, 'sendMessage', {
        chat_id: chatId,
        text: (stored || overlayOk)
          ? `✅ تمت إضافة «${bt}» وعرضها في المكتبة\n📎 ${extOf(doc.file_name || '').toUpperCase()} · ${fmtSize(doc.file_size)}\n` +
            (coverOk ? '🖼 الغلاف اتاخد من أول صفحة الملف.' : '')
          : (queued
            ? `⏳ استلمت «${bt}» — الداتابيز مشغولة دلوقتي. الملف محفوظ في قائمة الانتظار وهيتسجل تلقائيًا خلال دقايق. مش محتاج تبعته تاني.` + await totalLine()
            : `❌ استلمت «${bt}» بس مقدرتش أسجله (الداتابيز مشغولة). ابعته تاني بعد شوية.` + await totalLine()),
      });
      // أول سؤال بعد استلام الملف: كام جزء؟ (أمر محمد 29 ديسمبر)
      if (overlayOk && ovId) {
        try {
          await partsStateSet(env, from.id, { stage: 'count', ids: [ovId], base: prettyTitle(bt), ext: ext0 });
          const r1 = [], r2 = [];
          for (let n = 1; n <= 6; n++) (n <= 3 ? r1 : r2).push({ text: n === 1 ? 'جزء واحد' : String(n), callback_data: 'pc' + ovId + '_' + n });
          await tg(env, 'sendMessage', {
            chat_id: chatId,
            text: '📚 الكتاب ده كام جزء؟',
            reply_markup: { inline_keyboard: [r1, r2] },
          });
        } catch (e) {}
      }
      // الغلاف بيتطلب بعد جواب سؤال الأجزاء (جزء واحد → غلاف، أكتر → الأجزاء ثم
      // غلاف واحد للكل)، فمفيش طلب غلاف هنا عشان الأدمن مايتلخبطش برسالتين.
      // فيه غلاف بالفعل؟ نسيب له اختيار التغيير بزرار واحد.
      if (stored && newFileId && coverOk) {
        try {
          await tg(env, 'sendMessage', {
            chat_id: chatId,
            text: '🖼 تحب تغيّر الغلاف؟',
            reply_markup: { inline_keyboard: [[{ text: '🖼 غلاف تاني', callback_data: 'cv_' + newFileId }]] },
          });
        } catch (e) {}
      }
      return;
    }

    let text = (msg.text || '').trim();

    // /setpass: الأدمن يحط كلمة سر أوامر الأدمن (hash + salt في KV، مفيش نص).
    if (msg.chat.type === 'private' && /^\/setpass\b/.test(text)) {
      if (!(await isAdmin(env, settings, from.id))) {
        await tg(env, 'sendMessage', { chat_id: chatId, text: 'الأمر ده للأدمن بس.' });
        return;
      }
      const np = text.replace(/^\/setpass\b/, '').trim();
      if (np.length < 4) {
        await tg(env, 'sendMessage', { chat_id: chatId, text: 'ابعت: /setpass كلمة_السر (٤ حروف على الأقل).' });
        return;
      }
      const okSet = await adminPassSet(env, np);
      try { await tg(env, 'deleteMessage', { chat_id: chatId, message_id: msg.message_id }); } catch (e) {}
      await tg(env, 'sendMessage', { chat_id: chatId, text: okSet ? '✅ اتحفظت كلمة سر أوامر الأدمن.' : '⚠️ مقدرتش أحفظها دلوقتي.' });
      return;
    }
    // /del: الأدمن يطلب الحذف باللينك. كلمة السر أول، والحالة محفوظة في KV.
    if (msg.chat.type === 'private' && /^\/del\s*$/.test(text)) {
      if (!(await isAdmin(env, settings, from.id))) {
        await tg(env, 'sendMessage', { chat_id: chatId, text: 'الأمر ده للأدمن بس.' });
        return;
      }
      if (!(await adminPassExists(env))) {
        await delStateSet(env, from.id);
        await tg(env, 'sendMessage', { chat_id: chatId, text: '🗑 ابعت رابط الكتاب اللي عايز تحذفه (أو رقمه).' });
        return;
      }
      if (!(await authzOk(env, from.id))) {
        await passAskSet(env, from.id, 'del');
        await tg(env, 'sendMessage', { chat_id: chatId, text: '🔒 ابعت كلمة السر.' });
        return;
      }
      await delStateSet(env, from.id);
      await tg(env, 'sendMessage', { chat_id: chatId, text: '🗑 ابعت رابط الكتاب اللي عايز تحذفه (أو رقمه).' });
      return;
    }
    // كلمة السر جاية؟
    if (msg.chat.type === 'private' && text && !text.startsWith('/') && (await passAskGet(env, from.id))) {
      const lock = await passLockLeft(env, from.id);
      if (lock) {
        await tg(env, 'sendMessage', { chat_id: chatId, text: '⛔ محاولات كتير غلط. جرّب بعد ' + Math.ceil(lock / 60) + ' دقيقة.' });
        return;
      }
      const okPass = await adminPassCheck(env, text);
      try { await tg(env, 'deleteMessage', { chat_id: chatId, message_id: msg.message_id }); } catch (e) {}
      if (!okPass) {
        const f = await passFailBump(env, from.id);
        await tg(env, 'sendMessage', { chat_id: chatId, text: f.locked ? '⛔ كلمة السر غلط ٣ مرات. الأمر مقفول ربع ساعة.' : '❌ كلمة السر غلط. فاضل ' + (3 - f.n) + ' محاولة.' });
        return;
      }
      await passFailClear(env, from.id);
      await authzSet(env, from.id);
      await passAskClear(env, from.id);
      await delStateSet(env, from.id);
      await tg(env, 'sendMessage', { chat_id: chatId, text: '✅ تمام. ابعت رابط الكتاب اللي عايز تحذفه (أو رقمه).' });
      return;
    }
    // حالة انتظار عنوان جديد للكتاب: أي نص هو العنوان — قبل أي معالج لينك أو /del.
    if (msg.chat.type === 'private' && text && !text.startsWith('/')) {
      try {
        const stW = await partsStateGet(env, from.id);
        if (stW && stW.stage === 'title_wait') {
          // اللينك مش عنوان: محمد بعت لينك مكان العنوان فاتسجل عنوان كتاب.
          if (/https?:|t\.me\/|start=/.test(text)) {
            await tg(env, 'sendMessage', { chat_id: chatId, text: 'ده لينك مش عنوان. ابعت العنوان نصًا (مثال: الذريعة إلى بيان مقاصد كتاب الشريعة — المجلد ١).' });
            return;
          }
          const nt = prettyTitle(text);
          if (nt.length >= 2) {
            const idsW = Array.isArray(stW.ids) ? stW.ids : [];
            // العنوان الجديد بيتطبق على كل الأجزاء، وكل جزء بياخد رقمه في آخره.
            const cntW = Math.max(1, Number(stW.count || idsW.length || 1));
            for (let k = 0; k < idsW.length; k++) {
              const ttl = cntW > 1 ? (nt + ' — الجزء ' + (k + 1)) : nt;
              try { await renameBookTitle(env, Number(idsW[k]), ttl); } catch (e) {}
            }
            await partsStateSet(env, from.id, Object.assign({}, stW, { base: nt, stage: 'title' }));
            await tg(env, 'sendMessage', { chat_id: chatId, text: '✅ العنوان بقى: «' + nt + '»' });
            await partsAfterTitle(env, chatId, from.id, Object.assign({}, stW, { base: nt }), idsW[0] || 0);
            return;
          }
        }
      } catch (e) {}
    }
    if (msg.chat.type === 'private' && text && !text.startsWith('/') && (await delStateGet(env, from.id))) {
      await delStateClear(env, from.id);
      await handleDelTarget(env, settings, chatId, from, text);
      return;
    }

    // Groups: the bot stays silent unless the message starts with "بحث";
    // the rest of the message is the query. Private chat is unchanged.
    if (msg.chat.type === 'group' || msg.chat.type === 'supergroup') {
      // Keyboards add invisible bidi marks around Arabic; tolerate them, the
      // "ابحث" variant and Arabic colon. Replies go into the same forum topic.
      const cleaned = text.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
      const gm = cleaned.match(/^(?:بحث|ابحث)\s*[:\-:]?\s*([\s\S]*)$/);
      if (!gm) return;
      msg.__threadId = msg.message_thread_id || undefined;
      text = gm[1].trim();
      if (!text) {
        await tg(env, 'sendMessage', { chat_id: chatId, message_thread_id: msg.__threadId, text: 'اكتب: بحث اسم الكتاب أو المؤلف 📚' });
        return;
      }
      defer(ctx2, notifyOwnerMsg(env, msg, `بحث في الجروب «${msg.chat.title || ''}»`));
    }

    // بوابة الاشتراك الإجباري اتشالت (قرار المالك 28 ديسمبر): مفيش أي تحقق
    // من قنوات قبل الاستخدام أو قبل إرسال ملف، لا هنا ولا في الكولباكات.

    // /help و /channel كانوا في منيو البوت من غير أي معالج — أي مستخدم يضغطهم
    // مكانش بيوصله أي رد.
    if (text === '/help' || text === '/مساعدة' || text.startsWith('/help@')) {
      await tg(env, 'sendMessage', {
        chat_id: chatId,
        text: '📚 المكتبة الإسلامية الشاملة\n\n'
          + '• اكتب اسم الكتاب أو المؤلف في الشات وأنا أدور لك.\n'
          + '• أو افتح التطبيق من الزرار تحت وشوف «أحدث الإضافات» والأقسام.\n'
          + '• كل كتاب ليه صفحة فيها الغلاف والتفاصيل وزرار التحميل.\n'
          + '• الكتب الصوتية ليها قسم لوحدها.\n\n'
          + 'لو نتيجة مش لاقية حاجة، جرّب كلمتين من العنوان بس.',
      });
      return;
    }
    if (text === '/channel' || text === '/قناة' || text.startsWith('/channel@')) {
      // القناة الرسمية للكتب (أمر محمد): t.me/cr_wrr
      const cu = 'https://t.me/cr_wrr';
      await tg(env, 'sendMessage', {
        chat_id: chatId,
        text: '📡 قناة الكتب الرسمية: ' + cu + '\n📚 والمكتبة كاملة جوه البوت.',
        reply_markup: { inline_keyboard: [[{ text: '📡 افتح قناة الكتب', url: cu }]] },
      });
      return;
    }
    if (text.startsWith('/start')) {
      const param = text.split(' ')[1] || '';
      // Admin claim: /start admin_<code>
      // Admin claim: /start admin_<code>. Refuse when no code is configured:
      // otherwise the literal word "undefined" would grant admin to anyone.
      let setupUsed = false;
      try { const u = await env.DB.prepare("SELECT value FROM settings WHERE key = 'admin_setup_used'").first(); setupUsed = !!(u && u.value); } catch (e) {}
      if (env.ADMIN_SETUP_CODE && !setupUsed && secretEq(param, 'admin_' + env.ADMIN_SETUP_CODE)) {
        // كود الإعداد بيتحرق بعد أول استخدام: لو اتسرب مرة مايفتحش الباب تاني.
        try { await setSetting(env, 'admin_setup_used', '1'); } catch (e) {}
        await env.DB.prepare('UPDATE users SET is_admin = 1 WHERE user_id = ?').bind(from.id).run();
        const ids = (settings.admin_ids || '').split(',').map(x => x.trim()).filter(Boolean);
        if (!ids.includes(String(from.id))) {
          ids.push(String(from.id));
          await setSetting(env, 'admin_ids', ids.join(','));
        }
        await tg(env, 'sendMessage', {
          chat_id: chatId,
          text: '👑 تم تفعيل صلاحية المشرف لحسابك. افتح لوحة التحكم من زر الإعدادات في التطبيق.',
        });
        return;
      }
      // Share link for one audio file: /start adl_<audioFileId>. Separate from
      // dl_ because the same number exists in files (books) and audio_files,
      // so a shared audiobook used to deliver a different PDF book.
      if (param.startsWith('adl_')) {
        // adl_<bookId>:<fileId> — معرّف فريد: أرقام الملفات بتتكرر بين الكتب،
        // فالمشاركة لازم تحمل الكتاب كمان. adl_<fileId> القديم لسه شغال.
        const spec = param.slice(4);
        const pair = spec.match(/^(\d+)[:_](\d+)$/);   // تليجرام بيسمح بـ _ بس في start param، و: للروابط القديمة
        if (pair) {
          const bId = parseInt(pair[1], 10), fId = parseInt(pair[2], 10);
          const rowP = await audioFileInBook(env, bId, fId);
          if (rowP) {
            await tg(env, 'sendMessage', { chat_id: chatId, text: '🎧 جاري إرسال الملف الصوتي:' });
            return deliverAudio(env, settings, chatId, rowP);
          }
          await tg(env, 'sendMessage', { chat_id: chatId, text: '⚠️ الجزء مش موجود في الكتاب ده. افتح الكتاب من التطبيق واختار الجزء تاني.' });
          return;
        }
        const afid = parseInt(spec, 10);
        if (Number.isFinite(afid) && afid > 0) {
          let arow = await kvAudioFile(env, afid);
          if (!arow && !(await kvAudioIndex(env))) {
            try { arow = await env.DB.prepare('SELECT * FROM audio_files WHERE id = ?').bind(afid).first(); } catch (e) { arow = null; }
          }
          if (arow) {
            await tg(env, 'sendMessage', { chat_id: chatId, text: '🎧 جاري إرسال الملف الصوتي:' });
            const sent = await deliverAudio(env, settings, chatId, arow);
            // الميني آب يتفتح من زرار جوه المحادثة (مش لينك) والشات شغال وراه
            await tg(env, 'sendMessage', { chat_id: chatId, text: '📚 تفتح المكتبة من هنا:',
              reply_markup: { inline_keyboard: [[{ text: '🔍 افتح المكتبة', web_app: { url: miniUrl(env) } }]] } });
            return sent;
          }
          await tg(env, 'sendMessage', { chat_id: chatId, text: '⚠️ الملف الصوتي مش موجود دلوقتي.' });
          return;
        }
      }
      // Share link for an audiobook: /start a_<bookId> — deliver the book's files.
      if (param.startsWith('a_')) {
        const aid = parseInt(param.slice(2), 10);
        if (Number.isFinite(aid) && aid > 0) {
          let book = extraBook(aid) || (await kvAudioBook(env, aid));
          let afiles = book ? (book.files || []) : [];
          if (!book) {
            try {
              const ob = await env.DB.prepare('SELECT * FROM audio_books WHERE id = ?').bind(aid).first();
              if (ob) {
                book = ob;
                const ofs = await env.DB.prepare('SELECT * FROM audio_files WHERE book_id = ? ORDER BY ord, id').bind(aid).all();
                afiles = ofs.results || [];
              }
            } catch (e) { snapNote(); }
          }
          if (book && afiles.length) {
            await tg(env, 'sendMessage', {
              chat_id: chatId,
              text: '🎧 ' + String(book.title || 'كتاب صوتي').slice(0, 120) + '\n\n' + afiles.length + ' ملف — جاري الإرسال:',
            });
            for (const f of afiles.slice(0, 12)) {
              try { await deliverAudio(env, settings, chatId, f); } catch (e) {}
            }
            return;
          }
          await tg(env, 'sendMessage', { chat_id: chatId, text: '⚠️ الكتاب الصوتي مش موجود دلوقتي.' });
          return;
        }
      }
      // Deep link delivery: /start dl_<id> or /start book_<id> (share links)
      if (param.startsWith('dl_') || param.startsWith('book_')) {
        const id = parseInt(param.replace(/^(dl_|book_)/, ''), 10);
        if (Number.isFinite(id) && id > 0) {
          let file = null;
          if (id >= NEW_BASE) {
            // Books added to the bundle after the snapshot was built (a share
            // link for one of them used to answer "not in the library").
            const fresh = recentById(id);
            if (fresh) {
              file = Object.assign({}, fresh, {
                message_id: fresh.msg,
                delivery: fresh.stored ? 'copy' : undefined,
                link: fresh.stored ? '' : 'https://t.me/' + fresh.channel + '/' + fresh.msg,
              });
            }
          } else {
            file = await getFileById(env, id);
          }
          if (file) {
            defer(ctx2, tg(env, 'setChatMenuButton', {
              chat_id: chatId,
              menu_button: { type: 'web_app', text: 'بحث في المكتبة', web_app: { url: miniUrl(env) } },
            }));
            await tg(env, 'sendMessage', {
              chat_id: chatId,
              text: param.startsWith('book_') ? '📚 الكتاب المطلوب من رابط المشاركة:' : '📥 جاري إرسال الكتاب:',
              // الشات يفضل شغال ورا الميني آب: الزرار بيفتح المكتبة فوق المحادثة
              reply_markup: { inline_keyboard: [[{ text: '🔍 افتح المكتبة', web_app: { url: miniUrl(env) } }]] },
            });
            return deliverFile(env, settings, chatId, file);
          }
          await tg(env, 'sendMessage', { chat_id: chatId, text: '⚠️ الكتاب مش موجود في المكتبة دلوقتي (يمكن اتحذف أو الرابط قديم).' });
        }
      }
      // Telegram refuses to keep a default web_app menu button on a fresh bot
      // (getChatMenuButton falls back to "commands"), so give every chat its
      // own blue "بحث في المكتبة" button the first time it opens the bot.
      defer(ctx2, tg(env, 'setChatMenuButton', {
        chat_id: chatId,
        menu_button: { type: 'web_app', text: 'بحث في المكتبة', web_app: { url: miniUrl(env) } },
      }));
      // /start العادي بيغطي الترحيب، فمش محتاجين ترحيب الميني آب كمان.
      try { await env.DB.prepare('UPDATE users SET mini_welcomed = 1 WHERE user_id = ?').bind(from.id).run(); } catch (e) {}
      return sendWelcome(env, settings, chatId);
    }

    // ---- broadcast (admin): /broadcast <text> or caption on media ----
    const bsrc = text || (msg.caption || '');
    if (bsrc.startsWith('/broadcast') && msg.chat.type === 'private') {
      if (!(await isAdmin(env, settings, from.id))) {
        await tg(env, 'sendMessage', { chat_id: chatId, text: 'الأمر ده للأدمن بس.' });
        return;
      }
      const body = bsrc.replace(/^\/broadcast\s*/, '').trim();
      const media = msg.photo ? { kind: 'photo', file_id: msg.photo[msg.photo.length - 1].file_id }
        : msg.document ? { kind: 'document', file_id: msg.document.file_id }
        : msg.audio ? { kind: 'audio', file_id: msg.audio.file_id }
        : msg.video ? { kind: 'video', file_id: msg.video.file_id } : null;
      if (!body && !media) {
        await tg(env, 'sendMessage', { chat_id: chatId, text: 'اكتب: /broadcast متن الرسالة\nأو أرسل صورة/ملفًا بكابشن يبدأ بـ /broadcast' });
        return;
      }
      const kind = media ? media.kind : 'text';
      const fid = media ? media.file_id : '';
      const r = await env.DB.prepare(
        "INSERT INTO broadcasts(admin_id, kind, text, file_id, status) VALUES(?,?,?,?, 'draft')"
      ).bind(from.id, kind, body, fid).run();
      const bid = r.meta.last_row_id;
      const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM users WHERE blocked = 0').first();
      // preview: show the content itself
      if (kind === 'text') {
        await tg(env, 'sendMessage', { chat_id: chatId, text: '👀 معاينة:\n\n' + body });
      } else {
        const m = { photo: 'sendPhoto', document: 'sendDocument', audio: 'sendAudio', video: 'sendVideo' }[kind];
        await tg(env, m, { chat_id: chatId, [kind]: fid, caption: '👀 معاينة:\n\n' + body });
      }
      await tg(env, 'sendMessage', {
        chat_id: chatId,
        text: `📣 سيتم إرسال هذه الرسالة إلى ${cnt.c} مستخدم.\nالتأكيد؟`,
        reply_markup: { inline_keyboard: [[
          { text: '✅ تأكيد الإرسال', callback_data: 'bc_go:' + bid },
          { text: '❌ إلغاء', callback_data: 'bc_no:' + bid },
        ]] },
      });
      return;
    }

    // حذف كتاب من الكتالوج برقمه: يعرض الاسم والقناة ويطلب تأكيد قبل الحذف
    const delM = text.match(/^\/(?:del|delete|حذف)\s+(\d{1,9})(\s+(?:yes|confirm|تأكيد|تاكيد))?$/);
    if (delM) {
      if (!(await isAdmin(env, settings, from.id))) {
        await tg(env, 'sendMessage', { chat_id: chatId, text: 'الأمر ده للأدمن بس.' });
        return;
      }
      const did = Number(delM[1]);
      let row = null;
      try { row = await getFileById(env, did); } catch (e) { row = null; }
      if (!row) {
        await tg(env, 'sendMessage', { chat_id: chatId, text: 'مفيش كتاب بالرقم ده في الكتالوج.' });
        return;
      }
      if (delM[2]) {
        // حذف مؤكد بأمر نصي (للتجربة أو لو الأزرار مش متاحة)
        let okD = false;
        try {
          await ensureDeletedTable(env);
          await env.DB.prepare('INSERT OR REPLACE INTO deleted_books(id, title, channel, by_user, at) VALUES(?,?,?,?,?)')
            .bind(did, String(row.title || ''), String(row.channel || ''), from.id, Math.floor(Date.now() / 1000)).run();
          await env.DB.prepare('DELETE FROM files WHERE id = ?').bind(did).run();
          okD = true;
        } catch (e) { okD = false; }
        delIdsCache = { at: 0, set: new Set() };
        await tg(env, 'sendMessage', {
          chat_id: chatId,
          text: okD
            ? '🗑 اتحذف من الكتالوج: ' + String(row.title || did).slice(0, 100) + '\n(رسالته في القناة زي ما هي، والسجل محفوظ)'
            : '⚠️ مقدرتش أمسحه دلوقتي.',
        });
        return;
      }
      await tg(env, 'sendMessage', {
        chat_id: chatId,
        text: '⚠️ هتحذف من الكتالوج:\n📕 ' + String(row.title || '').slice(0, 120)
          + '\n📡 القناة: ' + (String(row.channel || '') || '—')
          + '\n🆔 ' + did
          + '\n\nالملف نفسه هيفضل في قناته على تليجرام. متأكد؟',
        reply_markup: { inline_keyboard: [[
          { text: '🗑 أيوه امسحه', callback_data: 'delc_' + did },
          { text: 'إلغاء', callback_data: 'delx_' + did },
        ]] },
      });
      return;
    }
    if (text === '/admin') {
      if (await isAdmin(env, settings, from.id)) {
        await tg(env, 'sendMessage', {
          chat_id: chatId,
          text: '🛠 لوحة التحكم:',
          reply_markup: { inline_keyboard: [
            [{ text: '🛠 فتح لوحة التحكم', web_app: { url: miniUrl(env, 'admin=1') }, style: 'primary', icon_custom_emoji_id: ICON.info }],
            ...(isOwner(env, from.id) ? [[
              { text: '🎧 إضافة كتاب صوتي', callback_data: 'add_audio' },
              { text: '📚 إضافة كتب PDF', callback_data: 'add_pdf' },
            ]] : []),
          ] },
        });
      } else {
        await tg(env, 'sendMessage', { chat_id: chatId, text: 'الأمر ده للأدمن بس.' });
      }
      return;
    }

    // الأدمن بيبعت عنوان جديد للكتاب اللي لسه مضاف؟
    if (msg.chat.type === 'private' && text && !text.startsWith('/')) {
      try {
        const stT = await partsStateGet(env, from.id);
        if (stT && stT.stage === 'title_wait') {
          const nt = text.replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
          const ids0 = Array.isArray(stT.ids) ? stT.ids : [];
          for (const id0 of ids0) { try { await renameBookTitle(env, Number(id0), nt); } catch (e) {} }
          await partsStateSet(env, from.id, Object.assign({}, stT, { base: nt, stage: 'title' }));
          await tg(env, 'sendMessage', { chat_id: chatId, text: '✅ العنوان بقى: «' + nt + '»' });
          await partsAfterTitle(env, chatId, from.id, Object.assign({}, stT, { base: nt }), ids0[0] || 0);
          return;
        }
      } catch (e) {}
    }

    // لينك كتاب (من زرار المشاركة أو من أي حد): نعرض الكتاب وزرار التحميل بدل
    // ما نقول «مش عارف أقرا اللينك ده».
    if (msg.chat.type === 'private' && text && /t\.me\/|start=(?:book_|dl_|adl_|a_)/i.test(text) && !/^\/del\b/.test(text)) {
      // لينك صوتي: adl_<book>_<file> أو a_<book>
      const adlM = /start=adl_(\d+)[_:](\d+)/.exec(text);
      if (adlM) {
        const bId = Number(adlM[1]) || 0, fId = Number(adlM[2]) || 0;
        const rowP = await audioFileInBook(env, bId, fId).catch(() => null);
        if (rowP) {
          await tg(env, 'sendMessage', { chat_id: chatId, text: '🎧 جاري إرسال الملف الصوتي:' });
          return deliverAudio(env, settings, chatId, rowP);
        }
        await tg(env, 'sendMessage', { chat_id: chatId, text: '⚠️ الجزء مش موجود في الكتاب ده. افتح الكتاب من التطبيق واختار الجزء تاني.' });
        return;
      }
      const ref = parseBookRef(text);
      if (ref && ref.id) {
        try { if (await delKvHas(env, ref.id)) { await tg(env, 'sendMessage', { chat_id: chatId, text: 'مفيش كتاب باللينك ده.' }); return; } } catch (e) {}
        let row = null;
        try { row = await getFileById(env, ref.id); } catch (e) { row = null; }
        if (!row) row = await snapFileById(env, ref.id);
        if (row) {
          const pub = publicFile(row);
          const dl = 'https://t.me/' + (env.BOT_USERNAME || 'ISLAMIC_BOOKS_LIBRbot') + '?start=dl_' + ref.id;
          await tg(env, 'sendMessage', {
            chat_id: chatId,
            text: '📕 ' + String(pub.title || '').slice(0, 120)
              + (pub.author ? '\n✍️ ' + pub.author : '')
              + '\n📎 ' + String(pub.ext || '').toUpperCase() + ' · ' + String(pub.size || ''),
            reply_markup: { inline_keyboard: [[{ text: '⬇️ تحميل الكتاب', url: dl }]] },
          });
          return;
        }
      }
      await tg(env, 'sendMessage', { chat_id: chatId, text: 'مفيش كتاب باللينك ده.' });
      return;
    }

    if (text && !text.startsWith('/')) {
      // Plain search in chat
      if (text.length > 200) text = text.slice(0, 200);
      const wait = AUDIO_WAIT.get(chatId);
      if (wait && Date.now() - wait.at < 300000) {
        AUDIO_WAIT.delete(chatId);
        const rq = await audioSearchBooks(env, text, 0, 8).catch(() => ({ books: [], hasMore: false, total: 0 }));
        if (!rq.books.length) {
          await tg(env, 'sendMessage', { chat_id: chatId, text: `🎧 مفيش كتاب صوتي بالاسم «${text}».\nجرّب كلمة تانية أو اسم القارئ.` });
          return;
        }
        const acl = cardListAudio(rq.books);
        const akb = acl.rows;
        if (rq.hasMore) akb.push([{ text: '⬇️ عرض المزيد', callback_data: 'abs:8', style: 'primary', icon_custom_emoji_id: ICON.dl }]);
        akb.push([msg.chat.type === 'private'
          ? { text: '🔍 تصفية النتائج في صفحة البحث', web_app: { url: miniUrl(env) }, style: 'success', icon_custom_emoji_id: ICON.search }
          : { text: '🔍 تصفية النتائج في صفحة البحث', web_app: { url: miniUrl(env) }, style: 'success', icon_custom_emoji_id: ICON.search }]);
        AUDIO_LAST.set(chatId, { q: text, at: Date.now() });
        await tg(env, 'sendMessage', {
          chat_id: chatId,
          message_thread_id: msg.__threadId,
          text: acl.listText || '📚',
          reply_markup: { inline_keyboard: akb },
        });
        return;
      }
      text = stripLeadingBookWord(text);
      if (isBlockedQuery(settings, text)) {
        await tg(env, 'sendMessage', { chat_id: chatId, message_thread_id: msg.__threadId, text: BLOCKED_REPLY });
        return;
      }
      const perPage = parseInt(settings.per_page, 10) || 10;
      rememberQuery(chatId, text);
      const audioAsked = /(صوتي|صوت|مسموع|تلاوه|تلاوة|استماع|استمع|mp3|audio)/i.test(text);
      let searchQ = text;
      let found = await searchFiles(env, searchQ, 'all', 0, perPage, audioAsked).catch(() => ({ items: [], hasMore: false }));
      // searchFiles already cleans and orders the page; a second polishLocal here
      // pulled the owner's channel back to the top and made the bot disagree
      // with the mini app for the same query.
      let local = (found.items || []).slice();
      // Nothing found: a short query is usually a typo'd title, so it keeps the
      // "هل تقصد" path. A phrase (4+ words) gets the smart retry with the words
      // that carry meaning, which is what he asked for.
      let smartQ = null;
      if (!local.length && !audioAsked && text.trim().split(/\s+/).length >= 4) {
        const hit = await smartSearch(env, text, perPage, audioAsked).catch(() => null);
        if (hit) { searchQ = hit.q; smartQ = hit.q; found = hit; local = polishLocal(hit.items, env.MAIN_CHANNEL); }
      }
      const { hasMore } = found;
      rememberQuery(chatId, searchQ);
      defer(ctx2, logSearch(env, from.id, searchQ, local.length, true));
      // External sites come LAST: only fetched when this page is also the final
      // page (no عرض المزيد), or when there are no local results at all.
      const needExt = !audioAsked && (!local.length || !hasMore);
      const [ajAll, iaAll, kbAll] = needExt ? await Promise.all([
        ajSearch(env, searchQ, 3).catch(() => []),
        wqSearch(env, searchQ, 3).catch(() => []),
        kbSearch(env, searchQ, 3).catch(() => []),
      ]) : [[], [], []];
      const extCap = local.length ? 2 : 3;
      const okT = x => x && !garbledTitle(x.title);
      const aj = (ajAll || []).filter(okT).slice(0, extCap);
      const ext = (iaAll || []).filter(okT).slice(0, extCap);
      const kbk = (kbAll || []).filter(okT).slice(0, extCap);
      if (!local.length) {
        const sug = await suggestTitles(env, text, 3).catch(() => []);
        const kb = (sug || []).filter(g => g && g.title && g.id).map(g => [{ text: `🔎 ${String(g.title).slice(0, 45)}`, callback_data: 'sq:' + g.id, style: 'primary', icon_custom_emoji_id: ICON.search }]);
        for (const row of extRows(aj, ext, kbk)) kb.push(row);
        // generic site buttons (الشاملة/الوقفية/إسلام هاوس/الدرر السنية) removed at the owner's request; restore: for (const row of extLibRows(text)) kb.push(row);
        await tg(env, 'sendMessage', {
          chat_id: chatId,
          message_thread_id: msg.__threadId,
          text: `🔍 لم أجد نتائج مطابقة لـ«${text}».`
            + (sug.length ? '\n\nهل تقصد:' : '')
            + extText(aj, ext, kbk)
            + (!sug.length && !aj.length && !ext.length && !kbk.length ? '\nجرّب اسمًا أقصر أو جزءًا من اسم الكتاب أو المؤلف.' : ''),
          reply_markup: kb.length ? { inline_keyboard: kb } : undefined,
        });
        return;
      }
      const __cl = cardList(local, f => String(f.title));
      const keyboard = __cl.rows;
      if (hasMore) keyboard.push([{ text: '⬇️ عرض المزيد', callback_data: moreData(found.next == null ? local.length : found.next, searchQ), style: 'primary', icon_custom_emoji_id: ICON.dl }]);
      else for (const row of extRows(aj, ext, kbk)) keyboard.push(row);
      // Telegram rejects web_app buttons in groups (BUTTON_TYPE_INVALID):
      // there the button deep-links to the bot's Mini App over plain t.me.
      keyboard.push([msg.chat.type === 'private'
        ? { text: '🔍 تصفية النتائج في صفحة البحث', web_app: { url: miniUrl(env) }, style: 'success', icon_custom_emoji_id: ICON.search }
        : { text: '🔍 تصفية النتائج في صفحة البحث', web_app: { url: miniUrl(env) }, style: 'success', icon_custom_emoji_id: ICON.search }]);
      const sr = await tg(env, 'sendMessage', {
        chat_id: chatId,
        message_thread_id: msg.__threadId,
        // Cards only: no header line, no per-source headers. Telegram needs
        // non-empty text, so it is a single neutral emoji. The buttons are one
        // ordered list: his channel, other channels, aljam3, ketabonline.
        // Cards only. The one exception: when the bot quietly searched a part
        // of the phrase instead, it says which words it used.
        text: __cl.listText ? (smartQ ? '🔍 ' + smartQ + '\n\n' : '') + __cl.listText : (smartQ ? '🔍 ' + smartQ : '📚'),
        reply_markup: { inline_keyboard: keyboard },
      });
      if (msg.chat.type !== 'private' && sr && !sr.ok) {
        console.error('group sendMessage failed:', sr.description || sr);
      }
      return;
    }
  }

  if (update.callback_query) {
    const cb = update.callback_query;
    const data = cb.data || '';
    const chatId = cb.message ? cb.message.chat.id : cb.from.id;
    const settings2 = await getSettings(env);
    if (/^del[ckx]?_?\d+$/.test(data)) {
      const did = Number(String(data).replace(/^del[ckx]_/, '')) || 0;
      if (!isOwner(env, cb.from.id) && !(await isAdmin(env, settings2, cb.from.id))) {
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'للمشرف فقط', show_alert: true });
        return;
      }
      if (String(data).startsWith('delx_')) {
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'اتلغى' });
        await tg(env, 'sendMessage', { chat_id: chatId, text: '✅ ممسحتش حاجة.' });
        return;
      }
      let row = null;
      try { row = await getFileById(env, did); } catch (e) { row = null; }
      let okDel = false;
      try {
        await ensureDeletedTable(env);
        await env.DB.prepare('INSERT OR REPLACE INTO deleted_books(id, title, channel, by_user, at) VALUES(?,?,?,?,?)')
          .bind(did, String((row && row.title) || ''), String((row && row.channel) || ''), cb.from.id, Math.floor(Date.now() / 1000)).run();
        await env.DB.prepare('DELETE FROM files WHERE id = ?').bind(did).run();
        okDel = true;
      } catch (e) { okDel = false; }
      delIdsCache = { at: 0, set: new Set() };
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: okDel ? 'اتحذف' : 'فشل' });
      await tg(env, 'sendMessage', {
        chat_id: chatId,
        text: okDel
          ? '🗑 اتحذف من الكتالوج: ' + String((row && row.title) || did).slice(0, 100) + '\n(رسالته في القناة زي ما هي، والسجل محفوظ)'
          : '⚠️ مقدرتش أمسحه دلوقتي.',
      });
      return;
    }
    // غلاف الكتاب الصوتي: نفس السؤال لكن يتحفظ على audio_books
    if (/^cvxa?_\d+$/.test(data)) {
      const wantA = data.slice(0, 4) === 'cva_';
      const bid = Number(data.split('_')[1]) || 0;
      if (!isOwner(env, cb.from.id) && !(await isAdmin(env, settings2, cb.from.id))) {
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'للمشرف فقط', show_alert: true });
        return;
      }
      if (wantA) {
        await setSetting(env, 'cvpa_' + cb.from.id, JSON.stringify({ id: bid, at: Date.now() }));
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'ابعت صورة الغلاف' });
        await tg(env, 'sendMessage', { chat_id: chatId, text: '🖼 ابعت صورة الغلاف دلوقتي (كصورة، مش كملف) وأنا أحطها للكتاب الصوتي.' });
      } else {
        await setSetting(env, 'cvpa_' + cb.from.id, '');
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'تمام' });
        await tg(env, 'sendMessage', { chat_id: chatId, text: '✅ اتسجل الكتاب الصوتي بدون غلاف.' });
      }
      return;
    }
    // ---------- مسار الأجزاء ----------
    // عدد الأجزاء → تأكيد العنوان → (استلام الأجزاء) → غلاف واحد
    if (/^pc\d+_\d+$/.test(data)) {
      const m1 = /^pc(\d+)_(\d+)$/.exec(data);
      const bid = Number(m1[1]) || 0, cnt = Math.max(1, Number(m1[2]) || 1);
      const stA = await partsStateGet(env, cb.from.id);
      const baseA = (stA && stA.base) || '';
      await partsStateSet(env, cb.from.id, { stage: 'title', ids: (stA && stA.ids) || [bid], base: baseA, ext: (stA && stA.ext) || 'pdf', count: cnt, n: 1 });
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'تمام' });
      await tg(env, 'sendMessage', {
        chat_id: chatId,
        text: '✍️ العنوان يفضل زي ما هو:\n«' + baseA + '»',
        reply_markup: { inline_keyboard: [[
          { text: '✅ العنوان ده تمام', callback_data: 'ptok_' + bid },
          { text: '✏️ عنوان جديد', callback_data: 'ptedit_' + bid },
        ]] },
      });
      return;
    }
    if (/^ptedit_\d+$/.test(data)) {
      const bid = Number(data.split('_')[1]) || 0;
      const stB = await partsStateGet(env, cb.from.id);
      await partsStateSet(env, cb.from.id, Object.assign({}, stB || {}, { stage: 'title_wait' }));
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'ابعت العنوان' });
      await tg(env, 'sendMessage', { chat_id: chatId, text: '✍️ ابعت العنوان اللي تحبه.' });
      return;
    }
    if (/^ptok_\d+$/.test(data)) {
      const bid = Number(data.split('_')[1]) || 0;
      const stC = await partsStateGet(env, cb.from.id);
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'تمام' });
      await partsAfterTitle(env, chatId, cb.from.id, stC, bid);
      return;
    }
    if (/^cv(?:send|thumb|none)_\d+$/.test(data)) {
      const bid = Number(data.split('_')[1]) || 0;
      const stD = await partsStateGet(env, cb.from.id);
      const ids = (stD && Array.isArray(stD.ids) && stD.ids.length) ? stD.ids : [bid];
      const kind = data.split('_')[0];
      if (kind === 'cvsend') {
        await partsStateSet(env, cb.from.id, Object.assign({}, stD || {}, { stage: 'cover' }));
        await coverPendingSet(env, cb.from.id, ids[0]);
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'ابعت الصورة' });
        await tg(env, 'sendMessage', { chat_id: chatId, text: '🖼 ابعت صورة الغلاف دلوقتي (كصورة، مش كملف).' });
        return;
      }
      if (kind === 'cvthumb') {
        // أول صفحة من الملف: تليجرام نفسه بيولّد مصغّرة لأول صفحة، وهي اللي
        // بتتحفظ وقت الإضافة. لو مش موجودة نقولها بصراحة ونطلب صورة.
        let has = false;
        try { has = Boolean(await coverTgGet(env, Number(ids[0]))); } catch (e) { has = false; }
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: has ? 'الغلاف جاهز' : 'مفيش معاينة' });
        await tg(env, 'sendMessage', { chat_id: chatId, text: has ? '✅ الغلاف متاخد من أول صفحة الملف.' : '⚠️ الملف مفيهوش معاينة أول صفحة. ابعت صورة الغلاف.' });
        if (!has) await coverPendingSet(env, cb.from.id, ids[0]);
        return;
      }
      await partsStateClear(env, cb.from.id);
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'تمام' });
      await tg(env, 'sendMessage', { chat_id: chatId, text: '✅ اتسجل بدون غلاف، وهيفضل ظاهر بغلاف مؤقت.' });
      return;
    }
    if (/^p1_\d+$/.test(data) || /^pn_\d+$/.test(data)) {
      const bid = Number(data.split('_')[1]) || 0;
      const st0 = await partsStateGet(env, cb.from.id);
      const base0 = (st0 && st0.base) || '';
      if (data.slice(0, 3) === 'p1_') {
        await partsStateSet(env, cb.from.id, { stage: 'cover', ids: [bid], base: base0 });
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'تمام' });
        await coverPendingSet(env, cb.from.id, bid);
        await tg(env, 'sendMessage', { chat_id: chatId, text: '🖼 ابعت صورة الغلاف دلوقتي (كصورة، مش كملف) وأنا أحطها للكتاب.' });
      } else {
        await partsStateSet(env, cb.from.id, { stage: 'count', ids: [bid], base: base0 });
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'كام جزء؟' });
        const rows = [];
        for (let n = 2; n <= 10; n += 3) {
          const row = [];
          for (let k = n; k < n + 3 && k <= 10; k++) row.push({ text: String(k), callback_data: 'pc' + bid + '_' + k });
          rows.push(row);
        }
        await tg(env, 'sendMessage', { chat_id: chatId, text: 'كام جزء في الكتاب؟', reply_markup: { inline_keyboard: rows } });
      }
      return;
    }
    if (/^pc\d+_\d+$/.test(data)) {
      const m2 = /^pc(\d+)_(\d+)$/.exec(data);
      const bid = Number(m2[1]) || 0, cnt = Number(m2[2]) || 0;
      const st1 = await partsStateGet(env, cb.from.id);
      await partsStateSet(env, cb.from.id, { stage: 'collect', ids: [bid], base: (st1 && st1.base) || '', ext: (st1 && st1.ext) || 'pdf', need: Math.max(0, cnt - 1), n: 1 });
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'ابعت الأجزاء' });
      await tg(env, 'sendMessage', { chat_id: chatId, text: '📥 ابعت ملفات باقي الأجزاء، ملف ورا ملف. هسمّي كل واحد «' + ((st1 && st1.base) || 'الكتاب') + ' — الجزء ن» وأحط غلاف واحد للكل.' });
      return;
    }
    // غلاف الكتاب الجديد: «بغلاف» يفعّل انتظار الصورة، «بدون غلاف» يقفلها
    if (/^cvx?_\d+$/.test(data)) {
      const wantCover = data.slice(0, 3) === 'cv_';
      const fid = Number(data.split('_')[1]) || 0;
      if (!isOwner(env, cb.from.id) && !(await isAdmin(env, settings2, cb.from.id))) {
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'للمشرف فقط', show_alert: true });
        return;
      }
      if (wantCover) {
        await setSetting(env, 'cvp_' + cb.from.id, JSON.stringify({ id: fid, at: Date.now() }));
        try { await coverPendingSet(env, cb.from.id, fid); } catch (e) {}
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'ابعت صورة الغلاف' });
        await tg(env, 'sendMessage', { chat_id: chatId, text: '🖼 ابعت صورة الغلاف دلوقتي (كصورة، مش كملف) وأنا أحطها للكتاب.' });
      } else {
        await setSetting(env, 'cvp_' + cb.from.id, '');
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'تمام' });
        await tg(env, 'sendMessage', { chat_id: chatId, text: '✅ اتسجل الكتاب بدون غلاف.' });
      }
      return;
    }
    if (data === 'add_audio' || data === 'add_pdf') {
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });
      if (!isOwner(env, cb.from.id)) {
        await tg(env, 'sendMessage', { chat_id: chatId, text: 'هذه المنطقة للمالك فقط.' });
        return;
      }
      await tg(env, 'sendMessage', {
        chat_id: chatId,
        text: data === 'add_audio'
          ? '🎧 إضافة كتاب صوتي:\n\nابعت أو حوّل الملف الصوتي هنا. هحفظه في قناة الصوتيات، وآخد الوصف من الكابشن بتاع المصدر زي ما هو، وأحط غلافه من الصورة المصاحبة أو صورة الملف نفسه.\n\nأحسن حاجة: حوّل البوست الأصلي كامل (الصوت + الكابشن) عشان الوصف والغلاف ييجوا معاه.'
          : '📚 إضافة كتب PDF:\n\nابعت الملف (PDF / EPUB / Word) هنا. هينزل في قناة الكتب ويتضاف للكتالوج بعنوانه ووصفه من اسم الملف والكابشن.',
      });
      return;
    }

    if (data === 'help') {
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });
      await tg(env, 'sendMessage', {
        chat_id: chatId,
        text: 'ℹ️ طريقة الاستخدام:\n\n1. أرسل اسم الكتاب أو المؤلف في المحادثة مباشرة.\n2. اختر النتيجة المناسبة ليصلك الملف فورًا.\n3. أو افتح صفحة البحث لتصفية النتائج حسب النوع (PDF، EPUB، Word، صوتي) والحجم.\n4. يمكنك أيضًا إعادة توجيه أي ملف إلى البوت ليُضاف إلى المكتبة.',
      });
      return;
    }
    if (data === 'latest') {
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });
      const { items } = await searchFiles(env, '', 'all', 0, parseInt(settings2.per_page, 10) || 10);
      if (!items.length) {
        await tg(env, 'sendMessage', { chat_id: chatId, text: 'لا توجد إضافات بعد. المكتبة قيد الفهرسة.' });
        return;
      }
      const __cl = cardList(items, f => String(f.title));
      const keyboard = __cl.rows;
      await tg(env, 'sendMessage', { chat_id: chatId, text: '📚 أحدث الإضافات:' + (__cl.listText ? '\n\n' + __cl.listText : ''), reply_markup: { inline_keyboard: keyboard } });
      return;
    }
    if (data === 'favs') {
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });
      let items = [];
      try {
        const rows = await env.DB.prepare(
          'SELECT f.* FROM favorites v JOIN files f ON f.id = v.file_id WHERE v.user_id = ? ORDER BY v.created_at DESC LIMIT 10'
        ).bind(cb.from.id).all();
        items = rows.results || [];
      } catch (e) { snapNote(); }
      if (!items.length) {
        await tg(env, 'sendMessage', { chat_id: chatId, text: 'مفضلتك فارغة. أضف كتبًا إليها من صفحة البحث بالضغط على ☆.' });
        return;
      }
      const __cl = cardList(items, f => (f.title || f.file_name));
      const keyboard = __cl.rows;
      await tg(env, 'sendMessage', { chat_id: chatId, text: '⭐ المفضلة:' + (__cl.listText ? '\n\n' + __cl.listText : ''), reply_markup: { inline_keyboard: keyboard } });
      return;
    }
    // ---------- audiobooks: search inside the section ----------
    if (data === 'abq') {
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });
      AUDIO_WAIT.set(chatId, { at: Date.now() });
      await tg(env, 'sendMessage', {
        chat_id: chatId,
        text: '🔍 اكتب اسم الكتاب الصوتي أو اسم القارئ، وأنا أدوّر لك في الصوتيات بس.',
      });
      return;
    }

    // ---------- audiobooks: paging a search result ----------
    if (data.startsWith('abs:')) {
      const aoff = Math.max(0, parseInt(data.slice(4), 10) || 0);
      const last = AUDIO_LAST.get(chatId);
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });
      if (!last || Date.now() - last.at > 900000) {
        await tg(env, 'sendMessage', { chat_id: chatId, text: '🔍 اكتب اسم الكتاب الصوتي أو القارئ من جديد.' });
        AUDIO_WAIT.set(chatId, { at: Date.now() });
        return;
      }
      const rq = await audioSearchBooks(env, last.q, aoff, 8).catch(() => ({ books: [], hasMore: false }));
      const acl = cardListAudio(rq.books);
      const akb = acl.rows;
      if (rq.hasMore) akb.push([{ text: '⬇️ عرض المزيد', callback_data: 'abs:' + (aoff + 8), style: 'primary', icon_custom_emoji_id: ICON.dl }]);
      await tg(env, 'sendMessage', { chat_id: chatId, text: acl.listText || '📚', reply_markup: akb.length ? { inline_keyboard: akb } : undefined });
      return;
    }

    // ---------- audiobooks: list -> book -> file ----------
    if (data === 'abooks' || data.startsWith('abp:')) {
      const off = data.startsWith('abp:') ? Math.max(0, parseInt(data.slice(4), 10) || 0) : 0;
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });
      let r = { books: [], hasMore: false };
      try { r = await audioSearchBooks(env, '', off, 8); } catch (e) { snapNote(); }
      if (!r.books.length) {
        await tg(env, 'sendMessage', { chat_id: chatId, text: off ? 'لا مزيد من الكتب.' : 'مش قادر أحمل قسم الصوتيات دلوقتي — حاول تاني بعد لحظة.' });
        return;
      }
      const rows = r.books.map(b => ([{
        text: `🎧 ${String(b.title || '').replace(/\s+/g, ' ').slice(0, 58)}` + (b.files > 1 ? ` (${b.files} ملف)` : ''),
        callback_data: 'abk:' + b.id,
        style: 'primary',
      }]));
      const nav = [];
      if (off > 0) nav.push({ text: '⬅️ السابق', callback_data: 'abp:' + Math.max(0, off - 8) });
      if (r.hasMore) nav.push({ text: 'التالي ➡️', callback_data: 'abp:' + (off + 8) });
      if (nav.length) rows.push(nav);
      rows.push([{ text: '🔍 بحث في الصوتيات', callback_data: 'abq' }]);
      const total = await audioCount(env);
      await tg(env, 'sendMessage', {
        chat_id: chatId,
        text: `🎧 الكتب الصوتية${total ? ` (${total} كتاب)` : ''}\n\nاختر كتابًا — تُرسل ملفاته كاملة عند الطلب:`,
        reply_markup: { inline_keyboard: rows },
      });
      return;
    }

    if (data.startsWith('abk:')) {
      const parts = data.split(':');
      const bid = parseInt(parts[1], 10);
      const off = Math.max(0, parseInt(parts[2] || '0', 10) || 0);
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });
      let r = null;
      try { r = await audioBookOne(env, bid); } catch (e) { snapNote(); }
      if (!r) {
        await tg(env, 'sendMessage', { chat_id: chatId, text: 'الكتاب مش موجود.' });
        return;
      }
      const b = r.book, files = r.files;
      const rawTitle = String(b.title || '');
      const head = `🎧 ${cleanBookTitle(rawTitle)}` + (b.author ? `\n🎙 ${b.author}` : '')
        + `\n\n📁 ${files.length} ملف · ⏱ ${fmtDur(b.total_dur)} · 💾 ${fmtSize(b.total_size)}`;
      if (off === 0) {
        // The cover: the bot's own copy when the covers have been pulled, else
        // the channel's cover post copied straight out of the source channel.
        let sent = false;
        if (b.cover_file_id) {
          const ph = await tg(env, 'sendPhoto', { chat_id: chatId, photo: b.cover_file_id, caption: head.slice(0, 1000) });
          sent = Boolean(ph && ph.ok);
        }
        if (!sent && b.cover_msg) {
          const cp = await tg(env, 'copyMessage', { chat_id: chatId, from_chat_id: '@' + (b.ch || AUDIO_CH), message_id: b.cover_msg });
          sent = Boolean(cp && cp.ok);
        }
        if (sent && b.header && b.header !== rawTitle) {
          await tg(env, 'sendMessage', { chat_id: chatId, text: String(b.header).slice(0, 3800) });
        }
      }
      if (off === 0 && !b.cover_file_id && !b.cover_msg) {
        await tg(env, 'sendMessage', { chat_id: chatId, text: head + '\n\nاختر الملف اللي تحمله:' });
      }
      const page = files.slice(off, off + 20);
      const rows = page.map(f => {
        const label = String(f.descr || f.title || f.file_name || 'ملف').replace(/\s+/g, ' ').trim();
        return [{ text: `${f.ord + 1}. ${label.slice(0, 52)} · ${fmtSize(f.size_bytes)}`, callback_data: 'abf:' + f.id }];
      });
      const nav = [];
      if (off > 0) nav.push({ text: '⬅️ السابق', callback_data: `abk:${bid}:${Math.max(0, off - 20)}` });
      if (files.length > off + 20) nav.push({ text: 'التالي ➡️', callback_data: `abk:${bid}:${off + 20}` });
      if (nav.length) rows.push(nav);
      if (rows.length) {
        await tg(env, 'sendMessage', {
          chat_id: chatId,
          text: files.length > 20 ? `ملفات الكتاب (${off + 1}–${Math.min(files.length, off + 20)} من ${files.length}):` : 'ملفات الكتاب:',
          reply_markup: { inline_keyboard: rows },
        });
      }
      return;
    }

    if (data.startsWith('abf:')) {
      const aid = parseInt(data.slice(4), 10);
      let f = null;
      try { f = await env.DB.prepare('SELECT * FROM audio_files WHERE id = ?').bind(aid).first(); } catch (e) { snapNote(); }
      if (!f) {
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'الملف مش موجود', show_alert: true });
        return;
      }
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: '📤 جارٍ إرسال الملف...' });
      return deliverAudio(env, settings2, chatId, f);
    }

    if (data.startsWith('bc_go:') || data.startsWith('bc_no:')) {
      const bid = parseInt(data.split(':')[1], 10);
      if (!(await isAdmin(env, settings2, cb.from.id))) {
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'للمشرف فقط', show_alert: true });
        return;
      }
      if (data.startsWith('bc_no:')) {
        await env.DB.prepare("UPDATE broadcasts SET status = 'canceled' WHERE id = ?").bind(bid).run();
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'أُلغي الإرسال' });
        return;
      }
      await env.DB.prepare("UPDATE broadcasts SET status = 'pending', cursor = 0 WHERE id = ? AND status = 'draft'").bind(bid).run();
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: '📣 بدأ الإرسال... ستصلك النتيجة هنا' });
      await runBroadcastChunk(env, bid);
      return;
    }
    if (data === 'recheck') {
      // مفيش بوابة اشتراك؛ الزرار بقى مجرد إعادة ترحيب
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: '✅ المكتبة مفتوحة للجميع' });
      await sendWelcome(env, settings2, chatId);
      return;
    }
    if (data.startsWith('more:')) {
      const parts = data.split(':');
      const off = parseInt(parts[1], 10) || 0;
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });
      let q = parts[2] ? b64uDecode(parts[2]) : '';
      if (!q) q = recallQuery(chatId) || recallQuery(cb.from.id) || await recallQueryCached(chatId);
      let last = { q };
      if (!last.q) {
        try {
          last = await env.DB.prepare(
            'SELECT q FROM searches WHERE user_id = ? AND results > 0 ORDER BY id DESC LIMIT 1'
          ).bind(cb.from.id).first();
        } catch (e) { snapNote(); }
      }
      if (!last || !last.q) {
        await tg(env, 'sendMessage', { chat_id: chatId, text: 'أرسل كلمة البحث من جديد لمتابعة النتائج.' });
        return;
      }
      const perPage3 = parseInt(settings2.per_page, 10) || 10;
      const audioAsked3 = /(صوتي|صوت|مسموع|تلاوه|تلاوة|استماع|استمع|mp3|audio)/i.test(last.q);
      const { items: rawItems, hasMore, next: nextOff3 } = await searchFiles(env, last.q, 'all', off, perPage3, audioAsked3);
      const items = await dropDeleted(env, polishLocal(rawItems, env.MAIN_CHANNEL));
      // External sites appear only at the very end of paging.
      let extLastRows = [];
      if (!hasMore && !audioAsked3) {
        const [ajAll3, iaAll3, kbAll3] = await Promise.all([
          ajSearch(env, last.q, 3),
          wqSearch(env, last.q, 3),
          kbSearch(env, last.q, 3),
        ]);
        extLastRows = extRows((ajAll3 || []).slice(0, 2), (iaAll3 || []).slice(0, 2), (kbAll3 || []).slice(0, 2));
      }
      if (!items.length) {
        await tg(env, 'sendMessage', {
          chat_id: chatId,
          text: extLastRows.length ? 'انتهت نتائج المكتبة ✅\n\n🌐 ودي نتائج من المواقع الخارجية:' : 'انتهت النتائج ✅',
          reply_markup: extLastRows.length ? { inline_keyboard: extLastRows } : undefined,
        });
        return;
      }
      const __cl = cardList(items, f => (f.title || f.file_name));
      const keyboard = __cl.rows;
      if (hasMore) keyboard.push([{ text: '⬇️ عرض المزيد', callback_data: moreData(nextOff3 == null ? off + items.length : nextOff3, last.q), style: 'primary', icon_custom_emoji_id: ICON.dl }]);
      else for (const row of extLastRows) keyboard.push(row);
      await tg(env, 'sendMessage', {
        chat_id: chatId,
        text: (__cl.listText || '📚')
          + (!hasMore && extLastRows.length ? '\n\n🌐 ودي نتائج من المواقع الخارجية:' : ''),
        reply_markup: { inline_keyboard: keyboard },
      });
      return;
    }
    if (data.startsWith('sq:')) {
      const id = parseInt(data.slice(3), 10);
      const f = await getFileById(env, id);
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });
      if (!f) return;
      const q2 = f.title.split(/\s+/).slice(0, 5).join(' ');
      const perPage2 = parseInt(settings2.per_page, 10) || 10;
      const { items } = await searchFiles(env, q2, 'all', 0, perPage2);
      defer(ctx2, logSearch(env, cb.from.id, q2, items.length));
      if (!items.length) {
        await tg(env, 'sendMessage', { chat_id: chatId, text: `🔍 لم أجد نتائج مطابقة لـ«${q2}».\nجرّب اسمًا أقصر أو جزءًا من اسم الكتاب أو المؤلف.` });
        return;
      }
      const __cl = cardList(items, f2 => (f2.title || f2.file_name));
      const keyboard = __cl.rows;
      await tg(env, 'sendMessage', { chat_id: chatId, text: `🔍 نتائج «${q2}»:` + (__cl.listText ? '\n\n' + __cl.listText : ''), reply_markup: { inline_keyboard: keyboard } });
      return;
    }
    if (data.startsWith('dl:')) {
      const id = parseInt(data.slice(3), 10);
      // Bundle-only books (ids from NEW_BASE up) are not in the snapshot/D1
      // catalog: resolving them here is what makes their card's download button
      // work instead of answering "الملف لم يعد متاحًا".
      let file = null;
      if (id >= NEW_BASE) {
        const fresh = recentById(id);
        if (fresh) file = Object.assign({}, fresh, { message_id: fresh.msg,
          delivery: fresh.stored ? 'copy' : undefined,
          link: fresh.stored ? '' : 'https://t.me/' + fresh.channel + '/' + fresh.msg });
      } else {
        file = await getFileById(env, id);
      }
      if (!file) {
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'الملف لم يعد متاحًا', show_alert: true });
        return;
      }
      await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: '📤 جارٍ إرسال الملف...' });
      return deliverFile(env, settings, chatId, file);
    }
    await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id });
  }
}


async function sendWelcome(env, settings, chatId) {
  const text =
    `بسم الله الرحمن الرحيم\n\n` +
    `أهلًا بك في المكتبة الإسلامية الشاملة 📚\n\n` +
    `ابحث عن أي كتاب أو ملف باسمه، وسأحضره لك فورًا من المكتبة.\n\n` +
    `أرسل اسم الكتاب مباشرة في المحادثة، أو افتح صفحة البحث لتصفية النتائج حسب النوع والحجم.`;
  const lastRow = [];
  if (env.MAIN_CHANNEL) lastRow.push({ text: '📢 القناة الرئيسية', url: 'https://t.me/' + env.MAIN_CHANNEL, style: 'primary', icon_custom_emoji_id: ICON.mega });
  lastRow.push({ text: 'ℹ️ طريقة الاستخدام', callback_data: 'help', style: 'primary', icon_custom_emoji_id: ICON.info });
  const keyboard = [
    [{ text: '🔍 فتح صفحة البحث', web_app: { url: miniUrl(env) }, style: 'success', icon_custom_emoji_id: ICON.search }],
    // Owner's order (25 Dec): the audiobooks section sits before المفضلة.
    [{ text: '🎧 الكتب الصوتية', callback_data: 'abooks', style: 'primary' }],
    [
      { text: '🆕 أحدث الإضافات', callback_data: 'latest', style: 'primary', icon_custom_emoji_id: ICON.book },
      { text: '⭐ المفضلة', callback_data: 'favs', style: 'primary', icon_custom_emoji_id: ICON.star },
    ],
    lastRow,
  ];
  await tg(env, 'sendMessage', { chat_id: chatId, text, reply_markup: { inline_keyboard: keyboard } });
}

function extOf(name) {
  const m = /\.([A-Za-z0-9]{1,5})$/.exec(name || '');
  return m ? m[1].toLowerCase() : '';
}

function extractAuthor(title, caption) {
  const src = caption || title || '';
  const m = /(?:تأليف|للإمام|للشيخ|لـ)\s*[:\-]?\s*([^\n\-–—]{2,60})/.exec(src);
  return m ? m[1].trim() : '';
}

// ---------- pending submissions (user-uploaded books) ----------
// A stranger's upload never touches the public catalog: it waits here until an
// admin accepts it. Created lazily (only when a query says the table is
// missing) so the live DB pays no DDL cost on deploy.
const PENDING_DDL = `CREATE TABLE IF NOT EXISTS pending_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    user_name TEXT DEFAULT '',
    title TEXT NOT NULL,
    title_norm TEXT NOT NULL,
    file_name TEXT DEFAULT '',
    author TEXT DEFAULT '',
    author_norm TEXT DEFAULT '',
    ext TEXT DEFAULT '',
    size_bytes INTEGER DEFAULT 0,
    file_id TEXT NOT NULL,
    channel TEXT DEFAULT '',
    message_id INTEGER DEFAULT 0,
    status TEXT DEFAULT 'pending',
    created_at INTEGER DEFAULT (unixepoch()),
    decided_at INTEGER DEFAULT 0,
    decided_by INTEGER DEFAULT 0
  )`;
const PENDING_IDX = 'CREATE INDEX IF NOT EXISTS idx_pending_status ON pending_files(status, id DESC)';
// Owner upserts that failed (a D1 read lock, a write hiccup) used to be lost
// while the bot promised they would be registered later. Keep them here and
// drain them from the minute cron so a forwarded book is never dropped.
const RETRY_DDL = `CREATE TABLE IF NOT EXISTS ingest_retry (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    title_norm TEXT DEFAULT '',
    file_name TEXT DEFAULT '',
    author TEXT DEFAULT '',
    ext TEXT DEFAULT '',
    size_bytes INTEGER DEFAULT 0,
    channel TEXT DEFAULT '',
    message_id INTEGER DEFAULT 0,
    link TEXT DEFAULT '',
    file_id TEXT DEFAULT '',
    delivery TEXT DEFAULT 'file_id',
    tries INTEGER DEFAULT 0,
    created_at INTEGER DEFAULT (unixepoch()),
    UNIQUE(channel, message_id, title_norm)
  )`;
let retryReady = false;
async function queueIngestRetry(env, f) {
  try {
    if (!retryReady) { await env.DB.prepare(RETRY_DDL).run(); retryReady = true; }
    await env.DB.prepare(
      `INSERT OR IGNORE INTO ingest_retry(title, title_norm, file_name, author, ext, size_bytes, channel, message_id, link, file_id, delivery)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`
    ).bind(f.title, norm(f.title), String(f.file_name || '').slice(0, 500), f.author || '', f.ext || '',
      f.size_bytes || 0, f.channel || '', f.message_id || 0, f.link || '', f.file_id || '', f.delivery || 'file_id').run();
    return true;
  } catch (e) { console.error('retry queue failed:', (e && e.message) || e); return false; }
}
async function drainIngestRetry(env) {
  let rows;
  try { rows = await env.DB.prepare('SELECT * FROM ingest_retry ORDER BY id LIMIT 20').all(); } catch (e) { return 0; }
  let done = 0;
  for (const r of rows.results || []) {
    try {
      await upsertFile(env, {
        title: r.title, file_name: r.file_name, author: r.author, ext: r.ext, size_bytes: r.size_bytes,
        channel: r.channel, message_id: r.message_id, link: r.link, file_id: r.file_id, delivery: r.delivery,
      });
      await env.DB.prepare('DELETE FROM ingest_retry WHERE id = ?').bind(r.id).run();
      done++;
    } catch (e) {
      try {
        if ((r.tries || 0) >= 20) await env.DB.prepare('DELETE FROM ingest_retry WHERE id = ?').bind(r.id).run();
        else await env.DB.prepare('UPDATE ingest_retry SET tries = tries + 1 WHERE id = ?').bind(r.id).run();
      } catch (e2) {}
      break;
    }
  }
  return done;
}
let pendingReady = false;
async function withPendingTable(env, fn) {
  if (pendingReady) return fn();
  try {
    const r = await fn();
    pendingReady = true;
    return r;
  } catch (e) {
    if (!/no such table/i.test(String((e && e.message) || e))) throw e;
    await env.DB.prepare(PENDING_DDL).run();
    await env.DB.prepare(PENDING_IDX).run();
    pendingReady = true;
    return fn();
  }
}

// القنوات المسموح لها تدخل المكتبة العامة. البوت أدمن في قنوات كتير، وأي قناة
// يقدر يضيف فيها حد ملفات كانت بتتنشر في المكتبة على طول. دلوقتي: قائمة صريحة
// من INGEST_ALLOW_CHANNELS، وإلا القناة الرئيسية + القنوات النشطة في channels.
// أي قناة تانية الملفات بتروح review_hold للمراجعة، مش للكتالوج.
let allowCache = { at: 0, set: null };
async function ingestAllowed(env, channel) {
  const ch = String(channel || '').trim().toLowerCase().replace(/^@/, '');
  if (!ch) return false;
  // قناة «جامع الكتب المصورة» الخاصة — من القنوات الـ٨ المعتمدة، ومسموح
  // إدخالها عبر الـallowlist الضيقة (نور + forwarded منها).
  if (ch.replace(/^-100/, '').replace(/^-/, '') === '1269314107') return true;
  const num = ch.replace(/^-100/, '').replace(/^-/, '');
  if (allowCache.set && Date.now() - allowCache.at < 60000) return allowCache.set.has(ch) || allowCache.set.has(num);
  const set = new Set();
  for (const x of String(env.INGEST_ALLOW_CHANNELS || '').split(',')) {
    const v = x.trim().toLowerCase();
    if (v) { set.add(v); set.add(v.replace(/^-100/, '')); set.add(v.replace(/^@/, '')); }
  }
  const main = String(env.MAIN_CHANNEL || '').trim().toLowerCase();
  if (main) { set.add(main); set.add(main.replace(/^-100/, '')); }
  try {
    const rows = await env.DB.prepare('SELECT username FROM channels WHERE active = 1').all();
    for (const r of rows.results || []) {
      const v = String(r.username || '').trim().toLowerCase().replace(/^@/, '');
      if (v) { set.add(v); set.add(v.replace(/^-100/, '')); }
    }
  } catch (e) { snapNote(); }
  allowCache = { at: Date.now(), set };
  return set.has(ch) || set.has(num);
}

async function upsertFile(env, f) {
  // حاجز الـ٨٠٪: فوق الحد مفيش كتابة على D1 — الصف يروح طابور بكرة في KV،
  // والمستدعي يشوف ok بدل خطأ داخلي.
  try {
    const g = await writeGuard(env);
    if (g.tripped) {
      const queued = await deferWrite(env, 'file', f);
      return { deferred: true, queued };
    }
  } catch (e) {}
  // صف بلا رسالة مصدر (message_id = 0) ممنوع يدهس صف موجود بنفس العنوان:
  // ده كان بيخلي رفع تاني بنفس الاسم يكتب فوق كتاب قديم ويضيّع رابطه.
  if (!Number(f.message_id || 0)) {
    try {
      const ex = await env.DB.prepare('SELECT id FROM files WHERE channel = ? AND title_norm = ? LIMIT 1')
        .bind(String(f.channel || ''), norm(f.title || '')).first();
      if (ex) return { skipped: true, id: ex.id };
    } catch (e) { snapNote(); }
  }
  if (!(await ingestAllowed(env, f.channel))) {
    // مش قناة معتمدة: يتحفظ للمراجعة. لو حتى الحفظ فشل، بنرمي خطأ عشان
    // المستدعي يعرف إن الملف ماوصلش (مفيش فقدان صامت).
    const r2 = await env.DB.prepare(
      'INSERT OR REPLACE INTO review_hold (channel, message_id, title, size_bytes, reason, created_at) VALUES (?,?,?,?,?,unixepoch())'
    ).bind(String(f.channel || ''), Number(f.message_id) || 0, String(f.title || '').slice(0, 300), Number(f.size_bytes) || 0, 'channel_not_allowed').run();
    return { held: true, changes: (r2 && r2.meta && r2.meta.changes) || 0 };
  }
  const r = await env.DB.prepare(
    `INSERT INTO files(title, title_norm, file_name, author, author_norm, ext, size_bytes, channel, message_id, link, file_id, delivery)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(channel, message_id, title_norm) DO UPDATE SET
       file_id = CASE WHEN excluded.file_id != '' THEN excluded.file_id ELSE files.file_id END,
       file_name = CASE WHEN excluded.file_name != '' THEN excluded.file_name ELSE files.file_name END,
       size_bytes = CASE WHEN excluded.size_bytes > 0 THEN excluded.size_bytes ELSE files.size_bytes END,
       delivery = CASE WHEN excluded.delivery = 'link' THEN files.delivery ELSE excluded.delivery END`
  ).bind(
    f.title, norm(f.title), String(f.file_name || '').slice(0, 500), f.author || '', norm(f.author || ''), f.ext || '',
    f.size_bytes || 0, f.channel || '', f.message_id || 0, f.link || '', f.file_id || '',
    f.delivery || 'link'
  ).run();
  // محاسبة ميزانية الكتابة: كانت بتتحسب في تسجيل البحث بس، فمسارات الإدخال
  // كانت بتستهلك الحد اليومي من غير ما نحس.
  try { await addWriteUsage(env, 1); } catch (e) {}
  return r;
}

// ---------- bot membership re-check ----------
async function recheckMemberships(env) {
  const botId = (env.BOT_TOKEN || '').split(':')[0];
  if (!botId) return;
  const rows = await env.DB.prepare('SELECT username, bot_member FROM channels WHERE active = 1').all();
  for (const ch of rows.results || []) {
    try {
      const r = await tg(env, 'getChatMember', { chat_id: '@' + ch.username, user_id: Number(botId) });
      const st = r && r.ok && r.result && r.result.status;
      const member = (st === 'administrator' || st === 'creator' || st === 'member') ? 1 : 0;
      await env.DB.prepare('UPDATE channels SET bot_member = ? WHERE username = ?').bind(member, ch.username).run();
      // repair delivery rows every sweep (new ingests may carry a stale flag)
      if (member) {
        await env.DB.prepare("UPDATE files SET delivery = 'copy' WHERE channel = ? AND delivery = 'link' AND file_id = ''").bind(ch.username).run();
      } else {
        await env.DB.prepare("UPDATE files SET delivery = 'link' WHERE channel = ? AND delivery = 'copy' AND file_id = ''").bind(ch.username).run();
      }
    } catch (e) {}
  }
}

// ---------- broadcast sender ----------
async function sendBroadcastTo(env, b, userId) {
  if (b.kind === 'text') return tg(env, 'sendMessage', { chat_id: userId, text: b.text });
  const m = { photo: 'sendPhoto', document: 'sendDocument', audio: 'sendAudio', video: 'sendVideo' }[b.kind];
  return tg(env, m, { chat_id: userId, [b.kind]: b.file_id, caption: b.text || undefined });
}

async function runBroadcastChunk(env, bid, maxPerRun = 25) {
  const b = await env.DB.prepare('SELECT * FROM broadcasts WHERE id = ?').bind(bid).first();
  if (!b || !['pending', 'sending'].includes(b.status)) return;
  await env.DB.prepare("UPDATE broadcasts SET status = 'sending' WHERE id = ?").bind(bid).run();
  // Never send the same broadcast twice to the same person: every success is
  // recorded in broadcast_sent and excluded here, so a resumed or repeated run
  // only reaches people who have not had this broadcast yet.
  const rows = await env.DB.prepare(
    'SELECT u.user_id FROM users u WHERE u.blocked = 0 AND u.user_id > ? AND NOT EXISTS (SELECT 1 FROM broadcast_sent s WHERE s.bid = ? AND s.user_id = u.user_id) ORDER BY u.user_id LIMIT ?'
  ).bind(b.cursor || 0, bid, maxPerRun).all();
  const users = rows.results || [];
  let sent = 0, failed = 0, blocked = 0, lastId = b.cursor || 0;
  const errs = {};
  for (const u of users) {
    lastId = u.user_id;
    try {
      let r = await sendBroadcastTo(env, b, u.user_id);
      // 429 is temporary: wait what Telegram asks (capped) and try this user once more.
      if (r && r.error_code === 429) {
        const wait = Math.min(Number((r.parameters || {}).retry_after) || 3, 10);
        await new Promise(res => setTimeout(res, wait * 1000));
        r = await sendBroadcastTo(env, b, u.user_id);
      }
      if (r && r.ok) {
        sent++;
        await env.DB.prepare('INSERT OR IGNORE INTO broadcast_sent(bid, user_id) VALUES(?,?)').bind(bid, u.user_id).run();
      } else if (r && (r.error_code === 403 || (r.error_code === 400 && /chat not found|user is deactivated|bot was blocked|peer_id_invalid|USER_ID_INVALID/i.test(String(r.description || ''))))) {
        // 403: the user blocked the bot. 400: بس الحالات اللي معناها إن المحادثة
        // نفسها مش موجودة. أي 400 تاني (رسالة طويلة، تنسيق غلط) بيتحسب فشل
        // عادي ومش بيحجب المستخدم للأبد.
        blocked++;
        await env.DB.prepare('UPDATE users SET blocked = 1 WHERE user_id = ?').bind(u.user_id).run();
        const k = 'b' + (r.error_code || 0) + ':' + String(r.description || '').slice(0, 60);
        errs[k] = (errs[k] || 0) + 1;
      } else {
        failed++;
        const k = 'e' + ((r && r.error_code) || 0) + ':' + String((r && r.description) || 'no-response').slice(0, 60);
        errs[k] = (errs[k] || 0) + 1;
      }
    } catch (e) {
      failed++;
      const k = 'throw:' + String((e && e.message) || e).slice(0, 60);
      errs[k] = (errs[k] || 0) + 1;
    }
    await new Promise(res => setTimeout(res, 45)); // ~22 msg/s, under Telegram limits
  }
  const done = users.length < maxPerRun;
  const tally = JSON.stringify(errs);
  await env.DB.prepare(
    'UPDATE broadcasts SET cursor = ?, sent = sent + ?, failed = failed + ?, blocked = blocked + ?, status = ?, err_tally = ? WHERE id = ?'
  ).bind(lastId, sent, failed, blocked, done ? 'done' : 'sending', tally, bid).run();
  if (done) {
    const b2 = await env.DB.prepare('SELECT * FROM broadcasts WHERE id = ?').bind(bid).first();
    await tg(env, 'sendMessage', {
      chat_id: b.admin_id,
      text: `📣 اكتمل الإرسال:\n✅ أُرسل: ${b2.sent}\n❌ فشل: ${b2.failed}\n🚫 حظر البوت: ${b2.blocked}`,
    });
  }
}

// ---------- API ----------
function json(data, status = 200, cors = true) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      // Never let a browser sniff a JSON body into HTML, and never send the
      // Mini App URL (which carries initData) as a referrer to any other site.
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      ...(cors ? {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'content-type,authorization,x-init-data,x-telegram-bot-api-secret-token',
      } : {}),
    },
  });
}

// ---------- webhook authentication ----------
// Telegram is the only legitimate writer of updates, and every update is
// handled as whoever its `from.id` claims to be, so the webhook URL alone must
// never be enough: anyone holding it could forge an update as the owner.
// The path carries a hash of the worker secrets (not the secrets themselves)
// and every update must also carry Telegram's secret_token header.
let _whAuth = null;
async function sha40(tag, a, b) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(tag + '|' + a + '|' + b));
  return [...new Uint8Array(buf)].map(x => x.toString(16).padStart(2, '0')).join('').slice(0, 40);
}
async function webhookAuth(env) {
  if (!env.WEBHOOK_SECRET || !env.BOT_TOKEN) return null;  // fail closed
  if (_whAuth && _whAuth.s === env.WEBHOOK_SECRET) return _whAuth;
  const path = '/tg/' + await sha40('wh', env.WEBHOOK_SECRET, env.BOT_TOKEN);
  const token = await sha40('st', env.WEBHOOK_SECRET, env.BOT_TOKEN);
  _whAuth = { s: env.WEBHOOK_SECRET, path, token };
  return _whAuth;
}
function secretEq(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// Public /api/search runs real work on every cache miss. A script looping
// unique queries can burn CPU and D1 reads, so misses are counted per IP in a
// 10-minute window. Fail open: the counter must never break a real search.
// عدّاد الطلبات: الذاكرة المحلية للـisolate هي العدّاد السريع (بدون أي I/O)،
// والكاش بيدّي عدّاد مشترك داخل نفس المركز، والـKV بيتكتب **مرة واحدة في
// الدقيقة كحد أقصى** وعند الحجب بس — مش مع كل طلب.
let RL_ENV = null;              // بيتظبط في بداية كل طلب
const rlMem = new Map();        // bucket|id|minute -> count (سريع، داخل الـisolate)
async function bumpCounter(bucket, id, max) {
  try {
    if (!id) return false;
    const win = Math.floor(Date.now() / 60000);
    const memKey = bucket + '|' + id + '|' + win;
    let n = (rlMem.get(memKey) || 0) + 1;
    rlMem.set(memKey, n);
    if (rlMem.size > 8000) rlMem.clear();
    // عدّاد مشترك داخل نفس مركز البيانات (الكاش مجاني، والـKV بيتكتب عند الحجب بس).
    try {
      if (typeof caches !== 'undefined' && caches.default) {
        const key = new Request('https://ratelimit.internal/' + bucket + '/' + encodeURIComponent(id) + '/' + win);
        const hit = await caches.default.match(key);
        let shared = 0;
        if (hit) { try { shared = (await hit.json()).n || 0; } catch (e) { shared = 0; } }
        if (shared + 1 > n) n = shared + 1;
        await caches.default.put(key, new Response(JSON.stringify({ n }), { headers: { 'cache-control': 'max-age=90' } }));
        rlMem.set(memKey, n);
      }
    } catch (e) {}
    if (n <= max) return false;
    // تعدّينا الحد: علم الحجب في KV مرة واحدة لكل IP في الدقيقة.
    try {
      if (RL_ENV && RL_ENV.AUDIO_KV) {
        const k = 'rl:' + bucket + ':' + id + ':' + win;
        const seen = await RL_ENV.AUDIO_KV.get(k);
        if (!seen) await RL_ENV.AUDIO_KV.put(k, '1', { expirationTtl: 120 });
      }
    } catch (e) {}
    return true;
  } catch (e) { return false; }
}
function tooManySearches(request, max = 150) {
  return bumpCounter('search', request.headers.get('cf-connecting-ip') || '', max);
}

async function apiUser(env, request, body) {
  // initData بيتقري من الهيدر الأول (x-init-data أو Authorization: tma ...)،
  // وبعدها من الـbody، والـquery آخر حل عشان التطبيق القديم ما يقعش.
  const hdr = String(request.headers.get('x-init-data') || '');
  const auth = String(request.headers.get('authorization') || '');
  const tma = auth.toLowerCase().startsWith('tma ') ? auth.slice(4).trim() : '';
  const initData = hdr || tma || (body && body.init) || new URL(request.url).searchParams.get('init') || '';
  return validateInitData(env, initData);
}

let lastSearch = { ms: 0, at: 0, q: '', results: 0 };
const ADMIN_DB_NOTICE = '⚠️ البيانات الحية غير متاحة مؤقتًا (الحد اليومي لقاعدة البيانات) — تُستأنف تلقائيًا. البحث وتحميل الكتب يعملان طبيعي.';
function dbDown() {
  return json({ error: 'db_unavailable', message: ADMIN_DB_NOTICE }, 503);
}


// أول ما الميني آب يتفتح، البوت «يبدأ» في الخلفية: رسالة ترحيب حقيقية
// في محادثة المستخدم، مرة واحدة. لو المستخدم عمره ما بدأ البوت، تليجرام
// بيرفض بـ403 (مش من عندنا) — بنسجّل المحاولة وبنسيب /start العادي يظبطها.
let miniCols = false;
async function miniStart(env, user) {
  if (!user || !user.id) return;
  try {
    if (!miniCols) {
      try { await env.DB.prepare('ALTER TABLE users ADD COLUMN mini_welcomed INTEGER DEFAULT 0').run(); } catch (e) {}
      try { await env.DB.prepare('ALTER TABLE users ADD COLUMN mini_wel_at INTEGER DEFAULT 0').run(); } catch (e) {}
      miniCols = true;
    }
    const row = await env.DB.prepare('SELECT mini_welcomed, mini_wel_at FROM users WHERE user_id = ?').bind(user.id).first();
    const now = Math.floor(Date.now() / 1000);
    if (row && Number(row.mini_welcomed) === 1) return;
    if (row && Number(row.mini_wel_at) > now - 21600) return;
    await env.DB.prepare('UPDATE users SET mini_wel_at = ? WHERE user_id = ?').bind(now, user.id).run();
    const nm = String(user.first_name || '').slice(0, 40);
    const r = await tg(env, 'sendMessage', {
      chat_id: user.id,
      text: `أهلًا ${nm ? nm + ' ' : ''}👋\nالمكتبة الإسلامية الشاملة اتفتحت معاك.\n\nابحث عن أي كتاب أو كتاب صوتي وهجيبه لك هنا، وترجع للمكتبة في أي وقت من الزرار تحت.`,
      reply_markup: { inline_keyboard: [
        [{ text: '🔍 افتح المكتبة', web_app: { url: miniUrl(env) } }],
        [{ text: '🎧 الكتب الصوتية', callback_data: 'abooks' }],
      ] },
    });
    if (r && r.ok) {
      await env.DB.prepare('UPDATE users SET mini_welcomed = 1 WHERE user_id = ?').bind(user.id).run();
      try { await tg(env, 'setChatMenuButton', { chat_id: user.id, menu_button: { type: 'web_app', text: 'بحث في المكتبة', web_app: { url: miniUrl(env) } } }); } catch (e) {}
    } else if (r && Number(r.error_code) === 403) {
      console.log('mini start 403 (user never started the bot):', user.id, String(r.description || '').slice(0, 60));
    }
  } catch (e) { snapNote(); }
}

// ---- تنزيل مباشر جوه الميني آب (من غير ما يفتح المحادثة) ----
// لينك موقّع قصير العمر، والملف بيتسحب من تليجرام نفسه ويتقدّم للمتصفح.
async function hmacSign(env, msg) {
  const secret = String(env.INGEST_SECRET || env.BOT_TOKEN || 'x');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function chatOfHandle(ch) {
  const v = String(ch || '');
  if (!v) return '';
  if (v.startsWith('-')) return v;
  if (/^\d+$/.test(v)) return '-100' + v;
  return '@' + v;
}

// الملفات في القنوات معندهاش file_id عند البوت، وgetFile بيقبل file_id بس.
// فبناخد نسخة مؤقتة في قناة التخزين (البوت أدمن فيها وبيستقبل channel_post
// بتحمل الـfile_id)، نقرا الـfile_id، نمسح النسخة فورًا، ونسجّله عشان
// التنزيل المباشر يبقى فوري بعد كده.
const FID_CACHE = new Map();   // key -> { fid, at }
async function harvestViaStore(env, row, kind) {
  const from = chatOfHandle(row.ch || row.channel);
  const mid = Number(row.msg || row.message_id || row.store_msg || 0);
  if (!from || !mid) return '';
  let cr = null;
  try { cr = await tg(env, 'copyMessage', { chat_id: BOOKS_STORE_CHAT, from_chat_id: from, message_id: mid }); } catch (e) { cr = null; }
  if (!cr || !cr.ok) return '';
  const smid = Number(cr.result && cr.result.message_id) || 0;
  let fid = '';
  for (let i = 0; i < 8 && smid; i++) {
    await new Promise(r => setTimeout(r, i === 0 ? 450 : 350));
    try {
      const q = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind('bfid:' + smid).first();
      if (q && q.value) { fid = String(q.value); break; }
    } catch (e) { snapNote(); }
  }
  if (smid) {
    try { await tg(env, 'deleteMessage', { chat_id: BOOKS_STORE_CHAT, message_id: smid }); } catch (e) {}
    try { await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind('bfid:' + smid).run(); } catch (e) {}
    // النسخة المؤقتة بتتفهرس كصف في المكتبة؛ بنشيله عشان ميبقاش نسخة مكررة.
    try { await env.DB.prepare("DELETE FROM files WHERE message_id = ? AND (channel = '' OR channel = '-1006015972238' OR channel = '6015972238')").bind(smid).run(); } catch (e) {}
  }
  if (fid) {
    try {
      if (kind === 'audio') await env.DB.prepare('UPDATE audio_files SET file_id = ? WHERE id = ? AND book_id = ?').bind(fid, Number(row.id), Number(row.book_id)).run();
      else await env.DB.prepare('UPDATE files SET file_id = ? WHERE id = ?').bind(fid, Number(row.id)).run();
    } catch (e) { snapNote(); }
  }
  return fid;
}

async function handleFileStream(env, request) {
  const url = new URL(request.url);
  const key = url.pathname.slice(3).replace(/[^A-Za-z0-9_]/g, '');
  const exp = parseInt(url.searchParams.get('e') || '0', 10);
  const uid = parseInt(url.searchParams.get('u') || '0', 10);
  const sig = url.searchParams.get('s') || '';
  if (!key || !exp) return new Response('bad request', { status: 400 });
  if (exp < Math.floor(Date.now() / 1000)) return new Response('expired', { status: 403 });
  if (!secretEq(sig, await hmacSign(env, key + ':' + uid + ':' + exp))) return new Response('forbidden', { status: 403 });
  let row = null;
  if (key[0] === 'b') {
    const fid = parseInt(key.slice(1), 10);
    row = fid >= NEW_BASE ? recentById(fid) : null;
    if (!row && fid) { try { row = await getFileById(env, fid); } catch (e) { row = null; } }
  } else if (key[0] === 'a') {
    const mm = key.slice(1).match(/^(\d+)_(\d+)$/);
    if (mm) { try { row = await audioFileInBook(env, mm[1], mm[2]); } catch (e) { row = null; } }
  }
  if (!row) return new Response('not found', { status: 404 });
  let fkey = row.file_id;
  if (!fkey && key[0] === 'b') {
    try { fkey = await mirroredFileId(parseInt(key.slice(1), 10)); } catch (e) {}
  }
  if (!fkey) {
    const hit = FID_CACHE.get(key);
    if (hit && Date.now() - hit.at < 12 * 3600 * 1000) fkey = hit.fid;
  }
  if (!fkey) return new Response('no_file', { status: 409 });
  const gf = await tg(env, 'getFile', { file_id: fkey });
  if (!gf || !gf.ok || !gf.result || !gf.result.file_path) return new Response('unavailable', { status: 502 });
  const base = env.TG_API_BASE || 'https://api.telegram.org';
  const up = await fetch(`${base}/file/bot${env.BOT_TOKEN}/${gf.result.file_path}`);
  if (!up.ok) return new Response('gone', { status: 502 });
  const ext = String(row.ext || (key[0] === 'a' ? 'mp3' : 'pdf')).toLowerCase();
  let name = String(row.file_name || row.title || ('file-' + key)).replace(/[\\/\r\n"|<>:*?]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!/\.[A-Za-z0-9]{1,5}$/.test(name)) name += '.' + ext;
  const headers = {
    'content-type': up.headers.get('content-type') || 'application/octet-stream',
    'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(name),
    'cache-control': 'private, max-age=600',
  };
  const len = up.headers.get('content-length');
  if (len) headers['content-length'] = len;
  return new Response(up.body, { status: 200, headers });
}

// الديدوبلكيشن المحافظ: نفس اسم الملف بعد التطبيع + نفس الحجم (> 0) واسمه ٤ حروف+
// = كتاب واحد. بيظهر مرة واحدة في القوائم. مفيش حذف لأي صف — الفلترة على العرض بس.
const DEDUPE_REMOVED = 117428;   // مقاس من الـsnapshot: 66,045 مجموعة
function dedupeKeyOf(row) {
  if (!row) return '';
  // المفتاح = العنوان المنظّف + الصيغة. نفس الكتاب مرفوع كذا مرة بيتشال،
  // والمجلدات تفضل منفصلة لأن أرقامها جزء من العنوان.
  const nm = String(row.title || row.file_name || '').trim().toLowerCase().replace(/\.[a-z0-9]{2,5}$/, '');
  if (!nm) return '';
  const clean = nm.replace(/[\u064B-\u0652\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي')
    .replace(/\s+/g, ' ').trim();
  if (clean.length < 6) return '';
  // نفس الملف بيظهر بعناوين مختلفة (اسم الملف مرة، ووصف المصدر مرة). الحجم
  // بالبايت + أول ٢٤ حرف من العنوان بيمسك الحالة دي من غير ما يدمج كتب مختلفة.
  const sz = Number(row.size_bytes || 0);
  if (sz > 0) return 'sz:' + sz + '|' + clean.slice(0, 24);
  return clean + '|' + String(row.ext || '').toLowerCase();
}
function dedupeRows(rows) {
  // مطابقة الاسم+الحجم بالظبط = نفس الملف مرفوع أكتر من مرة (مش طبعة تانية).
  // بنسيب أول واحد (الأحدث) ونشيل الباقي من العرض فقط — مفيش حذف من الكتالوج.
  const seen = new Set();
  const out = [];
  for (const r of rows || []) {
    const k = dedupeKeyOf(r);
    if (k) { if (seen.has(k)) continue; seen.add(k); }
    out.push(r);
  }
  return out;
}

async function handleApi(env, request, path, ctx2) {
  const url = new URL(request.url);
  const settings = await getSettings(env);
  try { STORE_CH = String(settings.audio_store_channel || 'zad_audiobooks'); } catch (e) { STORE_CH = 'zad_audiobooks'; }

  if (path === '/api/stats') {
    // عدد الأغلفة الحقيقية من المخزن الفعلي (سجل الأغلفة + عدّاد الصوتيات).
    let _realCovers = 0, _realAudio = 0;
    // الصفحات بتخدم بناءات مختلفة؛ بناخد أكبر رقم شفناه ونحفظه، فالعدّاد
    // ماينزلش بسبب بناء قديم (زي عدّاد الكتب).
    const CK2 = new Request('https://statscache.internal/covers-real-v1');
    let _cachedCovers = 0;
    try { const h2 = await caches.default.match(CK2); if (h2) _cachedCovers = Number(await h2.text()) || 0; } catch (e) {}
    try {
      const cj0 = await snapGet('/covers.json');
      if (cj0 && typeof cj0 === 'object') _realCovers = Object.keys(cj0).filter(k => Number(k) < 900000000).length;
    } catch (e) {}
    if (_realCovers < _cachedCovers) _realCovers = _cachedCovers;
    try { if (_realCovers > _cachedCovers) await caches.default.put(CK2, new Response(String(_realCovers))); } catch (e) {}
    try { if (env.AUDIO_KV) _realAudio = Number(await env.AUDIO_KV.get('audio:covers_count')) || 0; } catch (e) {}
    // The number users see must be the real catalog, not a frozen snapshot:
    // read D1 live (cached 60s) and fall back to the snapshot only if D1 fails.
    try {
      // The panel's own counter, called the same way the panel calls it, so the
      // public number and the admin number can never disagree again.
      // The snapshot meta answers from two different Pages builds depending on
      // which one the edge serves, and one of them is a partial (D1-sized) copy.
      // Take the largest catalog it reports, add the books bundled here, and
      // keep the last good total in the Cache API so a bad round cannot make
      // the public number jump backwards.
      const CK = new Request('https://statscache.internal/files-total-v2');
      let cached = 0;
      try { const hit = await caches.default.match(CK); if (hit) cached = Number(await hit.text()) || 0; } catch (e) {}
      let base = 0;
      for (let i = 0; i < 3; i++) {
        try {
          if (i) snapMetaCache = { at: 0, meta: null };
          const m = await snapMeta();
          base = Math.max(base, Number(m && m.files) || 0);
        } catch (e) {}
        if (base >= 100000) break;
      }
      const bundled = Array.isArray(RECENT_FILES) ? RECENT_FILES.length : 0;
      let files = base + bundled;
      if (files >= 100000) {
        try {
          await caches.default.put(CK, new Response(String(files), { headers: { 'cache-control': 'max-age=900' } }));
        } catch (e) {}
        // Also remember it in D1 (once every 10 minutes) so a later round that
        // cannot read the snapshot still answers with the real total.
        try {
          const prev = Number(settings['stats:files'] || 0) || 0;
          const at = Number(settings['stats:files_at'] || 0) || 0;
          if (files !== prev && Math.floor(Date.now() / 1000) - at > 600) {
            await env.DB.prepare("INSERT INTO settings(key, value) VALUES('stats:files', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(files)).run();
            await env.DB.prepare("INSERT INTO settings(key, value) VALUES('stats:files_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(Math.floor(Date.now() / 1000))).run();
          }
        } catch (e) {}
      } else {
        const stored = Number(settings['stats:files'] || 0) || 0;
        if (stored) files = stored; else if (cached) files = cached;
      }
      // القنوات من السنابشوت مش من D1: القراءة ممنوعة تعتمد على قاعدة البيانات.
      let channels = 0;
      try { const m = await snapMeta(); channels = Number(m && m.channels) || 0; } catch (e) { channels = 0; }
      let wg = { used: 0, limit: WRITE_LIMIT, tripped: false };
      try { wg = await writeGuard(env); } catch (e) {}
      if (files) return json({ files, channels, snapshot: true, deduped: false,
                               write_used: wg.used, write_limit: wg.limit, guard_tripped: wg.tripped,
                               kv_reads: METRICS.kv_reads, kv_writes: METRICS.kv_writes, kv_write_cap: KV_WRITE_CAP, d1_reads: METRICS.d1_reads,
                               d1_writes: METRICS.d1_writes, do_ops: METRICS.do_ops,
                               covers_served: METRICS.covers, metrics_since: METRICS.since,
                               cover_sessions: await kvGet(env, 'cover:sessions').catch(() => null),
                               covers_real: _realCovers, covers_audio_real: _realAudio,
                               del_version: Number((await env.AUDIO_KV.get('del:ver')) || 0) || 0,
                               dead_rows: (await deadTable()).length });
    } catch (e) {}
    try {
      const meta = await snapMeta();
      if (meta && meta.files) return json({ files: meta.files, covers_real: _realCovers, covers_audio_real: _realAudio, channels: meta.channels || 0, snapshot: true, deduped: false });
    } catch (e) {}
    const meta = await snapMeta();
    return json({ files: meta.files || 0, covers_real: _realCovers, covers_audio_real: _realAudio, channels: meta.channels || 0, snapshot: true });
  }

  if (path === '/api/latest' && !(url.searchParams.get('q') || '').trim()) {
    // «أحدث الإضافات» من ملف ثابت: صفوف السنابشوت + أحدث ما دخل المكتبة،
    // بدون أي قراءة من D1.
    try {
      const per0 = Math.min(50, Math.max(5, parseInt(url.searchParams.get('per') || '', 10) || parseInt(settings.per_page, 10) || 10));
      const off0 = Math.max(0, parseInt(url.searchParams.get('off') || '0', 10) || 0);
      const latest = await snapGet('/latest.json').catch(() => null);
      let rows = ((latest && latest.items) || []).map(snapRowFile).filter(f => !junkRow(f));
      const ln = await snapGet('/latest_new.json').catch(() => null);
      if (Array.isArray(ln) && ln.length) {
        const live = ln.map(snapRowFile).filter(f => !junkRow(f));
        const have = new Set(rows.map(x => titleKey(x.file_name || x.title)));
        rows = live.filter(x => !have.has(titleKey(x.file_name || x.title))).concat(rows);
      }
      rows = await hideCoverless(env, rows);
      // إضافات اللحظة قبل السنابشوت، ومن غير قاعدة «مفيش كتاب بلا غلاف»: الكتاب
      // اللي الأدمن لسه ضايفه يظهر بغلاف مؤقت لحد ما صورته توصل.
      try {
        const ov = (await recentAddGet(env)).map(snapRowFile).filter(f => !junkRow(f));
        if (ov.length) {
          const fr = recentAddFresh(ov, rows);
          if (fr.drop.length) { try { await recentAddPurge(env, fr.drop); } catch (e) {} }
          if (fr.keep.length) rows = fr.keep.concat(rows);
        }
      } catch (e) {}
      // قائمة المنع بعد دمج الـoverlay وقبل التقطيع: المحذوف مايظهرش ولا ياخد مكان حد.
      rows = await filterDeleted(env, rows);
      rows = await filterDead(env, rows);
      const page = rows.slice(off0, off0 + per0);
      return json({ items: page.map(publicFile), hasMore: off0 + per0 < rows.length, next: off0 + per0, counts: null });
    } catch (e) {}
  }
  if (path === '/api/search' || path === '/api/latest') {
    const q = stripLeadingBookWord((url.searchParams.get('q') || '').slice(0, 120));
    const ext = url.searchParams.get('ext') || 'all';
    const off = parseInt(url.searchParams.get('off') || '0', 10) || 0;
    const after = parseInt(url.searchParams.get('after') || '0', 10) || 0;
    if (q && isBlockedQuery(settings, q)) {
      return json({ items: [], hasMore: false, next: null, counts: null, suggestions: null, external: [], blocked: true, message: BLOCKED_REPLY });
    }
    // حجم الصفحة من الإعدادات، ويقدر العميل يطلبه صريح (٥–٥٠) للاختبار.
    const perPage = Math.min(50, Math.max(5, parseInt(url.searchParams.get('per') || '', 10) || parseInt(settings.per_page, 10) || 10));
    // Local channels and external libraries searched together, in parallel.
    const audioOnly = ext === 'audio';
    // Edge cache: popular and repeated queries are answered without touching the index (10 min).
    // القائمة بلا استعلام (أحدث الإضافات) مش بتتكاش: كتاب جديد لازم يظهر فورًا،
    // والكاش كان بيرجّع صفحة قديمة لدقيقة/نص ساعة.
    const nocache = url.searchParams.get('nocache') === '1';
    // طلبات الـcursor مالهاش كاش: مفتاح الكاش مكانش فيه after، فكان بيرجّع
    // صفحة أولى مخزّنة لنفس الاستعلام بدل الصفحة اللي بعد الـcursor.
    const ckey = (q && !nocache && !after && typeof caches !== 'undefined' && caches.default)
      ? new Request('https://searchcache.internal/' + encodeURIComponent('v94|' + norm(q) + '|' + ext + '|' + off + '|' + perPage)) : null;
    if (ckey) {
      try { const hit = await caches.default.match(ckey); if (hit) return json(await hit.json()); } catch (e) {}
    }
    // Only the expensive path is counted: a script looping unique queries can
    // otherwise burn CPU and D1 reads. Real users stay far below the limit.
    if (await tooManySearches(request)) {
      return json({ items: [], hasMore: false, next: null, counts: null, suggestions: null, external: [],
        error: 'rate_limited', message: 'عدد كبير من الطلبات. انتظر دقيقة وجرّب تاني.' }, 429);
    }
    const tSearch = Date.now();
    let usedQ = q;
    let sr = await searchFiles(env, usedQ, ext, off, perPage, false, after);
    if (q && off === 0 && !(sr.items || []).length && ext !== 'audio'
        && q.trim().split(/\s+/).length >= 4) {
      const hit = await smartSearch(env, q, perPage, false).catch(() => null);
      if (hit) { usedQ = hit.q; sr = { items: hit.items, hasMore: hit.hasMore, next: hit.next, counts: hit.counts }; }
    }
    lastSearch = { ms: Date.now() - tSearch, at: Date.now(), q: String(usedQ || '').slice(0, 60), results: (sr.items || []).length };
    // External libraries are fetched only for the final page of results (the
    // user's rule: local books first, external sites last), and never on the
    // reply path when more local pages are still waiting.
    const wantExt = q && !audioOnly && !sr.hasMore;
    const [aj2, ext2, kb2] = wantExt ? await Promise.all([
      ajSearch(env, usedQ, 3).catch(() => []),
      wqSearch(env, usedQ, 3).catch(() => []),
      kbSearch(env, usedQ, 3).catch(() => []),
    ]) : [[], [], []];
    const { items, hasMore } = sr;
    // "Latest additions" is a date list: never re-order it by channel, or a book
    // from any other source lands below the main channel's whole shelf.
    let local = (items || []).slice();
    // إضافات اللحظة: الكتاب اللي لسه مضاف بيظهر في البحث قبل تحديث السنابشوت.
    if (q && off === 0 && !after) {
      try {
        const ov = (await recentAddGet(env)).map(snapRowFile)
          .filter(f => !junkRow(f) && extFilterOk(f.ext, ext, audioOnly));
        if (ov.length) {
          const nq2 = norm(q);
          const ws = nq2.split(/\s+/).filter(Boolean);
          const hit = ov.filter(f => {
            const hay = norm(String(f.title || '') + ' ' + String(f.author || '') + ' ' + String(f.file_name || ''));
            return hay.includes(nq2) || ws.every(w => hay.includes(w));
          }).map(publicFile);
          if (hit.length) {
            const haveIds = new Set(local.map(x => Number(x && x.id)));
            const add = hit.filter(x => !haveIds.has(Number(x.id)));
            if (add.length) local = add.concat(local);
          }
        }
      } catch (e) {}
    }
    // Newest first from the bundle, so an addition from this morning is visible
    // even while the snapshot and D1 are both stale.
    if (q) {
      const u = await apiUser(env, request).catch(() => null);
      defer(ctx2, logSearch(env, u && u.id ? u.id : 0, usedQ, local.length));
    }
    // Counts come from the snapshot match set when it served the page (D1 only
    // holds a subset, so its counts would understate the library).
    let counts = q ? (sr.counts || await countExt(env, usedQ)) : null;
    // العدّاد مينفعش يبقى أقل من الكروت المعروضة: ده تناقض بيشوفه المستخدم.
    if (counts && typeof counts === 'object') {
      const shown = local.length;
      if (counts.capped || counts.all == null) {
        // رقم مش مضمون: منعرضهوش خالص بدل رقم بيتغير مع كل صفحة
        counts = { all: null, capped: true };
      } else {
        // مضمون: مينفعش يبقى أقل من الكروت المعروضة
        counts = { ...counts, all: Math.max(Number(counts.all) || 0, shown), capped: false };
      }
    }
    let suggestions = null;
    if (q && !local.length) { try { suggestions = await suggestTitles(env, q, 3); } catch (e) {} }
    const cap = local.length ? 2 : 3;
    const external = (aj2 || []).slice(0, cap).map(a2 => ({ title: a2.title, url: a2.url, src: 'aj', kind: a2.kind || '', sizeMb: a2.sizeMb || 0 }))
      .concat((ext2 || []).slice(0, cap).map(e2 => ({ title: e2.title, url: e2.url, src: 'wq', kind: e2.kind || '', sizeMb: e2.sizeMb || 0 })))
      .concat((kb2 || []).slice(0, cap).map(k2 => ({ title: k2.title, url: k2.pdf || k2.url, src: 'kb', kind: k2.kind || '', sizeMb: k2.pdfSize || 0 })));
    if (!q && off === 0 && ext === 'all') {
      const pin = await pinnedFile(env);
      // المثبّت (كتاب مميز) بيفضل ظاهر، بس مش فوق أحدث كتاب: الجديد دايمًا أول واحد.
      if (pin) {
        const rest = local.filter(f => f && f.id !== pin.id);
        local = (rest.length ? [rest[0], pin].concat(rest.slice(1)) : [pin]).slice(0, Math.max(perPage, local.length + 1));
      }
    }
    // التكرار: بالـid دايماً (رخيص ومبينقصش عدد الصفحة)، وبالعنوان على الصفحة
    // الأولى بس — لو شيلنا عناصر من صفحة داخلية بيبقى فيه فراغ بين الصفحات
    // والـnext بيقول رقم أكبر من اللي ظهر.
    try { local = await filterDeleted(env, local); } catch (e) {}
    try { local = await filterDead(env, local); } catch (e) {}
    const byId = new Map();
    for (const it of local) if (it && !byId.has(Number(it.id))) byId.set(Number(it.id), it);
    local = [...byId.values()];
    if (q && off === 0) local = dedupeRows(local);
    local = await applyTitleFixes(env, local);
    // الكتب المحذوفة (/del) ممنوع تظهر أو تتحمّل: الفلترة على مسار العرض نفسه.
    try { local = await dropDeleted(env, local); } catch (e) {}
    // فلتر النسخ المكررة بيتطبق كمان على أي صف دخل من مسار تاني (الدمج الحيّ
    // أو fuzzy)، مش على مسار السنابشوت بس.
    try {
      const hid = await hiddenTable();
      if (hid.length) local = local.filter(x => !idHidden(hid, Number(x && x.id)));
    } catch (e) {}
    // مفيش كتاب جديد بلا غلاف يظهر للمستخدم
    try { local = await hideCoverless(env, local); } catch (e) {}
    // العدّاد لازم يتحسب بعد إزالة التكرار (اللي بيحصل فوق بعد حساب العدّاد)،
    // وإلا بيعدّ صفوف مش ظاهرة للمستخدم.
    if (counts && typeof counts === 'object' && !counts.capped && counts.all != null) {
      counts = { ...counts, all: Math.max(Number(counts.all) || 0, local.length) };
    }
    // الصفحة اللي رجعت أقل من المطلوب لازم الـnext بتاعها يبدأ بعد آخر عنصر
    // ظهر فعلاً، مش بعد حد الصفحة — وإلا بتضيع نتائج بين الصفحتين.
    // next = off + عدد العناصر اللي رجعت فعلًا للعميل. حسابه من موضع في الفهرس
    // كان بيتخطى صفوف ظهرت في صفحة اتقلّمت بعدين (dedupe)، فبتضيع نتايج.
    let nextOut = null;
    if (local.length && (hasMore || sr.next != null)) {
      // sr.next هو موضع آخر صف اتسلّم في قائمة المطابقات (من snapSearch)،
      // وهو الأدق. لو مش موجود نرجع لإزاحة بعدد اللي رجع فعلًا.
      nextOut = (sr.next != null) ? sr.next : (off + local.length);
    }
    const payload = { items: local.map(publicFile), hasMore, next: nextOut, counts, suggestions, external,
      query_used: usedQ !== q ? usedQ : undefined };
    if (ckey && local.length) {
      try { defer(ctx2, caches.default.put(ckey, new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json', 'cache-control': 'max-age=' + (sr.fuzzy ? 300 : 1800) } }))); } catch (e) {}
    }
    return json(payload);
  }

  // One file by id: the app's download history stores ids, so it resolves the
  // real title/author here instead of showing "ملف #<id>".
  if (path === '/api/file' && Number(url.searchParams.get('id')) >= NEW_BASE) {
    const fresh = recentById(Number(url.searchParams.get('id')));
    if (fresh) return json({ item: publicFile(Object.assign({ delivery: 'copy' }, fresh)) });
  }

  if (path === '/api/file') {
    // الكتالوج عام، بس مش مفتوح للسحب: حد لكل IP عشان محدش يمشي على ٦٠٠ ألف id.
    if (await bumpCounter('filemeta', request.headers.get('cf-connecting-ip') || '', 300)) {
      return json({ error: 'rate_limited', message: 'عدد كبير من الطلبات. انتظر دقيقة وجرّب تاني.' }, 429);
    }
    const fid = parseInt(url.searchParams.get('id') || '0', 10);
    if (!fid) return json({ error: 'bad id' }, 400);
    try {
      const row = await getFileById(env, fid);
      return json({ item: row ? publicFile(row) : null });
    } catch (e) { return json({ item: null }); }
  }

  // ---- audiobooks section (قبل المفضلة في التطبيق وفي البوت) ----
  if (path === '/api/audio') {
    const q = (url.searchParams.get('q') || '').slice(0, 80).trim();
    const off = Math.max(0, parseInt(url.searchParams.get('off') || '0', 10) || 0);
    const limit = Math.min(60, Math.max(1, parseInt(url.searchParams.get('limit') || '24', 10) || 24));
    const kvIdx = await kvAudioIndex(env);
    const extraBooks = (EXTRA_BOOKS || []).map(b => {
      const c = Object.assign({}, b);
      delete c.files;   // the list carries counts only; the book page carries the files
      return Object.assign(c, { cover: '/cover/' + b.id });
    });
    // Books the owner added from the bot live only in D1 (ch='owner'): the KV
    // index is a snapshot and cannot be rewritten inside the daily write
    // budget. One tiny bounded read keeps them visible in the app.
    let ownerBooks = [];
    try {
      const orows = await env.DB.prepare("SELECT * FROM audio_books WHERE ch = 'owner' ORDER BY first_msg DESC LIMIT 60").all();
      ownerBooks = (orows.results || []).map(publicAudioBook);
    } catch (e) { ownerBooks = []; }
    if (kvIdx) {
      let list = kvIdx.books;
      if (q) {
        const tq = String(q).trim(), nq = norm(q);
        const hit = (b) => String(b.title || '').includes(tq) || String(b.author || '').includes(tq) || String(b.title || '').includes(nq);
        list = list.filter(hit);
        ownerBooks = ownerBooks.filter(hit);
        const all = sortAudioBooks(extraBooks.concat(ownerBooks).concat(list));
        const page = all.slice(off, off + limit + 1);
        return json({ books: page.slice(0, limit).map(b => Object.assign({}, b, { cover: audioCoverUrl(b) })), hasMore: page.length > limit, total: null });
      }
      const all = sortAudioBooks(extraBooks.concat(ownerBooks).concat(list));
      const page = all.slice(off, off + limit + 1);
      return json({ books: page.slice(0, limit).map(b => Object.assign({}, b, { cover: audioCoverUrl(b) })), hasMore: page.length > limit, total: (kvIdx.total || list.length) + ownerBooks.length + extraBooks.length });
    }
    try {
      const { books, hasMore } = await audioBookList(env, q, off, limit);
      const sorted = sortAudioBooks(extraBooks.concat(books));
      return json({ books: sorted.map(b => Object.assign({}, b, { cover: b.cover || audioCoverUrl(b) })), hasMore, total: q ? null : await audioCount(env) });
    } catch (e) {
      snapNote();
      // فallback: نسخة ثابتة من فهرس الصوتيات مرفوعة مع السنابشوت، عشان القسم
      // مايقولش «بيتجهّز» لما D1 يخلص حده اليومي.
      try {
        const st = await snapGet('/audio.json');
        if (st && Array.isArray(st.books) && st.books.length) {
          let list = st.books;
          if (q) {
            const tq = String(q).trim(), nq = norm(q);
            list = list.filter(b => String(b.title || '').includes(tq) || String(b.author || '').includes(tq) || String(b.title || '').includes(nq));
          }
          const all = sortAudioBooks(extraBooks.concat(list));
          const page = all.slice(off, off + limit + 1);
          return json({ books: page.slice(0, limit).map(b => Object.assign({}, b, { cover: b.cover || audioCoverUrl(b) })), hasMore: page.length > limit, total: q ? null : (st.total || all.length), snapshot: true });
        }
      } catch (e2) {}
      return json({ books: [], hasMore: false, total: 0, error: 'db', message: 'مش قادر أحمل دلوقتي — حاول تاني بعد لحظة.' });
    }
  }

  if (path === '/api/audio/book') {
    const bid = parseInt(url.searchParams.get('id') || '0', 10);
    if (!bid) return json({ error: 'bad id' }, 400);
    const xb = extraBook(bid);
    if (xb) return json({ book: Object.assign(publicAudioBook(xb), { cover: '/cover/' + xb.id }), files: (xb.files || []).map(publicAudioFile) });
    const kb = await kvAudioBook(env, bid);
    if (kb) return json({ book: publicAudioBook(kb), files: (kb.files || []).map(publicAudioFile) });
    // A book the owner added from the bot is D1-only.
    try {
      const ob = await env.DB.prepare("SELECT * FROM audio_books WHERE id = ? AND ch = 'owner'").bind(bid).first();
      if (ob) {
        const ofs = await env.DB.prepare('SELECT * FROM audio_files WHERE book_id = ? ORDER BY ord, id').bind(bid).all();
        return json({ book: publicAudioBook(ob), files: (ofs.results || []).map(publicAudioFile) });
      }
    } catch (e) { snapNote(); }
    // With a KV index present the answer is authoritative: an id it does not
    // hold is a bad id, not a reason to fall through to D1.
    if (await kvAudioIndex(env)) return json({ error: 'not_found' }, 404);
    try {
      const r = await audioBookOne(env, bid);
      if (!r) return json({ error: 'not_found' }, 404);
      return json({ book: publicAudioBook(r.book), files: r.files.map(publicAudioFile) });
    } catch (e) { snapNote(); return json({ error: 'db' }, 500); }
  }

  // The download button on an audiobook file: the bot copies the full file from
  // the source channel into the user's chat, whatever its size.
  if (path === '/api/audio/send' && request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const user = await apiUser(env, request, body);
    if (!user) return json({ error: 'unauthorized' }, 401);
    const aid = parseInt(body.file_id, 10);
    if (!aid) return json({ error: 'bad file_id' }, 400);
    const bidIn = parseInt(body.book_id, 10) || 0;
    if (await bumpCounter('audiosend', user.id, 30)) {
      return json({ error: 'rate_limited', message: 'عدد كبير من الطلبات. انتظر شوية وجرّب تاني.' }, 429);
    }
    // A bundled book (audio_extra.js) is delivered like any other: a server-side
    // copy out of the storage channel.
    const xf = extraFile(aid);
    if (xf) {
      if (await bumpCounter('audiosend', user.id, 30)) {
        return json({ error: 'rate_limited', message: 'عدد كبير من الطلبات. انتظر دقيقة وجرّب تاني.' }, 429);
      }
      const rowX = Object.assign({}, xf.file, { ch: xf.file.ch || 'zad_audiobooks', msg: xf.file.store_msg });
      try {
        const r = await deliverAudio(env, settings, user.id, rowX);
        const copied = Boolean(r && r.ok && r.delivered && r.delivered !== 'link');
        return json({ ok: Boolean(r && r.ok), copied, how: (r && r.delivered) || '', link: publicAudioFile(rowX).link });
      } catch (e) { return json({ ok: false }); }
    }
    // لو العميل بعت الكتاب، الملف بيتحدد جوه الكتاب ده (الأرقام بتتكرر بين الكتب).
    let row = bidIn ? await audioFileInBook(env, bidIn, aid) : null;
    if (!row) row = await kvAudioFile(env, aid);
    if (!row && !(await kvAudioIndex(env))) {
      try { row = await env.DB.prepare('SELECT * FROM audio_files WHERE id = ?').bind(aid).first(); } catch (e) { row = null; }
    }
    if (!row) return json({ error: 'not_found' }, 404);
    try {
      const r = await deliverAudio(env, settings, user.id, row);
      const copied = Boolean(r && r.ok && r.delivered && r.delivered !== 'link');
      if (false) {   // منع التكرار اتشال بأمر المالك
        const mid = (r.result && r.result.message_id) || 0;
        const val = { msg: mid, at: Date.now() };
        if (r.fileId) val.file_id = r.fileId;
        try { await env.AUDIO_KV.put(sentKey, JSON.stringify(val), { expirationTtl: 604800 }); } catch (e) {}
      }
      return json({ ok: Boolean(r && r.ok), copied, how: (r && r.delivered) || '', link: publicAudioFile(row).link });
    } catch (e) { snapNote(); return json({ ok: false }); }
  }

  // The download button does two things: the browser saves the file (/d/<id>)
  // and the bot also drops the same file in the user's chat, so it stays in
  // Telegram. File only, no extra text message.
  if (path === '/api/send' && request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const user = await apiUser(env, request, body);
    if (!user) return json({ error: 'unauthorized' }, 401);
    const fid = parseInt(body.file_id, 10);
    if (!fid) return json({ error: 'bad file_id' }, 400);
    if (await delKvHas(env, fid)) return json({ error: 'not_found', message: 'الكتاب مش موجود دلوقتي.' }, 404);
    if (await bumpCounter('sendfile', user.id, 40)) {
      return json({ error: 'rate_limited', message: 'عدد كبير من الطلبات. انتظر شوية وجرّب تاني.' }, 429);
    }
    let row = null;
    const fresh = fid >= NEW_BASE ? recentById(fid) : null;
    if (fresh) {
      // A file that only exists as a channel post. The bot can copy it only if
      // it is a member of that channel; when it is not, the post link is what
      // the user can still open.
      const link = fresh.stored ? '' : 'https://t.me/' + fresh.channel + '/' + fresh.msg;
      const fromChat = String(fresh.channel).startsWith('-') ? String(fresh.channel)
        : (/^\d+$/.test(String(fresh.channel)) ? '-100' + String(fresh.channel) : '@' + fresh.channel);
      try {
        const r = await tg(env, 'copyMessage', { chat_id: user.id, from_chat_id: fromChat, message_id: fresh.msg });
        if (r && r.ok) return json({ ok: true, copied: true, link });
        return json({ ok: false, copied: false, link, message: 'الملف في قناته الأصلية — افتحه من الرابط.' });
      } catch (e) { return json({ ok: false, copied: false, link }); }
    }
    try { row = await getFileById(env, fid); } catch (e) { row = null; }
    // D1 واقعة؟ الكتاب موجود في السنابشوت الثابت (القناة + رقم الرسالة) — صفر D1.
    if (!row) { try { row = await snapGetFileById(fid); } catch (e) { row = null; } }
    if (!row) return json({ error: 'not_found' }, 404);
    try {
      const r = await deliverFile(env, settings, user.id, row);
      return json({ ok: Boolean(r && r.ok) });
    } catch (e) { snapNote(); return json({ ok: false }); }
  }

  // طلب تنزيل جوه الميني آب: بيرجع لينك موقّع، والمستخدم مبيخرجش من التطبيق.
  if (path === '/api/dl' && request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const user = await apiUser(env, request, body);
    if (!user) return json({ error: 'unauthorized' }, 401);
    const kind = String(body.kind || 'book');
    const fid = parseInt(body.file_id, 10);
    const bid = parseInt(body.book_id, 10);
    if (!fid) return json({ error: 'bad file_id' }, 400);
    if (kind !== 'audio' && (await delKvHas(env, fid))) return json({ error: 'not_found', message: 'الكتاب مش موجود دلوقتي.' }, 404);
    if (await bumpCounter('dl', user.id, 60)) {
      return json({ error: 'rate_limited', message: 'عدد كبير من الطلبات. انتظر شوية وجرّب تاني.' }, 429);
    }
    let row = null, key = '';
    if (kind === 'audio') {
      if (!bid) return json({ error: 'bad book_id' }, 400);
      try { row = await audioFileInBook(env, bid, fid); } catch (e) { row = null; }
      key = 'a' + bid + '_' + fid;
    } else {
      row = fid >= NEW_BASE ? recentById(fid) : null;
      if (!row) { try { row = await getFileById(env, fid); } catch (e) { row = null; } }
      key = 'b' + fid;
    }
    if (!row) return json({ error: 'not_found' }, 404);
    const size = Number(row.size_bytes || 0);
    if (size > 20 * 1024 * 1024) return json({ error: 'too_big', size, message: 'الملف أكبر من ٢٠ ميجا — هيتبعت في المحادثة.' });
    const exp = Math.floor(Date.now() / 1000) + 900;
    const sig = await hmacSign(env, key + ':' + user.id + ':' + exp);
    const ext = String(row.ext || (kind === 'audio' ? 'mp3' : 'pdf')).toLowerCase();
    let name = String(row.file_name || row.title || ('file-' + key)).replace(/[\\/\r\n"]/g, ' ').trim().slice(0, 120);
    if (!/\.[A-Za-z0-9]{1,5}$/.test(name)) name += '.' + ext;
    return json({ url: '/f/' + key + '?u=' + user.id + '&e=' + exp + '&s=' + sig, name, size });
  }

  // تحميل عام (من غير initData): المتصفح العادي بياخد لينك مباشر للملف.
  // الكتالوج عام أصلًا، بس محمي بحد لكل IP عشان محدش يمشي على ٦٠٠ ألف id.
  if (path === '/api/dlpub' && (request.method === 'GET' || request.method === 'POST')) {
    const ip = request.headers.get('cf-connecting-ip') || '';
    if (await bumpCounter('dlpub', ip, 20)) {
      return json({ error: 'rate_limited', message: 'عدد كبير من الطلبات. انتظر دقيقة وجرّب تاني.' }, 429);
    }
    const q = new URL(request.url).searchParams;
    let body = {};
    if (request.method === 'POST') body = await request.json().catch(() => ({}));
    const fid = parseInt(body.file_id || q.get('id') || '0', 10);
    const kind = String(body.kind || q.get('kind') || 'book');
    const bid = parseInt(body.book_id || q.get('book_id') || '0', 10);
    if (!fid) return json({ error: 'bad id' }, 400);
    if (kind !== 'audio' && (await delKvHas(env, fid))) return json({ error: 'not_found', message: 'الكتاب مش موجود دلوقتي.' }, 404);
    let row = null, key = '';
    if (kind === 'audio') {
      if (!bid) return json({ error: 'bad book_id' }, 400);
      try { row = await audioFileInBook(env, bid, fid); } catch (e) { row = null; }
      key = 'a' + bid + '_' + fid;
    } else {
      // صفر D1: الكتاب بيتقرأ من السنابشوت الثابت (file_id + القناة + رقم الرسالة).
      row = fid >= NEW_BASE ? recentById(fid) : null;
      if (!row) { try { row = await snapGetFileById(fid); } catch (e) { row = null; } }
      if (!row || !row.file_id) { try { row = row || await getFileById(env, fid); } catch (e) {} }
      key = 'b' + fid;
    }
    if (!row) return json({ error: 'not_found', message: 'الكتاب مش موجود دلوقتي.' }, 404);
    const size = Number(row.size_bytes || 0);
    const tgLink = 'https://t.me/ISLAMIC_BOOKS_LIBRbot?start=' + (kind === 'audio' ? ('adl_' + bid + '_' + fid) : ('dl_' + fid));
    // الكتاب متخزّن كبوست في قناته (مفيش file_id في السنابشوت): التحميل المباشر
    // مش ممكن، والبوت هو اللي بيبعت الملف — نرجّع لينكات البوت والقناة.
    if (!row.file_id) {
      const mir = await mirroredFileId(fid);
      if (mir) row = Object.assign({}, row, { file_id: mir });
    }
    if (!row.file_id) {
      const post = postLink(row.channel, row.msg || row.message_id);
      return json({ error: 'no_file', telegram: tgLink, post, message: 'الملف في قناته الأصلية — البوت بيبعته في المحادثة.' });
    }
    if (size > 20 * 1024 * 1024) return json({ error: 'too_big', size, telegram: tgLink, message: 'الملف أكبر من ٢٠ ميجا — التحميل المباشر مش متاح، افتحه من تليجرام.' });
    const exp = Math.floor(Date.now() / 1000) + 900;
    const sig = await hmacSign(env, key + ':0:' + exp);
    const ext = String(row.ext || (kind === 'audio' ? 'mp3' : 'pdf')).toLowerCase();
    let name = String(row.file_name || row.title || ('file-' + key)).replace(/[\\/\r\n"|<>:*?]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!/\.[A-Za-z0-9]{1,5}$/.test(name)) name += '.' + ext;
    return json({ url: '/f/' + key + '?u=0&e=' + exp + '&s=' + sig, name, size });
  }

  // مشاركة من جوه الميني آب: رسالة جاهزة بتفتح شيت المشاركة فوق التطبيق.
  if (path === '/api/share-prep' && request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const user = await apiUser(env, request, body);
    if (!user) return json({ error: 'unauthorized' }, 401);
    const kind = String(body.kind || 'book');
    const id = parseInt(body.file_id || body.book_id, 10);
    if (!id) return json({ error: 'bad id' }, 400);
    const fileId = parseInt(body.part_id || 0, 10);
    let title = String(body.title || '').slice(0, 90);
    if (!title) {
      try {
        if (kind === 'audio') {
          const b = extraBook(id) || (await kvAudioBook(env, id));
          title = (b && b.title) || 'كتاب صوتي';
        } else {
          const f = await getFileById(env, id);
          title = (f && (f.title || f.file_name)) || 'كتاب';
        }
      } catch (e) { title = 'من المكتبة الإسلامية'; }
    }
    const param = kind === 'audio'
      ? 'adl_' + (fileId ? id + '_' + fileId : id)
      : 'book_' + id;
    const link = 'https://t.me/ISLAMIC_BOOKS_LIBRbot?start=' + param;
    const text = (kind === 'audio' ? '🎧 ' : '📕 ') + title + '\n\nمن المكتبة الإسلامية الشاملة 📚';
    const r = await tg(env, 'savePreparedInlineMessage', {
      user_id: user.id,
      result: {
        type: 'article',
        id: kind + '_' + id + '_' + (fileId || 0),
        title: title.slice(0, 60),
        description: 'المكتبة الإسلامية الشاملة',
        input_message_content: { message_text: text },
        reply_markup: { inline_keyboard: [[{ text: kind === 'audio' ? '🎧 افتح الكتاب الصوتي' : '📥 افتح الكتاب', url: link }]] },
      },
      allow_user_chats: true,
      allow_group_chats: true,
      allow_channel_chats: true,
      allow_bot_chats: true,
    });
    if (r && r.ok && r.result && r.result.id) return json({ id: r.result.id, expires: r.result.expiration_date });
    return json({ error: 'prep_failed', message: (r && r.description) || 'تعذّرت المشاركة، جرّب تاني.' });
  }

  if (path === '/api/me') {
    const user = await apiUser(env, request);
    if (!user) return json({ error: 'unauthorized' }, 401);
    try { await trackUser(env, user); } catch (e) { snapNote(); }
    defer(ctx2, miniStart(env, user));
    let admin = false;
    try { admin = await isAdmin(env, settings, user.id); } catch (e) { snapNote(); }
    return json({ user_id: user.id, is_admin: admin, is_owner: isOwner(env, user.id) });
  }

  if (path === '/api/fav' && request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const user = await apiUser(env, request, body);
    if (!user) return json({ error: 'unauthorized' }, 401);
    const fid = parseInt(body.file_id, 10);
    if (!fid) return json({ error: 'bad file_id' }, 400);
    if (await bumpCounter('fav', user.id, 60)) {
      return json({ error: 'rate_limited', message: 'عدد كبير من الطلبات. انتظر دقيقة وجرّب تاني.' }, 429);
    }
    let st = await favState(env, user.id);
    if (st.state === 'unknown') {
      // The old list cannot be read (D1 quota). Record this tap on its own:
      // nothing is overwritten, and the old list is merged in later.
      let obj = null;
      try { const row = await getFileById(env, fid); if (row) obj = publicFile(row); } catch (e) { obj = null; }
      // Books added to the bundle after the snapshot live only in RECENT_FILES:
      // without this lookup a favourite of a new book is saved as a bare id and
      // shows up in the list with no title.
      if (!obj && fid >= NEW_BASE) { const fresh = recentById(fid); if (fresh) obj = publicFile(Object.assign({ delivery: 'copy' }, fresh)); }
      if (!obj) obj = { id: fid };
      obj.at = Date.now();
      if (body.on) await favAddOne(env, user.id, obj);
      else await favDelOne(env, user.id, fid);
      return json({ ok: true, storage: 'do', pending_merge: true });
    }
    let list = st.items;
    if (body.on) {
      if (!list.some(x => x && x.id === fid)) {
        let obj = null;
        try { const row = await getFileById(env, fid); if (row) obj = publicFile(row); } catch (e) { obj = null; }
        if (!obj && fid >= NEW_BASE) { const fresh = recentById(fid); if (fresh) obj = publicFile(Object.assign({ delivery: 'copy' }, fresh)); }
        if (!obj) obj = { id: fid };
        obj.at = Date.now();
        list.unshift(obj);
      }
    } else {
      list = list.filter(x => !x || x.id !== fid);
    }
    const where = await favSave(env, user.id, list);
    if (where) return json({ ok: true, count: list.length, storage: where });
    // KV refused (quota or outage): keep the old path working instead of losing the tap.
    try {
      if (body.on) {
        await env.DB.prepare('INSERT OR IGNORE INTO favorites(user_id, file_id) VALUES(?,?)').bind(user.id, fid).run();
      } else {
        await env.DB.prepare('DELETE FROM favorites WHERE user_id = ? AND file_id = ?').bind(user.id, fid).run();
      }
      return json({ ok: true, storage: 'd1' });
    } catch (e) { snapNote(); return dbDown(); }
  }

  // Ops on the favourites store, for the owner's maintenance only.
  if (path === '/api/favdebug') {
    // تشخيص المفضّلة للمالك بس: POST + initData موقّع + عمليات محدودة + أثر.
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    const _fu = await apiUser(env, request).catch(() => null);
    if (!_fu || String(_fu.id) !== String(env.OWNER_ID)) return json({ error: 'nope' }, 403);
    const ALLOWED = ['load', 'save', 'add', 'del', 'merge'];
    let body = {};
    try { body = await request.json(); } catch (e) { body = {}; }
    const op = String(body.op || url.searchParams.get('op') || 'load');
    if (!ALLOWED.includes(op)) return json({ error: 'bad_op', allowed: ALLOWED }, 400);
    const uid = String(body.uid || url.searchParams.get('uid') || env.OWNER_ID);
    const out = await favDo(env, { op, uid, id: Number(body.id || url.searchParams.get('id') || 0), list: [], item: null });
    try { console.log(JSON.stringify({ ev: 'favdebug', by: String(_fu.id), op, uid, at: Math.floor(Date.now() / 1000) })); } catch (e) {}
    return json({ op, uid, out });
  }

  if (path === '/api/favs') {
    const user = await apiUser(env, request);
    if (!user) return json({ error: 'unauthorized' }, 401);
    let st = await favState(env, user.id);
    let list = st.items;
    if (st.state === 'unknown') {
      const merged = await favTryMerge(env, user.id);
      if (merged) list = merged; else return json({ items: list || [], unavailable: true });
    }
    // Entries saved while D1 was down carry only an id; fill them in from the
    // snapshot when it can answer, without a D1 read.
    // تعبئة العناصر الناقصة باستعلام واحد لكل ٤٠ id بدل استعلام لكل عنصر،
    // وأي id ماوصلش من الدفعة بيرجع لمسار السنابشوت المفرد.
    const missing = list.filter(it => it && it.id && !it.title).map(it => Number(it.id)).filter(Boolean);
    if (missing.length) {
      const got = new Map();
      for (let i = 0; i < missing.length; i += 40) {
        const chunk = missing.slice(i, i + 40);
        try {
          const r = await withTimeout(env.DB.prepare(
            'SELECT * FROM files WHERE id IN (' + chunk.map(() => '?').join(',') + ')').bind(...chunk).all(), 2500);
          for (const row of (r.results || [])) got.set(Number(row.id), row);
        } catch (e) { snapNote(); }
      }
      let filled = false;
      for (const it of list) {
        if (it && it.id && !it.title) {
          const row = got.get(Number(it.id));
          if (row) { Object.assign(it, publicFile(row), { at: it.at }); filled = true; }
          else {
            try { const r2 = await getFileById(env, it.id); if (r2) { Object.assign(it, publicFile(r2), { at: it.at }); filled = true; } } catch (e) {}
          }
        }
      }
      if (filled) { try { await favSave(env, user.id, list); } catch (e) {} }
    }
    return json({ items: list.filter(Boolean) });
  }

  // ---- admin ----
  if (path.startsWith('/api/admin/')) {
    const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};
    const user = await apiUser(env, request, body);
    if (!user) return json({ error: 'unauthorized' }, 401);
    if (!(await isAdmin(env, settings, user.id))) return json({ error: 'forbidden' }, 403);

    if (path === '/api/admin/overview') {
      const now = Date.now();
      if (overviewCache.s && now - overviewCache.at < 60000) return json(overviewCache.s);
      const overviewFallback = async () => {
        // D1 down: answer from the snapshot + gate fallback chain, flag it.
        let meta = {};
        try { meta = await snapMeta(); } catch (e2) {}
        let forcedNames = [];
        try { forcedNames = await forcedList(env); } catch (e2) {}
        return {
          files: meta.files || 0, users: 0, users_today: 0, active_today: 0,
          searches_total: 0, searches_today: 0, searches_no_result: 0,
          channels: [], forced: forcedNames.map(u => ({ username: u, active: 1 })),
          pending: 0, settings, db_down: true, notice: ADMIN_DB_NOTICE,
        };
      };
      if (snapOn && !snapMaybeProbe()) {
        const p = await overviewFallback();
        overviewCache = { at: now, s: p };
        return json(p);
      }
      try {
        // One parallel bounded batch: 9 sequential unbounded COUNTs used to
        // take seconds each on a slow or capped DB.
        const one = (sql) => withTimeout(env.DB.prepare(sql).first(), 1500);
        const [files, users, usersToday, activeToday, searchesTotal, chans, forced, pend] = await Promise.all([
          withTimeout(d1FilesCount(env).then(c => ({ c })), 1500),
          one('SELECT COUNT(*) AS c FROM users'),
          one("SELECT COUNT(*) AS c FROM users WHERE first_seen >= unixepoch('now','start of day')"),
          one("SELECT COUNT(*) AS c FROM users WHERE last_seen >= unixepoch('now','start of day')"),
          one('SELECT COUNT(*) AS c FROM searches'),
          withTimeout(env.DB.prepare('SELECT * FROM channels ORDER BY added_at DESC').all(), 1500),
          withTimeout(env.DB.prepare('SELECT * FROM forced_channels ORDER BY username').all(), 1500),
          withPendingTable(env, () => env.DB.prepare("SELECT COUNT(*) AS c FROM pending_files WHERE status = 'pending'").first())
            .catch(() => ({ c: 0 })),
        ]);
        const ss = (await searchStatsRow(env)) || {};
        const sameDay = ss.day === utcDay();
        const p = {
          files: files.c || 0, users: users.c || 0,
          users_today: usersToday.c || 0, active_today: activeToday.c || 0,
          searches_total: (searchesTotal.c || 0) + (ss.n || 0),
          searches_today: sameDay ? (ss.n || 0) : 0,
          searches_no_result: ss.zero || 0,
          write_budget: { used: await writeUsed(env), cap: D1_WRITE_CAP, limit: WRITE_BUDGET },
          pending: (pend && pend.c) || 0,
          channels: chans.results || [], forced: forced.results || [], settings,
        };
        snapRecovered();
        // The stored channel counters drifted to zero; recompute them from the
        // files table so the panel shows real per-channel totals and the newest
        // message id instead of 0.
        try {
          const gres = await kvCached(env, 'admin:chan', 21600, async () => {
            const g0 = await withTimeout(env.DB.prepare(
              "SELECT channel, COUNT(*) AS total, MAX(message_id) AS last_msg FROM files WHERE channel != '' GROUP BY channel"
            ).all(), 8000);
            return (g0 && g0.results) || [];
          });
          const m = new Map();
          for (const x of (gres || [])) m.set(String(x.channel || '').toLowerCase(), x);
          for (const c of (p.channels || [])) {
            const k = m.get(String(c.username || '').toLowerCase());
            if (k) { c.file_count = Number(k.total) || 0; c.last_message_id = Number(k.last_msg) || 0; }
          }
        } catch (e) {}
        overviewCache = { at: now, s: p };
        return json(p);
      } catch (e) {
        snapNote();
        const p = await overviewFallback();
        overviewCache = { at: now, s: p };
        return json(p);
      }
    }

    // Proof that the daily sync really ran: when it last wrote, and what came
    // in over the past 24 hours per channel. Reads D1 directly so it cannot be
    // faked by the snapshot.
    if (path === '/api/admin/sync-stats') {
      const now = Date.now();
      if (syncStatsCache.v && now - syncStatsCache.at < 300000) return json(syncStatsCache.v);
      const since = Math.floor(now / 1000) - 86400;
      let rows = [];
      try {
        const cached = await kvCached(env, 'admin:sync', 1800, async () => {
          const r = await withTimeout(env.DB.prepare(
            `SELECT channel, COUNT(*) AS total, MAX(message_id) AS last_msg,
                    SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS added_24h
               FROM files WHERE channel != '' GROUP BY channel`
          ).bind(Math.floor(Date.now() / 1000) - 86400).all(), 8000);
          return (r && r.results) || [];
        });
        rows = cached || [];
      } catch (e) { snapNote(); return dbDown(); }
      let lastSync = 0;
      try { lastSync = Number(settings['sync:last'] || 0) || 0; } catch (e) { lastSync = 0; }
      // Fall back to the newest row in the catalog: it answers "when did a book
      // last actually enter" even before the first marked sync.
      // MAX(created_at) كان بيقرا الجدول كله؛ أحدث كتاب معروف من ملف الأحدث.
      let lastRow = 0;
      try {
        const lj = await snapGet('/latest.json').catch(() => null);
        const it0 = lj && Array.isArray(lj.items) ? lj.items[0] : null;
        lastRow = Number(it0 && it0[11]) || 0;
      } catch (e) { lastRow = 0; }
      if (lastRow > lastSync) lastSync = lastRow;
      const out = {
        last_sync_at: lastSync,
        last_sync_iso: lastSync ? new Date(lastSync * 1000).toISOString() : '',
        added_24h: rows.reduce((s, x) => s + (Number(x.added_24h) || 0), 0),
        channels: rows
          .map(x => ({ channel: x.channel, total: Number(x.total) || 0, last_message_id: Number(x.last_msg) || 0, added_24h: Number(x.added_24h) || 0 }))
          .sort((a, b) => b.added_24h - a.added_24h),
      };
      syncStatsCache = { at: now, v: out };
      return json(out);
    }

    // Latest catalog rows with their real timestamps: the panel's "latest" list
    // is ordered by id, which does not match when a book was actually added.
    if (path === '/api/admin/recent') {
      const n = Math.min(parseInt(url.searchParams.get('n') || '20', 10) || 20, 100);
      const ids = String(url.searchParams.get('ids') || '').split(',').map(x => parseInt(x, 10)).filter(Boolean);
      try {
        let rows;
        if (ids.length) {
          const qs = ids.map(() => '?').join(',');
          rows = await env.DB.prepare(`SELECT id, title, channel, message_id, created_at, ext, size_bytes FROM files WHERE id IN (${qs})`).bind(...ids).all();
        } else {
          rows = await env.DB.prepare('SELECT id, title, channel, message_id, created_at, ext, size_bytes FROM files ORDER BY created_at DESC LIMIT ?').bind(n).all();
        }
        const out = (rows.results || []).map(r => ({ ...r, at_iso: r.created_at ? new Date(r.created_at * 1000).toISOString() : '' }));
        return json({ count: out.length, items: out });
      } catch (e) { return dbDown(); }
    }

    // تصحيح عنوان كتاب (أو دفعة): الأدمن يبعت {id, title} أو {items:[{id,title}]}
    if (path === '/api/admin/retitle') {
      const qid = Number(url.searchParams.get('id') || 0);
      const qtitle = String(url.searchParams.get('title') || '');
      const src = (request.method === 'POST' && body && Object.keys(body).length) ? body : { id: qid, title: qtitle };
      const list = Array.isArray(src.items) ? src.items : (src.id ? [{ id: src.id, title: src.title }] : []);
      if (!list.length) return json({ error: 'bad request' }, 400);
      let n = 0;
      for (const it of list.slice(0, 200)) {
        const id = Number(it.id) || 0;
        const t = String(it.title || '').trim().slice(0, 300);
        if (!id || t.length < 2) continue;
        try {
          const r = await env.DB.prepare('UPDATE files SET title = ?, title_norm = ? WHERE id = ?').bind(t, norm(t), id).run();
          // السنابشوت مش بيتحدث بالـUPDATE، فالتصحيح بيتخزن كمان في title_fixes
          await env.DB.prepare('CREATE TABLE IF NOT EXISTS title_fixes(id INTEGER PRIMARY KEY, title TEXT NOT NULL, at INTEGER)').run();
          await env.DB.prepare('INSERT INTO title_fixes(id, title, at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET title = excluded.title, at = excluded.at')
            .bind(id, t, Math.floor(Date.now() / 1000)).run();
          // فهرس FTS بيتحدث بالـINSERT بس، فالتعديل لازم يحدّث صف الفهرس كمان
          // جدول FTS محتواه خارجي (content=''): الحذف العادي بيرمي، والكتابة
          // المباشرة بالـrowid هي الطريقة الصح. بنجرّب الاتنين كل واحد لوحده.
          try { await env.DB.prepare("INSERT INTO files_fts(files_fts, rowid, title_norm, author_norm) SELECT 'delete', id, title_norm, author_norm FROM files WHERE id = ?").bind(id).run(); } catch (e) {}
          try { await env.DB.prepare('INSERT INTO files_fts(rowid, title_norm, author_norm) SELECT id, title_norm, author_norm FROM files WHERE id = ?').bind(id).run(); } catch (e) {}
          titleFixCache = { at: 0, map: new Map() };
          if (r && r.meta && r.meta.changes > 0) n++;
        } catch (e) {}
      }
      return json({ ok: true, updated: n });
    }

    if (path === '/api/admin/users') {
      if (snapOn && !snapMaybeProbe()) return json({ users: [], db_down: true, notice: ADMIN_DB_NOTICE });
      try {
        const rows = await env.DB.prepare(
          'SELECT user_id, first_name, username, is_admin, blocked, first_seen, last_seen FROM users ORDER BY last_seen DESC LIMIT 100'
        ).all();
        return json({ users: rows.results || [] });
      } catch (e) { snapNote(); return json({ users: [], db_down: true, notice: ADMIN_DB_NOTICE }); }
    }

    // Review queue for user-submitted books. Nothing here is in the public
    // index: approve copies it into files (delivery=file_id), reject drops it.
    if (path === '/api/admin/pending') {
      if (request.method === 'GET') {
        if (snapOn && !snapMaybeProbe()) return json({ items: [], db_down: true, notice: ADMIN_DB_NOTICE });
        try {
          const rows = await withPendingTable(env, () => env.DB.prepare(
            "SELECT id, user_id, user_name, title, file_name, ext, size_bytes, created_at FROM pending_files WHERE status = 'pending' ORDER BY id DESC LIMIT 100"
          ).all());
          return json({ items: rows.results || [] });
        } catch (e) { snapNote(); return json({ items: [], db_down: true, notice: ADMIN_DB_NOTICE }); }
      }
      const pid = parseInt(body.id, 10);
      const action = String(body.action || '');
      if (!pid || (action !== 'approve' && action !== 'reject')) return json({ error: 'bad request' }, 400);
      try {
        const row = await withPendingTable(env, () => env.DB.prepare(
          "SELECT * FROM pending_files WHERE id = ? AND status = 'pending'"
        ).bind(pid).first());
        if (!row) return json({ error: 'not_found', message: 'الطلب غير موجود أو تمت معالجته.' }, 404);
        const shown = String(row.title || '').replace(/\.[A-Za-z0-9]{1,5}$/, '');
        if (action === 'approve') {
          if (!row.file_id) return json({ error: 'no_file' }, 400);
          await upsertFile(env, {
            title: row.title, file_name: row.file_name || '', author: row.author || '',
            ext: row.ext || '', size_bytes: Number(row.size_bytes) || 0,
            channel: '', message_id: 0, link: '', file_id: row.file_id, delivery: 'file_id',
          });
        }
        await env.DB.prepare(
          "UPDATE pending_files SET status = ?, decided_at = unixepoch(), decided_by = ? WHERE id = ?"
        ).bind(action === 'approve' ? 'approved' : 'rejected', user.id, pid).run();
        if (row.user_id) {
          try {
            await tg(env, 'sendMessage', {
              chat_id: row.user_id,
              text: action === 'approve'
                ? `✅ تمت الموافقة على كتابك «${shown}». بقى في المكتبة، ابحث عنه باسمه.`
                : `❌ لم يُقبل كتابك «${shown}» للمكتبة. شكرًا لمساهمتك.`,
            });
          } catch (e) {}
        }
        return json({ ok: true });
      } catch (e) { snapNote(); return dbDown(); }
    }

    if (path === '/api/admin/searches') {
      const limit = Math.min(parseInt(url.searchParams.get('limit') || '100', 10) || 100, 300);
      if (snapOn && !snapMaybeProbe()) return json({ searches: [], db_down: true, notice: ADMIN_DB_NOTICE });
      try {
        const rows = await env.DB.prepare(
          'SELECT user_id, q, results, created_at FROM searches ORDER BY id DESC LIMIT ?'
        ).bind(limit).all();
        return json({ searches: rows.results || [] });
      } catch (e) { snapNote(); return json({ searches: [], db_down: true, notice: ADMIN_DB_NOTICE }); }
    }

    if (path === '/api/admin/channel' && request.method === 'POST') {
      const uname = String(body.username || '').replace(/^@/, '').replace(/^https:\/\/t\.me\//, '').split('/')[0].toLowerCase().trim();
      if (!/^[a-z0-9_]{3,32}$/.test(uname)) return json({ error: 'bad username' }, 400);
      try {
        if (body.action === 'remove') {
          await env.DB.prepare('DELETE FROM channels WHERE username = ?').bind(uname).run();
        } else {
          await env.DB.prepare(
            `INSERT INTO channels(username, bot_member) VALUES(?, ?)
             ON CONFLICT(username) DO UPDATE SET active = 1, bot_member = MAX(channels.bot_member, excluded.bot_member)`
          ).bind(uname, body.bot_member ? 1 : 0).run();
        }
        return json({ ok: true });
      } catch (e) { snapNote(); return dbDown(); }
    }

    if (path === '/api/admin/channel-toggle' && request.method === 'POST') {
      try {
        await env.DB.prepare('UPDATE channels SET active = ? WHERE username = ?')
          .bind(body.active ? 1 : 0, String(body.username || '').toLowerCase()).run();
        return json({ ok: true });
      } catch (e) { snapNote(); return dbDown(); }
    }

    if (path === '/api/admin/forced' && request.method === 'POST') {
      forcedCache.at = 0;
      const uname = String(body.username || '').replace(/^@/, '').toLowerCase().trim();
      if (!uname) return json({ error: 'bad username' }, 400);
      try {
        if (body.action === 'remove') {
          await env.DB.prepare('DELETE FROM forced_channels WHERE username = ?').bind(uname).run();
        } else {
          await env.DB.prepare(
            'INSERT INTO forced_channels(username, active) VALUES(?, 1) ON CONFLICT(username) DO UPDATE SET active = 1'
          ).bind(uname).run();
        }
        return json({ ok: true });
      } catch (e) { snapNote(); return dbDown(); }
    }

    if (path === '/api/admin/forced-toggle' && request.method === 'POST') {
      forcedCache.at = 0;
      try {
        await env.DB.prepare('UPDATE forced_channels SET active = ? WHERE username = ?')
          .bind(body.active ? 1 : 0, String(body.username || '').toLowerCase()).run();
        return json({ ok: true });
      } catch (e) { snapNote(); return dbDown(); }
    }

    // ---- owner only: manage admins ----
    if (path === '/api/admin/admins') {
      if (!isOwner(env, user.id)) return json({ error: 'owner only' }, 403);
      if (snapOn && !snapMaybeProbe()) return json({ admins: [], owner_id: env.OWNER_ID || '', db_down: true, notice: ADMIN_DB_NOTICE });
      try {
        const rows = await env.DB.prepare(
          "SELECT user_id, first_name, username, first_seen FROM users WHERE is_admin = 1 ORDER BY first_seen"
        ).all();
        return json({ admins: rows.results || [], owner_id: env.OWNER_ID || '' });
      } catch (e) { snapNote(); return json({ admins: [], owner_id: env.OWNER_ID || '', db_down: true, notice: ADMIN_DB_NOTICE }); }
    }

    if (path === '/api/admin/admin' && request.method === 'POST') {
      if (!isOwner(env, user.id)) return json({ error: 'owner only' }, 403);
      const who = String(body.user || '').trim();
      if (!who) return json({ error: 'missing user' }, 400);
      let target = null;
      try {
      if (/^\d{5,15}$/.test(who)) {
        target = await env.DB.prepare('SELECT * FROM users WHERE user_id = ?').bind(parseInt(who, 10)).first();
        if (!target && body.action === 'add') {
          await env.DB.prepare('INSERT OR IGNORE INTO users(user_id) VALUES(?)').bind(parseInt(who, 10)).run();
          target = { user_id: parseInt(who, 10) };
        }
      } else {
        const uname = who.replace(/^@/, '').toLowerCase();
        target = await env.DB.prepare('SELECT * FROM users WHERE lower(username) = ?').bind(uname).first();
      }
      } catch (e) { snapNote(); return dbDown(); }
      if (!target) return json({ error: 'user_not_found', message: 'لم يبدأ هذا المستخدم البوت بعد. اطلب منه فتح البوت وإرسال /start أولًا.' }, 404);
      if (String(target.user_id) === String(env.OWNER_ID)) return json({ error: 'cannot_change_owner' }, 400);
      try {
        await env.DB.prepare('UPDATE users SET is_admin = ? WHERE user_id = ?')
          .bind(body.action === 'remove' ? 0 : 1, target.user_id).run();
        // الإزالة لازم تشيله من admin_ids كمان: isAdmin بيقرا القائمة دي، فمن
        // غير كده المشرف المشيل بيفضل مشرف.
        const ids = (settings.admin_ids || '').split(',').map(x => x.trim()).filter(Boolean);
        const sid = String(target.user_id);
        const nextIds = body.action === 'remove' ? ids.filter(x => x !== sid) : (ids.includes(sid) ? ids : ids.concat(sid));
        if (nextIds.join(',') !== ids.join(',')) {
          try { await setSetting(env, 'admin_ids', nextIds.join(',')); } catch (e2) { snapNote(); }
        }
        return json({ ok: true, user_id: target.user_id });
      } catch (e) { snapNote(); return dbDown(); }
    }

    if (path === '/api/admin/blocked') {
      try {
        const cur = blockedList(await getSettings(env));
        if (request.method !== 'POST') return json({ words: cur });
        const w = String(body.word || '').replace(/\s+/g, ' ').trim().slice(0, 60);
        let next = cur;
        if (body.action === 'add') {
          if (!w) return json({ error: 'empty', message: 'اكتب الكلمة أولًا' }, 400);
          if (!cur.some(x => norm(x) === norm(w))) next = cur.concat([w]).slice(0, 500);
        } else if (body.action === 'remove') {
          next = cur.filter(x => norm(x) !== norm(w));
        } else return json({ error: 'bad action' }, 400);
        await setSetting(env, 'blocked_words', next.join('\n'));
        await policyCachePut(next.join('\n'));
        overviewCache = { at: 0, s: null };
        return json({ ok: true, words: next });
      } catch (e) { snapNote(); return dbDown(); }
    }

    if (path === '/api/admin/settings' && request.method === 'POST') {
      const allowed = ['welcome_on', 'per_page', 'protect_content', 'notify_new'];
      try {
        for (const k of allowed) {
          if (body[k] !== undefined) await setSetting(env, k, String(body[k]));
        }
        return json({ ok: true });
      } catch (e) { snapNote(); return dbDown(); }
    }

    if (path === '/api/admin/broadcast' && request.method === 'POST') {
      if (body.action === 'preview') {
        try {
          const c = await env.DB.prepare('SELECT COUNT(*) AS c FROM users WHERE blocked = 0').first();
          return json({ ok: true, users: c.c || 0 });
        } catch (e) { snapNote(); return dbDown(); }
      }
      const txt = String(body.text || '').trim();
      if (!txt) return json({ error: 'empty text' }, 400);
      if (body.test) {
        const tr = await tg(env, 'sendMessage', { chat_id: Number(env.OWNER_ID), text: txt });
        return json({ ok: true, test: true, delivered: Boolean(tr && tr.ok !== false && (tr.message_id || (tr.result && tr.result.message_id))) });
      }
      try {
        const r = await env.DB.prepare(
          "INSERT INTO broadcasts(admin_id, kind, text, status) VALUES(?, 'text', ?, 'pending')"
        ).bind(user.id, txt).run();
        return json({ ok: true, id: r.meta.last_row_id });
      } catch (e) { snapNote(); return dbDown(); }
    }

    if (path === '/api/admin/broadcasts') {
      if (snapOn && !snapMaybeProbe()) return json({ broadcasts: [], db_down: true, notice: ADMIN_DB_NOTICE });
      try {
        const rows = await env.DB.prepare(
          'SELECT id, kind, text, status, sent, failed, blocked, created_at FROM broadcasts ORDER BY id DESC LIMIT 10'
        ).all();
        return json({ broadcasts: rows.results || [] });
      } catch (e) { snapNote(); return json({ broadcasts: [], db_down: true, notice: ADMIN_DB_NOTICE }); }
    }

    return json({ error: 'not found' }, 404);
  }

  return json({ error: 'not found' }, 404);
}


// Files posted in the source channels after the static snapshot was built.
// They travel in the bundle because the snapshot on Pages is frozen and reading
// them back out of D1 spends a daily row budget that can already be gone.
function recentFile(i) {
  const r = RECENT_FILES[i];
  if (!r) return null;
  return {
    id: NEW_BASE + i, title: r.t, file_name: r.f || r.t, author: '', ext: r.e,
    is_audio: isAudioExt(r.e), size_bytes: r.s, size: fmtSize(r.s),
    channel: r.c, link: r.st ? '' : 'https://t.me/' + r.c + '/' + r.m, deliverable: true, delivery: 'copy', bot: null,
  };
}

function recentById(id) {
  const i = Number(id) - NEW_BASE;
  if (!(i >= 0 && i < RECENT_FILES.length)) return null;
  const r = RECENT_FILES[i];
  if (!r) return null;
  // A copied book lives in our own storage channel: the bot can serve it by id.
  if (r.st) return { id: Number(id), channel: '-100' + r.sc, msg: r.st, title: r.t, file_name: r.f, ext: r.e, size_bytes: r.s, stored: true };
  return { id: Number(id), channel: r.c, msg: r.m, title: r.t, file_name: r.f, ext: r.e, size_bytes: r.s };
}

function recentMatches(q, ext, perPage) {
  // Newest first: the bundle is appended in discovery order, so the last entry
  // is the freshest book. Sorting by date is what makes a book added a minute
  // ago sit directly under the pinned one instead of at the bottom of 1800.
  const hits = [];
  const nq = q ? norm(q) : '';
  const qw = nq ? nq.split(/\s+/).filter(w => w.length > 1) : [];
  for (let i = 0; i < RECENT_FILES.length; i++) {
    const r = RECENT_FILES[i];
    if (!r) continue;
    if (ext && ext !== 'all' && ext !== 'audio' && r.e !== ext) continue;
    if (ext === 'audio' && !isAudioExt(r.e)) continue;
    if (!String(r.t || '').trim()) continue;   // a blank title is not a book card
    let score = 0;
    if (qw.length) {
      // Same rule as the snapshot search: any query word may hit, more hits
      // rank higher, and an extra word never hides the book.
      const nt = norm(r.t);
      const t = nt + ' ' + norm(r.author || '');
      for (const w of qw) if (t.includes(w) || t.includes(w.replace(/^و/, ''))) score++;
      if (nt.includes(nq)) score += 3;
      if (!score) continue;
    }
    hits.push({ i, d: Number(r.d) || 0, s: score });
  }
  // Latest = discovery order, not the source post date: a book copied today
  // from a post written weeks ago is still the newest thing in the library,
  // and sorting by the post date buried it under everything else.
  hits.sort((a, b) => b.s - a.s || b.i - a.i);
  return hits.slice(0, perPage).map(h => recentFile(h.i));
}

// A book the owner pinned: it stays first in "latest additions" and every new
// book is listed under it, whatever the date order says.
const PINNED_ID = 32711;
const PINNED_STORE_CH = '6015972238';
const PINNED_STORE_MSG = 1639;
const PINNED_TITLE = 'شرح كتاب التوحيد — القول المفيد (ابن عثيمين)';
let _pinCache = { at: 0, f: null };
async function pinnedFile(env) {
  if (_pinCache.f && Date.now() - _pinCache.at < 3600e3) return _pinCache.f;
  let row = null;
  try { row = await getFileById(env, PINNED_ID); } catch (e) { row = null; }
  if (!row) return null;
  const f = Object.assign(publicFile(row), {
    title: PINNED_TITLE, pinned: true, delivery: 'copy',
    channel: PINNED_STORE_CH, message_id: PINNED_STORE_MSG,
  });
  _pinCache = { at: Date.now(), f };
  return f;
}

// ---------- favourites (KV-first) ----------
// D1 row reads are a hard daily budget; favourites are per-user, small and
// read on every app open, so they live in KV and are served without touching
// D1 at all. Each entry keeps the whole public file object, so listing needs
// no join. The D1 table stays as the source for the one-time migration and as
// a fallback when KV cannot be written.
const FAV_PREFIX = 'fav:';

// Favourites live in a Durable Object (SQLite storage). KV and D1 both have a
// daily budget that a busy day can exhaust, and the list must keep working
// when that happens, so the DO is the primary store. While the old D1 copy
// cannot be read (quota), the DO works in degraded mode: adds and removals are
// recorded on their own, and the first successful D1 read merges the old list
// in (union minus the removals) and switches the user to the normal path.
function favStub(env) {
  try { return env && env.FAV ? env.FAV.get(env.FAV.idFromName('favourites')) : null; } catch (e) { return null; }
}
// سر الإدخال بيتقبل من الهيدر بس (Authorization: Bearer أو X-Ingest-Key).
// القبول من الـquery اتشال: الـURL بيتسجل في اللوجات والتاريخ، والسر مايظهرش فيه.
function ingestOk(env, request) {
  const h = String(request.headers.get('authorization') || '');
  const b = h.replace(/^Bearer\s+/i, '').trim();
  const k = b || String(request.headers.get('x-ingest-key') || '').trim();
  return !!k && safeEq(k, String(env.INGEST_SECRET || ''));
}
async function favDo(env, body) {
  const stub = favStub(env);
  if (!stub) return null;
  try {
    const r = await stub.fetch('https://fav/op', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) { return null; }
}
async function favLoadKV(env, uid) {
  if (!env || !env.AUDIO_KV) return null;
  try {
    const v = await env.AUDIO_KV.get(FAV_PREFIX + uid, 'json');
    return Array.isArray(v) ? v : null;
  } catch (e) { return null; }
}
async function favSaveKV(env, uid, list) {
  if (!env || !env.AUDIO_KV) return false;
  try { await env.AUDIO_KV.put(FAV_PREFIX + uid, JSON.stringify(list.slice(0, 200))); return true; }
  catch (e) { return false; }
}
// {state:'ok', items:[...]} when the list is known, {state:'unknown'} when the
// old copy could not be read at all.
async function favState(env, uid) {
  const d = await favDo(env, { op: 'load', uid: String(uid) });
  if (d && d.migrated) return { state: 'ok', items: Array.isArray(d.items) ? d.items : [] };
  const kv = await favLoadKV(env, uid);
  if (kv !== null) {
    if (d) await favDo(env, { op: 'save', uid: String(uid), list: kv });
    return { state: 'ok', items: kv };
  }
  if (d) return { state: 'unknown', items: Array.isArray(d.items) ? d.items : [] };
  return { state: 'unknown', items: [] };
}
async function favLoad(env, uid) {
  const st = await favState(env, uid);
  return st.state === 'ok' ? st.items : null;
}
async function favSave(env, uid, list) {
  const r = await favDo(env, { op: 'save', uid: String(uid), list: (list || []).slice(0, 200) });
  if (r && r.ok) return 'do';
  if (await favSaveKV(env, uid, list)) return 'kv';
  return null;
}
async function favAddOne(env, uid, item) {
  const r = await favDo(env, { op: 'add', uid: String(uid), item });
  return !!(r && r.ok);
}
async function favDelOne(env, uid, id) {
  const r = await favDo(env, { op: 'del', uid: String(uid), id: Number(id) });
  return !!(r && r.ok);
}
// Called when a read found the list unknown: try the old copy once, and if it
// answers, merge it with what the DO already holds.
async function favTryMerge(env, uid) {
  let rows;
  try {
    rows = await env.DB.prepare(
      'SELECT f.* FROM favorites v JOIN files f ON f.id = v.file_id WHERE v.user_id = ? ORDER BY v.created_at DESC LIMIT 200'
    ).bind(uid).all();
  } catch (e) { return null; }
  const old = (rows.results || []).map(f => Object.assign(publicFile(f), { at: Date.now() }));
  const r = await favDo(env, { op: 'merge', uid: String(uid), list: old });
  if (!r || !r.ok) return null;
  return Array.isArray(r.items) ? r.items : old;
}
async function favMigrate(env, uid) {
  // One read of the old table, then KV owns it. A D1 outage returns an empty
  // list but is never written back as "no favourites": only a successful read
  // is persisted, so saved books cannot be wiped by a quota error.
  try {
    const rows = await env.DB.prepare(
      'SELECT f.* FROM favorites v JOIN files f ON f.id = v.file_id WHERE v.user_id = ? ORDER BY v.created_at DESC LIMIT 200'
    ).bind(uid).all();
    const list = (rows.results || []).map(f => Object.assign(publicFile(f), { at: Date.now() }));
    await favSave(env, uid, list);
    return list;
  } catch (e) { return null; }
}
function publicFile(f) {
  const out = {
    id: f.id, title: cleanDisplayTitle(f.title), file_name: cleanDisplayTitle(f.file_name || f.title) || cleanDisplayTitle(f.title), author: String(f.author || '').trim(), ext: f.ext, is_audio: isAudioExt(f.ext),
    size_bytes: f.size_bytes, size: fmtSize(f.size_bytes),
    channel: f.channel, link: f.link,
    deliverable: Boolean(f.file_id) || f.delivery === 'copy',
    // A book that lives in the storage channel is delivered by the bot only:
    // /d/<id> can just redirect to a t.me deep link, which leaves the app.
    // The app needs to see that, or a tap on download opens Telegram X.
    delivery: f.delivery || (String(f.channel || '') === '6015972238' ? 'copy' : ''),
    bot: null,
  };
  // مؤلف فاضي مايتعرضش أصلًا: ٩٩٪ من الكتالوج بلا مؤلف، والحقل الفاضي بيوهم
  // إن فيه بيانات ناقصة.
  if (!out.author) delete out.author;
  return out;
}

// ---------- audiobooks (قسم الكتب الصوتية) ----------
// Built from the source channel's own export: one book per header post, its
// audio messages in the channel's order, every description kept verbatim.
// Nothing is downloaded or stored: each row keeps the source channel and
// message id, and the bot copies the message from the channel (where it is an
// administrator), so the user gets the full file whatever its size.
import BUNDLED_AUDIO_MAP from './audio_map.js';
import RECENT_FILES, { NEW_BASE } from './books_new.js';
import COVERS_EXTRA from './covers_extra.js';
import COVERS_AUTO from './covers_auto.js';
import MUTOON_ORDER from './mutoon_order.js';
import EXTRA_BOOKS, { EXTRA_COVER } from './audio_extra.js';
const AUDIO_CH = 'SoundBooks1';
// The private channel every library PDF is copied into (Ali's account owns it,
// the bot and all three accounts are admins).
const BOOKS_STORE_CHAT = -1006015972238;
let STORE_CH = '';   // set from settings.audio_store_channel at request time

function audioCoverUrl(b) {
  if (!b) return '';
  // Always point at the cover route: the index rows do not carry the cover
  // fields, and the route resolves the picture itself (KV chunk, bundled
  // extra, file_id, or a generated one). A 404 would leave the letter box.
  return '/cover/' + b.id;
}

// ---------- the audio catalog as read from KV ----------
// D1 stays the writer's store (ingest, copy progress, mapping). Readers use KV:
// the catalog is read far more often than it changes, and D1's daily row-read
// limit is small enough that one busy day of readers, or a single reconciliation
// batch, takes every book page down with {"error":"db"}. The KV documents are
// built from the channel's own catalog export plus the storage channel scan:
//   audio:index   every book, no file lists, sorted newest first
//   audio:chunk:<k>  100 books each, with their file lists
//   audio:filemap    file id -> [book id, chunk]
async function kvGet(env, key) {
  if (!env || !env.AUDIO_KV) return null;
  try { return await env.AUDIO_KV.get(key, 'json'); } catch (e) { return null; }
}

async function kvAudioIndex(env) {
  const idx = await kvGet(env, 'audio:index');
  return (idx && Array.isArray(idx.books)) ? idx : null;
}

// The whole source-to-store mapping in one key, so a copy batch changes one
// key instead of rewriting every chunk. Missing (a not-yet-updated catalog)
// simply falls back to whatever the chunk itself carries.
async function kvAudioMap(env) {
  // Bundle first: the map is final once the copy is done, and a deploy is not
  // quota-limited, so the links never depend on D1 or KV being writable.
  if (BUNDLED_AUDIO_MAP && Object.keys(BUNDLED_AUDIO_MAP).length > 0) return BUNDLED_AUDIO_MAP;
  const m = await kvGet(env, 'audio:map');
  return (m && typeof m === 'object') ? m : null;
}

async function kvAudioMeta(env, id) {
  const idx = await kvAudioIndex(env);
  if (!idx) return null;
  return idx.books.find(b => Number(b.id) === Number(id)) || null;
}

async function kvAudioBook(env, id) {
  const meta = await kvAudioMeta(env, id);
  if (!meta) return null;
  const ch = await kvGet(env, 'audio:chunk:' + meta.chunk);
  const bk = (ch && Array.isArray(ch.books)) ? ch.books.find(b => Number(b.id) === Number(id)) : null;
  if (!bk) return Object.assign({ files: [] }, meta);
  // The cover pointer lives in the index, the file list in the chunk: a book
  // page needs both, or it shows a letter where the list shows a picture.
  if (meta.cover_chunk !== undefined && bk.cover_chunk === undefined) bk.cover_chunk = meta.cover_chunk;
  const map = await kvAudioMap(env);
  if (map) for (const f of (bk.files || [])) { const st = map[String(f.id)]; if (st) f.store_msg = st; }
  return bk;
}

async function audioFileInBook(env, bookId, fileId) {
  const bid = Number(bookId), fid = Number(fileId);
  if (!bid || !fid) return null;
  // D1 بيحمل الصف بالكتاب والملف مع بعض (store_msg بتاع الكتاب ده تحديدًا)،
  // فده المصدر الأدق. خريطة KV عامة بالـfile_id لوحدها وبتتصادم بين الكتب.
  try {
    const row = await env.DB.prepare('SELECT * FROM audio_files WHERE book_id = ? AND id = ?').bind(bid, fid).first();
    if (row) return Object.assign({ book_id: bid }, row);
  } catch (e) { snapNote(); }
  let files = [];
  const xb = extraBook(bid);
  if (xb) files = xb.files || [];
  if (!files.length) {
    const kb = await kvAudioBook(env, bid);
    if (kb) files = kb.files || [];
  }
  if (!files.length) {
    try {
      const ofs = await env.DB.prepare('SELECT * FROM audio_files WHERE book_id = ? ORDER BY ord, id').bind(bid).all();
      files = ofs.results || [];
    } catch (e) { snapNote(); }
  }
  const f = files.find(x => Number(x.id) === fid);
  if (!f) return null;
  const map = await kvAudioMap(env);
  const st = map && map[String(fid)];
  return Object.assign({ book_id: bid }, f, st ? { store_msg: st } : {});
}

async function kvAudioFile(env, fid) {
  const fmap = await kvGet(env, 'audio:filemap');
  const at = fmap && fmap[String(fid)];
  if (!at) return null;
  const ch = await kvGet(env, 'audio:chunk:' + at[1]);
  const b = (ch && Array.isArray(ch.books)) ? ch.books.find(x => Number(x.id) === Number(at[0])) : null;
  if (!b) return null;
  const f = (b.files || []).find(x => Number(x.id) === Number(fid));
  if (!f) return null;
  const map = await kvAudioMap(env);
  const st = map && map[String(fid)];
  return Object.assign({ book_id: b.id }, f, st ? { store_msg: st } : {});
}

function fmtDur(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  if (h) return `${h} س ${m ? m + ' د' : ''}`.trim();
  return `${m} د`;
}

// The channel writes its category hashtags inside its own header line
// ("كتاب انتصار الحق #ابن سعدي"). The title people see drops them; the header
// stays verbatim in the book's description, so nothing the source said is lost.
function cleanBookTitle(t) {
  const raw = String(t || '');
  const out = raw
    .split('\n')
    .map(line => line.replace(/#[^\s].*$/, '').trim())   // the channel puts its hashtags at the end of the line
    .filter(Boolean)
    .join(' ')
    .replace(/\s*[—–\-|:،,]\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return out.length >= 2 ? out : raw.trim();
}

// Rank of an audiobook inside the mutoon ordering: 1-20 the levels' mutoon,
// 21-55 the additional ones, 0 for everything else (which comes after).
function mutoonRank(b) {
  if (!b) return 0;
  const byId = MUTOON_ORDER.ids[String(b.id)];
  if (byId) return byId;
  const t = norm(b.title || '');
  if (!t) return 0;
  for (const [prefix, rank] of MUTOON_ORDER.titles) {
    if (t.startsWith(norm(prefix))) return rank;
  }
  return 0;
}
function sortAudioBooks(list) {
  return list.map((b, i) => ({ b, r: mutoonRank(b), i }))
    .sort((x, y) => (x.r || 1e6) - (y.r || 1e6) || x.i - y.i)
    .map(x => x.b);
}

// A cover drawn on the fly for a book with no artwork anywhere: the title and
// the reciter on the app's own colours. No storage, no upload, no quota.
// ---------- collected covers (Durable Object, SQLite) ----------
// The book files themselves carry no artwork, so a background job downloads
// each book, renders its first page, and stores the picture here. No KV or D1
// budget is involved, which is why this keeps working on a capped day.
async function coverDo(env) {
  try { return env && env.FAV ? env.FAV.get(env.FAV.idFromName('covers')) : null; } catch (e) { return null; }
}
async function coverGet(env, id) {
  const stub = await coverDo(env);
  if (!stub) return null;
  try {
    const r = await stub.fetch('https://fav/img/' + encodeURIComponent(String(id)));
    if (!r.ok) return null;
    const buf = await r.arrayBuffer();
    if (!buf || !buf.byteLength) return null;
    return new Response(buf, {
      headers: {
        'content-type': r.headers.get('x-kind') === 'photo' ? 'image/jpeg' : 'image/jpeg',
        'cache-control': COVER_CACHE,
        'x-robots-tag': 'noindex',
      },
    });
  } catch (e) { return null; }
}

// يحفظ صورة الأدمن غلافًا لكتاب: ينزّلها من تليجرام ويحطها في مخزن الأغلفة.

// Covers kept as Telegram photo ids: a tiny table of ids, no bytes anywhere.
let coverTgReady = false;
let coverTgErr = '';
async function ensureCoverTg(env) {
  if (coverTgReady) return true;
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS covers_tg(id INTEGER PRIMARY KEY, file_id TEXT NOT NULL, at INTEGER)').run();
    coverTgReady = true;
    return true;
  } catch (e) { coverTgErr = 'create:' + ((e && e.message) || e); return false; }
}
// سجل أغلفة ثابت في السنابشوت (id → file_id على تليجرام): القراءة ممنوعة
// تعتمد على D1، والغلاف بيتسجل بملف مش بقاعدة بيانات.
let coverJsonCache = { at: 0, map: null };
// خريطة ملفات ثابتة: id الكتاب → file_id في قناة التخزين (نقل عند الطلب).
// مرة واحدة لكل كتاب، ومفيش D1 في القراءة.
let filesJsonCache = { at: 0, map: {} };
async function filesJsonMap() {
  if (filesJsonCache.map && Date.now() - filesJsonCache.at < 300000) return filesJsonCache.map;
  try {
    const j = await snapGet('/files.json');
    filesJsonCache = { at: Date.now(), map: (j && typeof j === 'object') ? j : {} };
  } catch (e) { filesJsonCache = { at: Date.now(), map: {} }; }
  return filesJsonCache.map;
}
async function mirroredFileId(id) {
  try { const m = await filesJsonMap(); const v = String((m && m[String(id)]) || ''); if (v) return v; } catch (e) {}
  // كتاب اتضاف من الأدمن ولسه مش في السنابشوت (أو D1 مقفول): الـoverlay عنده file_id.
  try {
    const row = (recentAddMem.rows || []).find(r => Number(r && r[0]) === Number(id));
    if (row && row[9]) return String(row[9]);
  } catch (e) {}
  return '';
}
async function coverJsonMap() {
  if (coverJsonCache.map && Date.now() - coverJsonCache.at < 60000) return coverJsonCache.map;
  try {
    // الفهرس الثابت بيتغير كل جولة رفع، فمش بناخده بنسخة السنابشوت (كان بيتجمّد يوم كامل
    // عند الـedge). تيلي ٥ دقايق على الـedge و٦٠ ثانية في الـisolate.
    const _r = await fetch(SNAP_BASE + '/covers.json', { cf: { cacheEverything: true, cacheTtl: 300 }, signal: AbortSignal.timeout(8000) });
    const j = _r.ok ? await _r.json() : null;
    coverJsonCache = { at: Date.now(), map: (j && typeof j === 'object') ? j : {} };
  } catch (e) { coverJsonCache = { at: Date.now(), map: {} }; }
  return coverJsonCache.map;
}
// عدّادات داخلية على مستوى الـisolate: أدق من تحليلات Cloudflare ومش محتاجة صلاحيات.
const COVER_CACHE = 'public, max-age=60, s-maxage=86400, stale-while-revalidate=300';
const METRICS = { kv_reads: 0, kv_writes: 0, d1_reads: 0, d1_writes: 0, do_ops: 0, covers: 0, since: Date.now() };
// سقف كتابة KV = ٥٠٠/يوم (الحد الحقيقي ١٠٠٠). فوقه بنشتغل من Pages بدل KV.
const KV_WRITE_CAP = 500;
async function kvPut(env, key, val, opts) {
  try {
    if (!env.AUDIO_KV) return false;
    if (METRICS.kv_writes >= KV_WRITE_CAP) return false;
    METRICS.kv_writes++;
    await env.AUDIO_KV.put(key, val, opts);
    return true;
  } catch (e) { return false; }
}
// ---------- إضافات اللحظة (overlay) ----------
// «أحدث الإضافات» والبحث بيقروا سنابشوت ثابت على Pages بيتولد بديبلوي، فالكتاب
// اللي الأدمن بيضيفه كان بيستنى تحديث. هنا بنكتب صف الكتاب في KV مرة واحدة وقت
// الإضافة، والقراءة بتدمجه قبل السنابشوت، فلما السنابشوت يشيله بنمسح سطره.
const RECENT_ADD_KEY = 'recent:add';
const RECENT_ADD_MAX = 40;
let recentAddMem = { at: 0, rows: null, pending: [] };
async function recentAddGet(env) {
  const now = Date.now();
  if (recentAddMem.rows && now - recentAddMem.at < 60000) return recentAddMem.rows;
  let rows = [];
  try {
    if (env.AUDIO_KV) {
      const raw = await env.AUDIO_KV.get(RECENT_ADD_KEY);
      if (raw) { const p = JSON.parse(raw); if (Array.isArray(p)) rows = p; }
    }
  } catch (e) { rows = recentAddMem.rows || []; }
  if (Array.isArray(recentAddMem.pending) && recentAddMem.pending.length) {
    const have = new Set(rows.map(r => Number(r && r[0])));
    rows = recentAddMem.pending.filter(r => !have.has(Number(r && r[0]))).concat(rows);
  }
  recentAddMem = { at: now, rows, pending: recentAddMem.pending || [] };
  return rows;
}
async function recentAddPush(env, row) {
  try {
    const rows = (await recentAddGet(env)) || [];
    const id = Number(row[0]);
    const next = [row].concat(rows.filter(r => Number(r && r[0]) !== id)).slice(0, RECENT_ADD_MAX);
    recentAddMem = { at: Date.now(), rows: next, pending: recentAddMem.pending || [] };
    let ok = false;
    try { ok = await kvPut(env, RECENT_ADD_KEY, JSON.stringify(next)); } catch (e) { ok = false; }
    // الكوتا خلصت: الصف بيفضل في ذاكرة الـisolate وبيرجع يتحاول مع أول كتابة
    // ناجحة. الكتاب نفسه متسجل في D1 بالفعل، فمفيش حاجة بتضيع.
    if (!ok) recentAddMem.pending = [row].concat(recentAddMem.pending || []).slice(0, RECENT_ADD_MAX);
    return ok;
  } catch (e) { return false; }
}
async function recentAddPurge(env, dropIds) {
  try {
    const drop = new Set((dropIds || []).map(Number));
    if (!drop.size) return false;
    const rows = ((recentAddMem.rows) || []).filter(r => !drop.has(Number(r && r[0])));
    recentAddMem = { at: Date.now(), rows, pending: recentAddMem.pending || [] };
    return await kvPut(env, RECENT_ADD_KEY, JSON.stringify(rows));
  } catch (e) { return false; }
}
// الصفوف اللي لسه مش في القائمة المرجعية، جاهزة للعرض في المقدمة.
function recentAddFresh(over, base) {
  const have = new Set((base || []).map(x => titleKey(x.file_name || x.title)));
  const keep = [];
  const drop = [];
  for (const r of over || []) {
    if (have.has(titleKey(r.file_name || r.title))) drop.push(Number(r.id));
    else keep.push(r);
  }
  return { keep, drop };
}
const coverShardCache = new Map();
// قاعدة محمد: مفيش كتاب جديد يظهر من غير غلاف حقيقي. أي صف اتضاف بعد
// GATE_TS ومفيش له غلاف بيتشال من العرض (مش من القاعدة) لحد ما غلافه يتعمل.
const NEW_COVER_GATE = 1798500000;   // 29 ديسمبر 2026 ~02:00 القاهرة
async function hideCoverless(env, rows) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  const out = [];
  for (const r of rows) {
    const ts = Number(r && r.created_at) || 0;
    if (ts && ts >= NEW_COVER_GATE) {
      let has = false;
      try { has = Boolean(await coverTgGet(env, Number(r.id))); } catch (e) { has = false; }
      if (!has) continue;
    }
    out.push(r);
  }
  return out;
}
// كاش ذاكرة صغير لوجود الغلاف: /api/latest بيسأل عن كل صف، وكل سؤال
// كان رحلة KV. ٦٠ ثانية كافية وبتنزل زمن أول طلب بشكل كبير.
const coverMem = new Map();
const COVER_MEM_TTL = 60000;
async function coverTgGet(env, id) {
  const _k = Number(id);
  const _c = coverMem.get(_k);
  if (_c && Date.now() - _c.at < COVER_MEM_TTL) return _c.v;
  const _v = await coverTgGet0(env, id);
  if (coverMem.size > 2000) coverMem.clear();
  coverMem.set(_k, { at: Date.now(), v: _v });
  return _v;
}
async function coverTgGet0(env, id) {
  // المخزن الحي (KV) الأول: أي غلاف جديد يشتغل فورًا من غير ديبلوي.
  // مفتاح واحد لكل كتاب للأحدث، وخريطة شرائح (covers:shard:<n>) للباقي —
  // كتابة الشريحة مرة واحدة بتغطي ١٠ آلاف كتاب، فالحد اليومي مايتاكلش.
  try {
    if (env.AUDIO_KV) {
      // غلاف اتضاف دلوقتي (من صورة الأدمن أو أول صفحة): مفتاح واحد للكتاب.
      // من غير القراءة دي كان الغلاف بيتخزن ومحدش بيقراه — الشريحة بتتحدث بالدفعات.
      const one = await env.AUDIO_KV.get('cover:' + Number(id));
      if (one) { METRICS.covers++; return String(one); }
      // مفيش قراءة KV لكل طلب: خريطة الشريحة تتقرا مرة لكل isolate (١٠ دقايق)
      // وده اللي بيمنع نفاد حد قراءات KV اليومي.
      const sh = 'covers:shard:' + Math.floor(Number(id) / 10000);
      let m = coverShardCache.get(sh);
      if (!m || Date.now() - m.at > 600000) {
        const raw = await env.AUDIO_KV.get(sh);
        m = { at: Date.now(), map: raw ? JSON.parse(raw) : null };
        coverShardCache.set(sh, m);
      }
      if (m.map && m.map[String(Number(id))]) { METRICS.covers++; return String(m.map[String(Number(id))]); }
    }
  } catch (e) {}
  // بعدها الملف الثابت، وبعده D1 (لو موجود).
  try {
    const m = await coverJsonMap();
    const v = m && m[String(id)];
    if (v) return String(v);
  } catch (e) {}
  try {
    await ensureCoverTg(env);
    const r = await env.DB.prepare('SELECT file_id FROM covers_tg WHERE id = ?').bind(Number(id)).first();
    return (r && r.file_id) || '';
  } catch (e) { return ''; }
}

// أبعاد JPEG من أول كيلوبايتات: قراءة رأس SOF رخيصة ومابتكلفش حاجة.
function jpegDims(buf) {
  try {
    const b = new Uint8Array(buf);
    if (b.length < 4 || b[0] !== 0xFF || b[1] !== 0xD8) return null;
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xFF) { i++; continue; }
      const m = b[i + 1];
      if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { i += 2; continue; }
      const len = (b[i + 2] << 8) | b[i + 3];
      if (len < 2) return null;
      const isSOF = (m >= 0xC0 && m <= 0xC3) || (m >= 0xC5 && m <= 0xC7) || (m >= 0xC9 && m <= 0xCB) || (m >= 0xCD && m <= 0xCF);
      if (isSOF) {
        const h = (b[i + 5] << 8) | b[i + 6];
        const w = (b[i + 7] << 8) | b[i + 8];
        return { w, h };
      }
      i += 2 + len;
    }
    return null;
  } catch (e) { return null; }
}
// قاعدة محمد: مفيش غلاف أقل من 1200 بكسل عرض أو أقل من 80KB.
const COVER_MIN_W = 1200, COVER_MIN_BYTES = 80 * 1024;
async function coverTooSmall(env, fileId) {
  try {
    const gf = await tg(env, 'getFile', { file_id: String(fileId) });
    const fp = gf && gf.result && gf.result.file_path;
    if (!fp) return false;
    const up = await fetch('https://api.telegram.org/file/bot' + env.BOT_TOKEN + '/' + fp);
    if (!up.ok) return false;
    const buf = await up.arrayBuffer();
    if (buf.byteLength < COVER_MIN_BYTES) return true;
    const d = jpegDims(buf);
    if (d && d.w < COVER_MIN_W) return true;
    return false;
  } catch (e) { return false; }
}
async function coverTgPut(env, id, fileId) {
  // KV الأول: الغلاف بيتخزن ويظهر فورًا حتى لو D1 مقفولة (حد القراءة/الكتابة).
  // الفحص قبل الحفظ: أي غلاف تحت الحد ميترفضش وبنسيب الكتاب بلا غلاف بدل ما نخزّن رديء.
  try { if (await coverTooSmall(env, fileId)) { coverTgErr = 'too_small'; return false; } } catch (e) {}
  let kvOk = false;
  // الغلاف أولوية على سقف كتابات KV: من غيره الكتاب بيظهر بلا صورة.
  try { if (env.AUDIO_KV) { await env.AUDIO_KV.put('cover:' + Number(id), String(fileId)); kvOk = true; } } catch (e) { kvOk = false; }
  try {
    await ensureCoverTg(env);
    await env.DB.prepare('INSERT INTO covers_tg(id, file_id, at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET file_id = excluded.file_id, at = excluded.at')
      .bind(Number(id), String(fileId), Math.floor(Date.now() / 1000)).run();
    return true;
  } catch (e) { coverTgErr = 'put:' + ((e && e.message) || e); return kvOk; }
}
// حالة «الكتاب اللي مستني غلاف» في KV: الـsettings في D1، ولو D1 مقفولة كان
// الربط بين الصورة والكتاب بيضيع.
// ---------- كلمة سر أوامر الأدمن ----------
// التخزين: SHA-256 مع salt في KV. مفيش نص صريح، ومفيش طباعة، والمقارنة timing-safe.
// الجلسة بعد التحقق ١٥ دقيقة، و٣ محاولات غلط تقفل الأمر ربع ساعة.
async function sha256hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(str)));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function timingSafeEq(a, b) {
  const x = String(a || ''), y = String(b || '');
  if (!x.length || x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}
async function adminPassSet(env, pass) {
  const salt = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
  const hash = await sha256hex(salt + '|' + String(pass));
  return await kvPut(env, 'admin:pass', JSON.stringify({ salt, hash, at: Math.floor(Date.now() / 1000) }));
}
async function adminPassCheck(env, pass) {
  try {
    const rec = await kvGet(env, 'admin:pass');
    if (!rec || !rec.hash) return false;
    return timingSafeEq(await sha256hex(String(rec.salt) + '|' + String(pass)), String(rec.hash));
  } catch (e) { return false; }
}
async function adminPassExists(env) {
  try { const rec = await kvGet(env, 'admin:pass'); return Boolean(rec && rec.hash); } catch (e) { return false; }
}
async function authzOk(env, uid) {
  try { const a = await kvGet(env, 'authz:' + uid); return Boolean(a && a.at && (Date.now() / 1000 - Number(a.at)) < 900); } catch (e) { return false; }
}
async function authzSet(env, uid) {
  try { return await kvPut(env, 'authz:' + uid, JSON.stringify({ at: Math.floor(Date.now() / 1000) }), { expirationTtl: 900 }); } catch (e) { return false; }
}
async function passLockLeft(env, uid) {
  try { const l = await kvGet(env, 'passlock:' + uid); const u = Number(l && l.until) || 0; return u > Date.now() / 1000 ? Math.ceil(u - Date.now() / 1000) : 0; } catch (e) { return 0; }
}
async function passFailBump(env, uid) {
  try {
    const rec = (await kvGet(env, 'passfail:' + uid)) || { n: 0 };
    const n = Number(rec.n || 0) + 1;
    if (n >= 3) {
      await kvPut(env, 'passlock:' + uid, JSON.stringify({ until: Math.floor(Date.now() / 1000) + 900 }), { expirationTtl: 900 });
      await kvPut(env, 'passfail:' + uid, '{}');
      return { n, locked: true };
    }
    await kvPut(env, 'passfail:' + uid, JSON.stringify({ n }), { expirationTtl: 900 });
    return { n, locked: false };
  } catch (e) { return { n: 1, locked: false }; }
}
async function passFailClear(env, uid) { try { await kvPut(env, 'passfail:' + uid, '{}'); } catch (e) {} }
async function passAskGet(env, uid) { try { const a = await kvGet(env, 'passask:' + uid); return Boolean(a && a.at && (Date.now() / 1000 - Number(a.at)) < 600); } catch (e) { return false; } }
async function passAskSet(env, uid, next) { try { return await kvPut(env, 'passask:' + uid, JSON.stringify({ at: Math.floor(Date.now() / 1000), next: String(next || '') }), { expirationTtl: 600 }); } catch (e) { return false; } }
async function passAskClear(env, uid) { try { return await kvPut(env, 'passask:' + uid, '{}', { expirationTtl: 30 }); } catch (e) { return false; } }
// ---------- حذف كتاب بأمر /del ----------
// الحذف لازم يشتغل حتى لو D1 مقفولة: قائمة المنع في KV هي المصدر الأول للفلترة،
// وD1 محاولة بعدها. وكل حذف بيتسجل (مين، إمتى، اللينك) عشان يترجع لو احتاج.
const DEL_IDS_KEY = 'del:ids';
const DEL_LOG_KEY = 'del:log';
let delKvCache = { at: 0, set: null };
async function delKvSet(env) {
  if (delKvCache.set && Date.now() - delKvCache.at < 60000) return delKvCache.set;
  let arr = [];
  try { const raw = await env.AUDIO_KV.get(DEL_IDS_KEY); if (raw) arr = JSON.parse(raw) || []; } catch (e) { arr = []; }
  const set = new Set((Array.isArray(arr) ? arr : []).map(Number));
  delKvCache = { at: Date.now(), set };
  return set;
}
async function delVersionBump(env) {
  try {
    const cur = Number((await env.AUDIO_KV.get('del:ver')) || 0) || 0;
    const nv = cur + 1;
    await kvPut(env, 'del:ver', String(nv));
    return nv;
  } catch (e) { return 0; }
}
async function delKvAdd(env, id) {
  try {
    const set = await delKvSet(env);
    set.add(Number(id));
    delKvCache = { at: Date.now(), set };
    await kvPut(env, DEL_IDS_KEY, JSON.stringify([...set].slice(-2000)));
    return true;
  } catch (e) { return false; }
}
async function delKvHas(env, id) {
  try { const s = await delKvSet(env); return s.has(Number(id)); } catch (e) { return false; }
}
async function delLogAdd(env, rec) {
  try {
    const raw = await env.AUDIO_KV.get(DEL_LOG_KEY);
    const arr = raw ? (JSON.parse(raw) || []) : [];
    arr.unshift(rec);
    await kvPut(env, DEL_LOG_KEY, JSON.stringify(arr.slice(0, 200)));
  } catch (e) {}
}
async function delStateGet(env, uid) {
  try { const st = await kvGet(env, 'delst:' + uid); return st && st.at ? st : null; } catch (e) { return null; }
}
async function delStateSet(env, uid) {
  try { return await kvPut(env, 'delst:' + uid, JSON.stringify({ at: Date.now() }), { expirationTtl: 900 }); } catch (e) { return false; }
}
async function delStateClear(env, uid) {
  try { return await kvPut(env, 'delst:' + uid, '{}', { expirationTtl: 30 }); } catch (e) { return false; }
}
// لينك t.me أو رقم: نطلّع منه (channel, message_id) أو id مباشر.
function parseBookRef(t) {
  const s0 = String(t || '').trim();
  if (/^\d{1,12}$/.test(s0)) return { id: Number(s0) };
  // لينك البوت نفسه: ?start=book_<id> أو ?start=dl_<id>
  let sb = /start=(?:book_|dl_)(\d{1,12})/.exec(s0);
  if (sb) return { id: Number(sb[1]) };
  let m = /t\.me\/c\/(\d+)\/(\d+)/.exec(s0);
  if (m) return { channel: m[1], msg: Number(m[2]) };
  m = /t\.me\/([A-Za-z0-9_]{3,})\/(\d+)/.exec(s0);
  if (m) return { channel: m[1].toLowerCase(), msg: Number(m[2]) };
  m = /^(-100\d+|\d{5,})\/(\d+)$/.exec(s0);
  if (m) return { channel: m[1].replace(/^-100/, ''), msg: Number(m[2]) };
  return null;
}
async function snapFileById(env, id) {
  try {
    const lj = await snapGet('/latest.json').catch(() => null);
    const rows = ((lj && lj.items) || []).map(snapRowFile);
    const hit = rows.find(r => Number(r.id) === Number(id));
    if (hit) return hit;
  } catch (e) {}
  try {
    const ov = (await recentAddGet(env)).map(snapRowFile).find(r => Number(r.id) === Number(id));
    if (ov) return ov;
  } catch (e) {}
  return null;
}
async function deleteBookById(env, id, row, from, link) {
  const soft = await delKvAdd(env, id);
  try { await delVersionBump(env); } catch (e) {}
  await delLogAdd(env, { id: Number(id), title: String((row && row.title) || '').slice(0, 200), channel: String((row && row.channel) || ''), link: String(link || '').slice(0, 300), by: from.id, at: Math.floor(Date.now() / 1000) });
  let dbOk = false;
  try {
    await ensureDeletedTable(env);
    await env.DB.prepare('INSERT OR REPLACE INTO deleted_books(id, title, channel, by_user, at) VALUES(?,?,?,?,?)')
      .bind(Number(id), String((row && row.title) || ''), String((row && row.channel) || ''), from.id, Math.floor(Date.now() / 1000)).run();
    await env.DB.prepare('DELETE FROM files WHERE id = ?').bind(Number(id)).run();
    dbOk = true;
  } catch (e) { dbOk = false; }
  delIdsCache = { at: 0, set: new Set() };
  return { soft, dbOk };
}
async function handleDelTarget(env, settings, chatId, from, text) {
  const ref = parseBookRef(text);
  if (!ref) {
    await tg(env, 'sendMessage', { chat_id: chatId, text: 'مش عارف أقرا اللينك ده. ابعت رابط زي t.me/channel/123 أو رقم الكتاب.' });
    return;
  }
  let row = null;
  if (ref.id) {
    try { row = await getFileById(env, ref.id); } catch (e) { row = null; }
    if (!row) row = await snapFileById(env, ref.id);
  } else {
    try {
      const r = await env.DB.prepare('SELECT id, title, channel, message_id FROM files WHERE (channel = ? OR channel = ?) AND message_id = ? LIMIT 1')
        .bind(String(ref.channel || ''), '-' + String(ref.channel || ''), Number(ref.msg) || 0).first();
      row = r || null;
    } catch (e) { row = null; }
  }
  if (!row) {
    await tg(env, 'sendMessage', { chat_id: chatId, text: 'مفيش كتاب باللينك ده.' + (ref.channel ? '\n(لو الداتابيز مقفولة، جرّب تاني بعد ٢:٠٠ ص أو ابعت رقم الكتاب.)' : '') });
    return;
  }
  const did = Number(row.id);
  const res = await deleteBookById(env, did, row, from, text);
  const cleanT = cleanDisplayTitle(String(row.title || row.file_name || did)).slice(0, 120);
  await tg(env, 'sendMessage', { chat_id: chatId, text: '🗑 اتحذف من المكتبة: ' + cleanT });
}
async function filterDeleted(env, rows) {
  try {
    const set = await delKvSet(env);
    if (!set.size) return rows;
    return rows.filter(r => !set.has(Number(r && r.id)));
  } catch (e) { return rows; }
}
// ---------- مسار الأجزاء ----------
// الأدمن بيحدد إن الكتاب أكتر من جزء وكام جزء، والبوت يستقبل الملفات واحد ورا
// التاني ويسمّي كل واحد «اسم الكتاب — الجزء ن»، وكلهم بنفس الغلاف.
// الحالة في KV عشان ما تضيعش لو الأدمن بعت الأجزاء على دفعات.
async function partsStateGet(env, uid) {
  try { const st = await kvGet(env, 'pst:' + uid); return st && typeof st === 'object' ? st : null; } catch (e) { return null; }
}
async function partsStateSet(env, uid, st) {
  try { return await kvPut(env, 'pst:' + uid, JSON.stringify(st || {}), { expirationTtl: 10800 }); } catch (e) { return false; }
}
async function partsStateClear(env, uid) { try { return await kvPut(env, 'pst:' + uid, '{}', { expirationTtl: 60 }); } catch (e) { return false; } }
async function coverPendingGet(env, uid) {
  try { const k = await kvGet(env, 'cvp:' + uid); if (k && Number(k.id)) return Number(k.id); } catch (e) {}
  return 0;
}
async function coverPendingSet(env, uid, id) {
  try { await kvPut(env, 'cvp:' + uid, JSON.stringify({ id: Number(id) || 0, at: Date.now() }), { expirationTtl: 1800 }); } catch (e) {}
}

// ---------- admin: delete a book from the catalog ----------
// The catalog row goes; the Telegram message in the channel never does. Every
// delete is recorded so a mistake can be undone from the log.
let delIdsCache = { at: 0, set: new Set() };
async function ensureDeletedTable(env) {
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS deleted_books(id INTEGER PRIMARY KEY, title TEXT, channel TEXT, by_user INTEGER, at INTEGER)').run();
    return true;
  } catch (e) { return false; }
}
async function deletedIds(env) {
  if (Date.now() - delIdsCache.at < 60000) return delIdsCache.set;
  const set = new Set();
  try {
    await ensureDeletedTable(env);
    const r = await env.DB.prepare('SELECT id FROM deleted_books').all();
    for (const x of (r.results || [])) set.add(Number(x.id));
  } catch (e) {}
  delIdsCache = { at: Date.now(), set };
  return set;
}
async function dropDeleted(env, items) {
  if (!Array.isArray(items) || !items.length) return items;
  const dead = await deletedIds(env);
  if (!dead.size) return items;
  return items.filter(it => !dead.has(Number(it && it.id)));
}


// تصحيحات عناوين تعيش فوق السنابشوت: الصف في السنابشوت مقفول، فالتصحيح
// بيتخزن في جدول صغير وبيتطبّق وقت العرض (بحث/أحدث الإضافات/البوت).
let titleFixCache = { at: 0, map: new Map() };
async function titleFixes(env) {
  if (Date.now() - titleFixCache.at < 60000) return titleFixCache.map;
  const map = new Map();
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS title_fixes(id INTEGER PRIMARY KEY, title TEXT NOT NULL, at INTEGER)').run();
    const r = await env.DB.prepare('SELECT id, title FROM title_fixes').all();
    for (const x of (r.results || [])) map.set(Number(x.id), String(x.title || ''));
  } catch (e) {}
  titleFixCache = { at: Date.now(), map };
  return map;
}
async function applyTitleFixes(env, items) {
  if (!Array.isArray(items) || !items.length) return items;
  const map = await titleFixes(env);
  if (!map.size) return items;
  for (const it of items) {
    const fix = map.get(Number(it && it.id));
    if (fix) { it.title = fix; it.title_norm = norm(fix); }
  }
  return items;
}

async function coverStoreFromPhoto(env, fileId, id) {
  // The photo is already on Telegram: keep only its file_id. No bytes are
  // copied anywhere, so this works even when the cover store is full.
  try {
    if (!fileId || !id) return false;
    const g = await tg(env, 'getFile', { file_id: fileId });
    if (!g || !g.ok || !g.result || !g.result.file_path) return false;
    return await coverTgPut(env, id, fileId);
  } catch (e) { return false; }
}

// A real cover for a catalog file that has no artwork of its own: a book-shaped
// card in the site's palette, seeded from the id so a book always looks the same.
// تنضيف العنوان المعروض — دالة واحدة للواجهة والغلاف مع بعض. بتشيل بادئات
// المصدر (olmaa01098، Quraan01234_، Aqidah001)، الشرطات السفلية، النجوم،
// الأسطر الجديدة، الامتدادات، وأكواد hex الطويلة.
const SRC_PREFIX_RE = /^\s*(?:olmaa\d+|quraan\d+[_-]?|aqidah\d+[_-]?|book\d+[_-]?|kitab\d+[_-]?)\s*/i;
const HEX_RE = /\b[0-9a-f]{10,}\b/gi;
function cleanDisplayTitle(t) {
  let s = String(t == null ? '' : t);
  if (!s) return '';
  // محارف تحكم/تنسيق مخفية جاية من تليجرام (LRE/RLE/PDF/LRI/PDI/ZWSP/BOM):
  // بتخلي العنوان يبان مقلوب أو غريب على بعض الأجهزة.
  s = s.replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '');
  s = s.replace(/\s{2,}/g, ' ');
  s = s.replace(/\.[A-Za-z0-9]{1,5}\s*$/, ' ');
  s = s.replace(/[\r\n\t]+/g, ' ');
  s = s.replace(/[*_]+/g, ' ');
  // رموز ممنوعة في أسماء ملفات ويندوز (| وأخواتها) كانت بتظهر في العنوان
  // وفي اسم الملف اللي بيتحمّل.
  s = s.replace(/[|<>:"\\/?]+/g, ' ');
  s = s.replace(SRC_PREFIX_RE, ' ');
  s = s.replace(HEX_RE, ' ');
  s = s.replace(/[«»]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  // لو التنضيف شال كل حاجة، منرجّعش نص فاضي: الأصل أنضف من غلاف فاضي.
  return s || String(t).replace(/\s+/g, ' ').trim();
}
function bookCover(row) {
  const id = Number(row && row.id) || 0;
  const title = cleanDisplayTitle(row && (row.title || row.file_name)).slice(0, 90) || 'بدون عنوان';
  const author = String((row && row.author) || '').replace(/\s+/g, ' ').trim().slice(0, 50);
  const ext = String((row && row.ext) || '').toUpperCase().slice(0, 5);
  const ex = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const PALS = [
    ['#7E0B16', '#C0142A'], ['#2F1B12', '#7A3B1E'], ['#0F3D3A', '#1F6F63'],
    ['#2A1A3E', '#5B3A78'], ['#3A2A12', '#8A6516'], ['#12233A', '#2A4C74'],
  ];
  const pal = PALS[Math.abs(id) % PALS.length];
  const words = title.split(' ').filter(Boolean);
  const lines = []; let line = '';
  for (const w of words) {
    if ((line + ' ' + w).trim().length > 13 && line) { lines.push(line.trim()); line = w; } else line += ' ' + w;
  }
  if (line.trim()) lines.push(line.trim());
  // النص لازم يفضل جوه الكادر: بنقيس أطول سطر ونصغّر الخط على قد ما يلزم،
  // وبعد ٥ سطور بنقصّ بعلامة حذف بدل ما السطر يخرج بره الصورة.
  let shown = lines.slice(0, 5);
  if (lines.length > 5) shown[4] = shown[4].replace(/\s+\S*$/, '') + '…';
  const maxLen = shown.reduce((m, l) => Math.max(m, l.length), 1);
  const fs = Math.max(15, Math.min(34, Math.floor(330 / (maxLen * 0.52))));
  const lh = Math.round(fs * 1.35);
  const y0 = 300 - ((shown.length - 1) * lh) / 2;
  const texts = shown.map((l, i) =>
    `<text x="200" y="${y0 + i * lh}" text-anchor="middle" fill="#FFF6EC" font-size="${fs}" font-weight="bold" font-family="serif" direction="rtl">${ex(l)}</text>`
  ).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600" viewBox="0 0 400 600">`
    + `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${pal[0]}"/><stop offset="1" stop-color="${pal[1]}"/></linearGradient></defs>`
    + `<rect width="400" height="600" fill="url(#g)"/>`
    + `<rect x="18" y="18" width="364" height="564" rx="10" fill="none" stroke="#E2A94A" stroke-opacity="0.75" stroke-width="2.5"/>`
    + `<line x1="150" y1="${y0 - 52}" x2="250" y2="${y0 - 52}" stroke="#E2A94A" stroke-width="2.5" stroke-opacity="0.85"/>`
    + texts
    + (author ? `<text x="200" y="${y0 + (shown.length - 1) * lh + 58}" text-anchor="middle" fill="#F0C878" font-size="22" font-family="sans-serif" direction="rtl">${ex(author)}</text>` : '')
    + (ext ? `<text x="200" y="548" text-anchor="middle" fill="#E2A94A" font-size="18" font-family="sans-serif">${ex(ext)}</text>` : '')
    + `</svg>`;
  // الغلاف البديل ميتخزنش أبدًا: لما الغلاف الحقيقي يوصل، الجهاز لازم يطلبه فورًا
  return new Response(svg, { headers: { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'no-store, max-age=0', 'x-robots-tag': 'noindex' } });
}

function generatedCover(b) {
  const title = cleanDisplayTitle(b && b.title).slice(0, 90) || 'بدون عنوان';
  const author = String((b && b.author) || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const esc = (x) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const words = title.split(' ').filter(Boolean);
  const lines = [];
  let line = '';
  for (const w of words) {
    if ((line + ' ' + w).trim().length > 15 && line) { lines.push(line.trim()); line = w; } else line += ' ' + w;
  }
  if (line.trim()) lines.push(line.trim());
  const shown = lines.slice(0, 4);
  const lh = 52;
  const blockH = (shown.length - 1) * lh;
  const y0 = 300 - blockH / 2;
  const texts = shown.map((l, i) =>
    `<text x="300" y="${y0 + i * lh}" text-anchor="middle" fill="#fdf8ec" font-size="40" font-weight="bold" font-family="sans-serif" direction="rtl">${esc(l)}</text>`
  ).join('');
  const authorY = y0 + blockH + 66;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600" viewBox="0 0 600 600">`
    + `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">`
    + `<stop offset="0" stop-color="#0f3d3a"/><stop offset="1" stop-color="#1f6f63"/></linearGradient></defs>`
    + `<rect width="600" height="600" fill="url(#g)"/>`
    + `<rect x="24" y="24" width="552" height="552" fill="none" stroke="#d9c9a3" stroke-opacity="0.55" stroke-width="3" rx="18"/>`
    + `<line x1="240" y1="${y0 - 56}" x2="360" y2="${y0 - 56}" stroke="#d9c9a3" stroke-width="3" stroke-opacity="0.8"/>`
    + texts
    + (author ? `<text x="300" y="${authorY}" text-anchor="middle" fill="#d9c9a3" font-size="26" font-family="sans-serif" direction="rtl">${esc(author)}</text>` : '')
    + `</svg>`;
  return new Response(svg, { headers: { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'no-store, max-age=0' } });
}

// Books bundled in audio_extra.js: uploaded to the storage channel, served from
// the bundle so they need no KV or D1 write to appear.
function extraBook(id) {
  return (EXTRA_BOOKS || []).find(b => Number(b.id) === Number(id)) || null;
}
function extraFile(id) {
  for (const b of (EXTRA_BOOKS || [])) {
    const f = (b.files || []).find(x => Number(x.id) === Number(id));
    if (f) return { book: b, file: f };
  }
  return null;
}

function publicAudioBook(b) {
  const dur = Number(b.total_dur) || 0;
  return {
    id: b.id,
    title: cleanBookTitle(b.title),
    author: b.author || '',
    header: b.header || '',
    files: Number(b.files_count) || 0,
    size_bytes: Number(b.total_size) || 0,
    size: fmtSize(Number(b.total_size) || 0),
    duration: dur,
    // Some source files carry no duration metadata at all (neither in the
    // catalog nor in the channel message). Show nothing rather than "0:00".
    dur_text: dur ? fmtDur(dur) : '',
    date: b.date || '',
    cover: audioCoverUrl(b),
  };
}

function publicAudioFile(f) {
  const clean = String(f.file_name || '').replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
  return {
    id: f.id,
    ord: Number(f.ord) || 0,
    title: f.title || clean,
    file_name: f.file_name || '',
    performer: f.performer || '',
    descr: f.descr || '',
    ext: f.ext || '',
    size_bytes: Number(f.size_bytes) || 0,
    size: fmtSize(Number(f.size_bytes) || 0),
    duration: Number(f.dur) || 0,
    dur_text: fmtDur(Number(f.dur) || 0),
    // Our own copy is what the user downloads, so the link points at the
    // storage channel; a file that is not stored yet has no link at all.
    link: f.store_msg && f.store_ch ? `https://t.me/${f.store_ch}/${f.store_msg}`
      : (f.store_msg && STORE_CH ? `https://t.me/${STORE_CH}/${f.store_msg}` : ''),
    deliverable: Boolean(f.ch && f.msg),
  };
}

// One audiobook search for the bot and the app: the bundled KV index first
// (no D1 read), the owner's added books merged in, everything ordered by the
// mutoon rank. q matches the title and the reciter/author.
async function audioSearchBooks(env, q, off, limit) {
  const idx = await kvAudioIndex(env);
  let owner = [];
  try {
    const r = await env.DB.prepare("SELECT * FROM audio_books WHERE ch = 'owner' ORDER BY first_msg DESC LIMIT 60").all();
    owner = (r.results || []).map(publicAudioBook);
  } catch (e) { owner = []; }
  let list = [];
  if (idx) list = idx.books || [];
  else {
    try { list = (await audioBookList(env, '', 0, 400)).books || []; } catch (e) { list = []; }
  }
  let all = sortAudioBooks(owner.concat(list));
  if (q) {
    const tq = String(q).trim(), nq = norm(q);
    all = all.filter(b => String(b.title || '').includes(tq) || String(b.author || '').includes(tq)
      || String(b.title || '').includes(nq));
  }
  const page = all.slice(off, off + limit);
  return { books: page, hasMore: all.length > off + limit, total: all.length };
}
const AUDIO_WAIT = new Map();   // chatId -> {at} while the bot waits for a search term
const AUDIO_LAST = new Map();   // chatId -> {q} the last audiobook search, for paging

async function audioBookList(env, q, off, limit) {
  const rows = q
    ? (await env.DB.prepare(
        'SELECT * FROM audio_books WHERE title_norm LIKE ? OR author LIKE ? ORDER BY first_msg DESC LIMIT ? OFFSET ?'
      ).bind('%' + norm(q) + '%', '%' + String(q).trim() + '%', limit + 1, off).all()).results || []
    : (await env.DB.prepare(
        'SELECT * FROM audio_books ORDER BY first_msg DESC LIMIT ? OFFSET ?'
      ).bind(limit + 1, off).all()).results || [];
  const hasMore = rows.length > limit;
  return { books: rows.slice(0, limit).map(publicAudioBook), hasMore };
}

async function audioBookOne(env, id) {
  const b = await env.DB.prepare('SELECT * FROM audio_books WHERE id = ?').bind(id).first();
  if (!b) return null;
  const rows = await env.DB.prepare('SELECT * FROM audio_files WHERE book_id = ? ORDER BY ord, id').bind(id).all();
  return { book: b, files: rows.results || [] };
}

// The audiobooks counter is derived from the books that actually exist, never
// from a stored number: the bundled/KV index length plus the owner's added
// books. A book that was just added raises it on the next call, and a stored
// counter that went stale (a failed catalog write) can no longer disagree with
// the list the user is looking at.
let audioOwnerCount = { n: 0, at: 0 };
async function audioCount(env) {
  let idxN = 0;
  try {
    const idx = await kvAudioIndex(env);
    if (idx && Array.isArray(idx.books)) idxN = idx.books.length;
  } catch (e) { idxN = 0; }
  if (!idxN) {
    try { const r = await env.DB.prepare('SELECT COUNT(*) AS c FROM audio_books').first(); idxN = Number(r && r.c) || 0; } catch (e) { idxN = 0; }
    return idxN;
  }
  if (Date.now() - audioOwnerCount.at > 30000) {
    let n = 0;
    try {
      const r = await env.DB.prepare("SELECT COUNT(*) AS c FROM audio_books WHERE ch = 'owner'").first();
      n = Number(r && r.c) || 0;
    } catch (e) { n = audioOwnerCount.n; }
    audioOwnerCount = { n, at: Date.now() };
  }
  return idxN + audioOwnerCount.n;
}

// Delivers one audiobook file. copyMessage is a server-side copy of a message
// that already lives on Telegram's servers, so the 20 MB getFile / 50 MB upload
// caps do not apply here: the file arrives at full size. If Telegram refuses
// the copy (a file above the 2 GB per-file ceiling, or the bot losing its admin
// seat in the channel), the user still gets a button that opens the source post.
// ---------- owner: add an audiobook / a book from the bot ----------
// The owner sends or forwards the audio in private. The file itself is copied
// into the audiobooks storage channel (a server-side copy, so size does not
// matter), and the catalog row keeps the source caption verbatim as its
// description and the audio's own thumbnail as its cover.
function getattrThumbs(doc) {
  try {
    const t = doc && doc.thumb ? doc.thumb : (doc && Array.isArray(doc.thumbs) && doc.thumbs.length ? doc.thumbs[doc.thumbs.length - 1] : null);
    return (t && t.file_id) ? String(t.file_id) : '';
  } catch (e) { return ''; }
}
// استقبال جزء واحد من كتاب متعدد الأجزاء: نفس مسار الإضافة العادي، بس بعنوان
// فيه رقم الجزء، وكل الأجزاء بتتجمع في نفس الحالة لحد ما العدد يكتمل.
// تغيير عنوان كتاب اتسجل دلوقتي: الـoverlay هو السجل الحي، وD1 محاولة بعده.
async function renameBookTitle(env, id, newTitle) {
  try {
    const rows = (await recentAddGet(env)) || [];
    let hit = false;
    const next = rows.map(r => {
      if (Number(r && r[0]) !== Number(id)) return r;
      hit = true;
      const c = r.slice();
      c[1] = newTitle;
      if (!c[2] || String(c[2]).replace(/\.[A-Za-z0-9]{1,5}$/, '') === String(r[1] || '')) c[2] = newTitle;
      return c;
    });
    if (hit) {
      recentAddMem = { at: Date.now(), rows: next, pending: recentAddMem.pending || [] };
      await kvPut(env, RECENT_ADD_KEY, JSON.stringify(next));
    }
  } catch (e) {}
  try { await env.DB.prepare('UPDATE files SET title = ? WHERE id = ?').bind(String(newTitle), Number(id)).run(); } catch (e) {}
}
// بعد ما العنوان يتحدد: نكمل استلام الأجزاء، أو نروح لخطوة الغلاف.
async function partsAfterTitle(env, chatId, uid, st, bid) {
  const st0 = st || {};
  const count = Math.max(1, Number(st0.count || 1));
  const ids = Array.isArray(st0.ids) ? st0.ids : [bid];
  const base = String(st0.base || '');
  if (count > 1) {
    // الجزء الأول لازم ياخد رقمه زي باقي الأجزاء، وإلا بيبقى بلا «— الجزء ١».
    try { await renameBookTitle(env, Number(ids[0]), base + ' — الجزء 1'); } catch (e) {}
    await partsStateSet(env, uid, Object.assign({}, st0, { stage: 'collect', ids, base, need: count - 1, n: 1, count }));
    await tg(env, 'sendMessage', { chat_id: chatId, text: '📥 ابعت ملفات باقي الأجزاء، ملف ورا ملف. هسمّي كل واحد «' + base + ' — الجزء ن».' });
    return;
  }
  await partsStateSet(env, uid, Object.assign({}, st0, { stage: 'cover', ids, base, count: 1 }));
  const one = count === 1;
  await tg(env, 'sendMessage', {
    chat_id: chatId,
    text: '🖼 الغلاف:',
    reply_markup: { inline_keyboard: [
      [{ text: one ? 'ابعتلي الغلاف' : 'ابعتلي غلاف لكل الأجزاء', callback_data: 'cvsend_' + bid }],
      [{ text: 'هات أول صفحة من الملف', callback_data: 'cvthumb_' + bid }],
      [{ text: 'بدون غلاف', callback_data: 'cvnone_' + bid }],
    ] },
  });
}

async function ingestPart(env, chatId, msg, st, from) {
  const doc = msg.document || msg.audio || msg.video;
  if (!doc) return;
  const n = Number(st.n || 1) + 1;
  const base = String(st.base || 'كتاب').trim();
  const title = base + ' — الجزء ' + n;
  const ext0 = extOf(doc.file_name || '') || 'pdf';
  let storeMsg = 0;
  if (isOwner(env, from.id)) {
    try {
      const cr = await tg(env, 'copyMessage', { chat_id: BOOKS_STORE_CHAT, from_chat_id: msg.chat.id, message_id: msg.message_id });
      if (cr && cr.ok) storeMsg = Number(cr.result.message_id) || 0;
    } catch (e) { storeMsg = 0; }
  }
  const row = {
    title, file_name: (doc.file_name || title), author: '',
    ext: ext0, size_bytes: doc.file_size || 0,
    channel: storeMsg ? String(BOOKS_STORE_CHAT) : '', message_id: storeMsg || 0,
    link: '', file_id: doc.file_id, delivery: storeMsg ? 'copy' : 'file_id',
  };
  let newId = 0;
  try { const ins = await upsertFile(env, row); newId = Number(ins && ins.meta && ins.meta.last_row_id) || 0; } catch (e) { newId = 0; }
  const nowTs = Math.floor(Date.now() / 1000);
  const ovId = newId || (9000000000 + (nowTs % 100000000));
  // غلاف تلقائي لكل جزء: معاينة أول صفحة اللي تليجرام بيعملها. من غير كده كان
  // الكتاب بيتسجل بلا غلاف ويفضل 404 لحد ما حد يبعت صورة.
  try {
    const ths = getattrThumbs(doc);
    if (ths) await coverTgPut(env, ovId, ths);
  } catch (e) {}
  try {
    await recentAddPush(env, [ovId, title, row.file_name, '', ext0, row.size_bytes, row.channel, row.message_id, '', row.file_id, row.delivery, nowTs]);
  } catch (e) {}
  const ids = (Array.isArray(st.ids) ? st.ids : []).concat([ovId]);
  const need = Math.max(0, Number(st.need || 0) - 1);
  const next = { stage: need > 0 ? 'collect' : 'cover', ids, base, ext: ext0, need, n };
  await partsStateSet(env, from.id, next);
  await tg(env, 'sendMessage', {
    chat_id: chatId,
    text: need > 0
      ? '✅ «' + title + '» اتسجل وظهر في المكتبة.\n📥 فاضل ' + need + ' جزء — ابعته.'
      : '✅ كل الأجزاء اتسجلت وظهرت في المكتبة.\n🖼 ابعت صورة الغلاف (صورة واحدة للكل).',
  });
  if (!need) { try { await coverPendingSet(env, from.id, ids[0]); } catch (e) {} }
  return true;
}

async function ingestOwnerAudio(env, settings, chatId, msg) {
  const doc = msg.audio || msg.document;
  const cap = String(msg.caption || '').trim();
  const rawName = String(doc.title || doc.file_name || '').replace(/\.[A-Za-z0-9]{1,5}$/, '').trim();
  const firstLine = cap.split('\n').map(x => x.trim()).filter(Boolean)[0] || '';
  const title = (rawName || firstLine || 'كتاب صوتي').slice(0, 200);
  const author = extractAuthor(title, cap) || '';
  const storeName = await storeChannel(env).catch(() => STORE_CH);
  const storeChat = /^-?\d+$/.test(String(storeName)) ? Number(storeName) : '@' + String(storeName).replace(/^@/, '');
  let storeMsg = 0;
  try {
    const r = await tg(env, 'copyMessage', { chat_id: storeChat, from_chat_id: msg.chat.id, message_id: msg.message_id });
    if (r && r.ok) storeMsg = Number(r.result.message_id) || 0;
  } catch (e) { storeMsg = 0; }
  if (!storeMsg) {
    await tg(env, 'sendMessage', { chat_id: chatId, text: '⚠️ الملف مااتحفظش في قناة الصوتيات. اتأكد إن البوت مشرف في @' + String(storeName).replace(/^@/, '') + ' وجرّب تاني.' });
    return;
  }
  const thumb = doc.thumb || (Array.isArray(doc.thumbs) && doc.thumbs.length ? doc.thumbs[doc.thumbs.length - 1] : null);
  const coverFileId = thumb && thumb.file_id ? String(thumb.file_id) : '';
  const when = doc.date ? new Date(doc.date * 1000) : new Date();
  const dateStr = when.toISOString().replace('T', ' ').slice(0, 19);
  const chName = String(storeName).replace(/^@/, '');
  let bookId = 0;
  try {
    const ins = await env.DB.prepare(
      `INSERT INTO audio_books(ch, first_msg, cover_msg, cover_msg_store, cover_file_id, title, title_norm, author, header, date, files_count, total_size, total_dur)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).bind('owner', Number(msg.message_id) || 0, 0, storeMsg, coverFileId, title, norm(title), author,
      cap || title, dateStr, 1, Number(doc.file_size) || 0, Number(doc.duration) || 0).run();
    bookId = Number((ins && ins.meta && ins.meta.last_row_id) || 0);
    if (bookId) {
      await env.DB.prepare(
        `INSERT INTO audio_files(book_id, ch, msg, ord, title, performer, descr, file_name, ext, size_bytes, dur, link, store_msg, file_id)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(bookId, chName, storeMsg, 1, title, author, cap, String(doc.file_name || ''), 'mp3',
        Number(doc.file_size) || 0, Number(doc.duration) || 0, '', storeMsg, String(doc.file_id || '')).run();
    }
  } catch (e) { bookId = 0; }
  const where = '@' + chName;
  await tg(env, 'sendMessage', {
    chat_id: chatId,
    text: bookId
      ? `✅ تم إضافة الكتاب الصوتي «${title}»\n🎧 اتحفظ في ${where} ودخل الكتالوج.\n👤 ${author || 'بدون مؤلف'} · ${fmtSize(Number(doc.file_size) || 0)} · ${fmtDur(Number(doc.duration) || 0)}`
      : `⚠️ الملف اتحفظ في ${where} بس الكتالوج مش قبل التسجيل دلوقتي. هيتضاف في الجولة القادمة.`,
  });
  // كل إضافة كتاب صوتي من الأدمن: نسأله بغلاف ولا بدون (طلب المالك 28 ديسمبر)
  if (bookId) {
    try {
      await tg(env, 'sendMessage', {
        chat_id: chatId,
        text: '🖼 تحب الكتاب الصوتي ده يبقى له غلاف؟',
        reply_markup: { inline_keyboard: [[
          { text: '🖼 بغلاف', callback_data: 'cva_' + bookId },
          { text: 'بدون غلاف', callback_data: 'cvxa_' + bookId },
        ]] },
      });
    } catch (e) {}
  }
}

async function storeChannel(env) {
  try {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'audio_store_channel'").first();
    if (row && row.value) return row.value;
  } catch (e) {}
  return env.STORE_CHANNEL || '';
}

async function deliverAudio(env, settings, chatId, file) {
  const protect = settings.protect_content === '1';
  const name = String(file.file_name || file.title || 'ملف صوتي');
  // 1) The bot's own copy: the file was forwarded into our storage channel and
  //    the bot received it, so this file_id sends it straight away, at any size
  //    Telegram itself accepts, with the audio title/performer kept.
  // حد تليجرام للبوتات ٥٠ ميجا: ملف أكبر من كده بيترفض من الإرسال بالـfile_id،
  // فبنروح على النسخ من القناة (نسخة على السيرفر) وبعدها الرابط المباشر.
  const tooBig = Number(file.size_bytes || 0) > 50 * 1024 * 1024;
  if (file.file_id && !tooBig) {
    const cap = fileCaption({ file_name: name, title: file.title, ext: file.ext }, env);
    const isAudio = ['mp3', 'm4a', 'ogg', 'oga', 'opus', 'aac', 'wav', 'flac', 'mpeg'].includes(String(file.ext || '').toLowerCase());
    const r = await tg(env, isAudio ? 'sendAudio' : 'sendDocument', isAudio
      ? { chat_id: chatId, audio: file.file_id, caption: cap, duration: Number(file.dur) || 0,
          performer: String(file.performer || '').slice(0, 64), title: String(file.title || name).slice(0, 64), protect_content: protect }
      : { chat_id: chatId, document: file.file_id, caption: cap, protect_content: protect });
    if (r && r.ok) return { ok: true, delivered: 'file', result: r.result, fileId: isAudio ? (r.result && r.result.audio && r.result.audio.file_id) : (r.result && r.result.document && r.result.document.file_id) };
  }
  // 2) Not indexed yet: copy the message out of the storage channel, then out of
  //    the source channel. Both are server-side copies: nothing is downloaded.
  const store = await storeChannel(env);
  // The owner's rule: serve from our own channel only. A file that is not
  // stored yet is not downloadable — never fall back to the source channel.
  const tries = [];
  if (file.store_msg && store) tries.push([store, file.store_msg]);
  for (const [ch, mid] of tries) {
    const r = await tg(env, 'copyMessage', { chat_id: chatId, from_chat_id: '@' + ch, message_id: mid, protect_content: protect });
    if (r && r.ok) {
      try {
        const id2 = r.result && r.result.message_id;
        if (id2) await tg(env, 'editMessageCaption', { chat_id: chatId, message_id: id2, caption: fileCaption({ file_name: name, title: file.title, ext: file.ext }, env) });
      } catch (e) {}
      const got = r.result || {};
      const fid2 = (got.audio && got.audio.file_id) || (got.document && got.document.file_id) || '';
      return { ok: true, delivered: 'copy', result: got, fileId: fid2 };
    }
    console.error('audio copy failed:', ch, mid, (r && r.description) || '');
  }
  const bigNote = tooBig
    ? '\n\n⚠️ الملف أكبر من حد تليجرام لإرسال الملفات من البوت (٥٠ ميجا)، فبنبعتلك الرابط المباشر بدل الملف.'
    : '';
  const linkRes = await tg(env, 'sendMessage', {
    chat_id: chatId,
    text: `🎧 ${name.replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/_+/g, ' ')}\n📎 ${fmtSize(file.size_bytes)}\n\nالملف موجود في قناة الكتب الصوتية:${bigNote}`,
    reply_markup: { inline_keyboard: [[{ text: '⬇️ فتح الملف في القناة', url: file.link || ('https://t.me/' + (file.ch || AUDIO_CH) + '/' + file.msg) }]] },
  });
  return { ok: Boolean(linkRes && linkRes.ok), delivered: 'link', result: linkRes && linkRes.result };
}

// ---------- crawler ingest ----------
async function handleIngest(env, request) {
  const auth = request.headers.get('authorization') || '';
  // Fail closed: without a configured secret, "Bearer undefined" must not pass.
  if (!env.INGEST_SECRET || !secretEq(auth, 'Bearer ' + env.INGEST_SECRET)) return json({ error: 'unauthorized' }, 401, false);
  const url = new URL(request.url);

  if (request.method === 'GET' && url.pathname === '/ingest/export-jobs') {
    const rows = await env.DB.prepare("SELECT id, url, channel FROM export_jobs WHERE status = 'pending' ORDER BY id LIMIT 5").all();
    return json({ jobs: rows.results || [] }, 200, false);
  }
  if (request.method === 'POST' && url.pathname === '/ingest/export-jobs/done') {
    const b2 = await request.json().catch(() => ({}));
    await env.DB.prepare('UPDATE export_jobs SET status = ?, note = ?, done_at = datetime(\'now\') WHERE id = ?')
      .bind(String(b2.status || 'done'), String(b2.note || '').slice(0, 300), Number(b2.id) || 0).run();
    return json({ ok: true }, 200, false);
  }

  if (request.method === 'GET' && url.pathname === '/ingest/sources') {
    const rows = await env.DB.prepare(
      'SELECT username, last_message_id, bot_member, backfill_cursor FROM channels WHERE active = 1 ORDER BY username'
    ).all();
    return json({ channels: rows.results || [] }, 200, false);
  }

  // Which storage channel the forwarder fills, and how far it has got.
  if (request.method === 'POST' && url.pathname === '/ingest/audio/store-channel') {
    const b = await request.json().catch(() => ({}));
    const u = String(b.username || '').replace(/^@/, '').trim();
    if (!u) return json({ error: 'bad username' }, 400, false);
    await env.DB.prepare("INSERT INTO settings(key, value) VALUES('audio_store_channel', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(u).run();
    return json({ ok: true, channel: u }, 200, false);
  }

  // The next source messages that still have no stored copy, in source order:
  // the forwarder asks for a page, forwards it, reports back, asks again. A
  // restart therefore resumes exactly where it stopped.
  if (request.method === 'GET' && url.pathname === '/ingest/fid') {
    const smid = Number(url.searchParams.get('smid') || 0);
    const fid = Number(url.searchParams.get('id') || 0);
    const out = {};
    if (smid) { try { out.store = await env.DB.prepare('SELECT * FROM audio_store WHERE store_msg = ?').bind(smid).first(); } catch (e) { out.storeErr = String(e).slice(0, 80); } }
    if (fid) { try { out.file = await env.DB.prepare('SELECT id, file_id, size_bytes, file_name FROM files WHERE id = ?').bind(fid).first(); } catch (e) { out.fileErr = String(e).slice(0, 80); } }
    if (url.searchParams.get('pick')) {
      try {
        out.pick = await env.DB.prepare("SELECT id, file_id, size_bytes, file_name FROM files WHERE file_id <> '' AND size_bytes > 100000 AND size_bytes < 15000000 LIMIT 1").first();
        out.audio = await env.DB.prepare("SELECT COUNT(*) AS c FROM audio_files").first();
        out.audioWith = await env.DB.prepare("SELECT COUNT(*) AS c FROM audio_files WHERE file_id <> ''").first();
        out.audioPick = await env.DB.prepare("SELECT id, book_id, file_id, size_bytes FROM audio_files WHERE file_id <> '' AND size_bytes < 15000000 LIMIT 1").first();
      } catch (e) { out.pickErr = String(e).slice(0, 100); }
    }
    // مفيش صفوف مستخدمين ولا أي مفتاح settings من هنا: المسار ده لخط الرفع بس.
    return json(out);
  }

  if (url.pathname === '/ingest/setcommands') {
    try {
    if (!ingestOk(env, request)) return json({ error: 'nope' }, 403);
    const def = [
      { command: 'start', description: 'ابدأ من هنا' },
      { command: 'channel', description: 'قناة الكتب' },
      { command: 'help', description: 'المساعدة' },
    ];
    const adm = def.concat([
      { command: 'admin', description: 'لوحة التحكم' },
      { command: 'del', description: 'حذف كتاب من المكتبة' },
    ]);
    const out = { admins: [] };
    try { out.default = (await tg(env, 'setMyCommands', { commands: def })).ok; } catch (e) { out.default = false; }
    const owners = [];
    if (env.OWNER_ID) owners.push(String(env.OWNER_ID));
    for (const uid of [...new Set(owners)]) {
      try {
        const r = await tg(env, 'setMyCommands', { commands: adm, scope: { type: 'chat', chat_id: Number(uid) } });
        out.admins.push({ uid, ok: !!r.ok });
      } catch (e) { out.admins.push({ uid, ok: false }); }
    }
    return json(out);
    } catch (e) { return json({ error: String((e && e.message) || e).slice(0, 120) }, 500); }
  }

  if (request.method === 'GET' && url.pathname === '/ingest/dl-stats') {
    if (!ingestOk(env, request)) return json({ error: 'nope' }, 403);
    try {
      // ثلاث عدّادات على الجدول كله = ~١.٨ مليون قراءة في الاستدعاء الواحد.
      // بتتحسب مرة كل ٧ أيام وبتتخزن، أو فورًا بـ?refresh=1.
      const force = url.searchParams.get('refresh') === '1';
      const files0 = await d1FilesCount(env).catch(() => 0);
      let st = null;
      if (!force) { try { const raw = await env.AUDIO_KV.get('dl:stats'); if (raw) st = JSON.parse(raw); } catch (e) { st = null; } }
      if (!st || force || !(Date.now() / 1000 - Number(st.at || 0) < 604800)) {
        const b = await env.DB.prepare("SELECT COUNT(*) AS c FROM files WHERE file_id IS NOT NULL AND file_id <> ''").first();
        const c2 = await env.DB.prepare("SELECT COUNT(*) AS c FROM files WHERE file_id IS NOT NULL AND file_id <> '' AND size_bytes > 0 AND size_bytes <= 20971520").first();
        st = { at: Math.floor(Date.now() / 1000), with_file_id: b.c, streamable: c2.c };
        try { if (env.AUDIO_KV) await env.AUDIO_KV.put('dl:stats', JSON.stringify(st)); } catch (e) {}
      }
      return json({ files: files0, with_file_id: st.with_file_id, streamable: st.streamable, cached_at: st.at });
    } catch (e) { return json({ error: String(e).slice(0, 120) }, 500); }
  }

  if (request.method === 'GET' && url.pathname === '/ingest/audio/resolve') {
    const bId = parseInt(url.searchParams.get('book') || '0', 10);
    const fId = parseInt(url.searchParams.get('file') || '0', 10);
    const row = await audioFileInBook(env, bId, fId);
    if (!row) return json({ found: false, book: bId, file: fId }, 200, false);
    return json({ found: true, book: bId, file: fId,
      file_id_in_row: Number(row.id) || 0, book_id_in_row: Number(row.book_id) || 0,
      size_bytes: Number(row.size_bytes) || 0, size: fmtSize(Number(row.size_bytes) || 0),
      store_msg: Number(row.store_msg) || 0, store_ch: row.store_ch || '', title: row.title || '', file_name: row.file_name || '' }, 200, false);
  }

  if (request.method === 'GET' && url.pathname === '/ingest/audio/manifest') {
    const ch = String(url.searchParams.get('channel') || AUDIO_CH);
    const limit = Math.min(2000, Math.max(1, parseInt(url.searchParams.get('limit') || '200', 10) || 200));
    const rows = await env.DB.prepare(
      'SELECT msg, ord, size_bytes, title, performer, descr, file_name, ext, dur FROM audio_files WHERE ch = ? AND store_msg = 0 ORDER BY msg LIMIT ?'
    ).bind(ch, limit).all();
    // Covers travel the same way: forwarded into the storage channel, so the bot
    // gets their file_id and /cover/<id> can serve them.
    const covs = await env.DB.prepare(
      'SELECT cover_msg FROM audio_books WHERE ch = ? AND cover_msg > 0 AND cover_msg_store = 0 ORDER BY cover_msg LIMIT 200'
    ).bind(ch).all();
    const done = await env.DB.prepare('SELECT COUNT(*) AS c FROM audio_files WHERE ch = ? AND store_msg > 0').bind(ch).first();
    const total = await env.DB.prepare('SELECT COUNT(*) AS c FROM audio_files WHERE ch = ?').bind(ch).first();
    return json({
      items: rows.results || [], covers: (covs.results || []).map(r => r.cover_msg),
      done: (done && done.c) || 0, total: (total && total.c) || 0,
    }, 200, false);
  }

  // The forwarder reports the storage message id it got for each source
  // message; the bot's own file_id (from the storage channel post) is attached
  // in the same step when it has arrived already.
  if (request.method === 'POST' && url.pathname === '/ingest/audio-store') {
    const b = await request.json().catch(() => null);
    if (!b || !Array.isArray(b.pairs)) return json({ error: 'bad body' }, 400, false);
    const ch = String(b.channel || AUDIO_CH);
    let n = 0, withId = 0;
    for (const pr of b.pairs.slice(0, 300)) {
      const src = Number(pr.src) || 0, store = Number(pr.store) || 0;
      if (!src || !store) continue;
      const st = await env.DB.prepare('SELECT file_id FROM audio_store WHERE store_msg = ?').bind(store).first();
      const fid = (st && st.file_id) || '';
      const r = await env.DB.prepare('UPDATE audio_files SET store_msg = ?, file_id = ? WHERE ch = ? AND msg = ?')
        .bind(store, fid, ch, src).run();
      if (r && r.meta && r.meta.changes > 0) n++;
      // A cover post is not an audio file: it updates the book instead.
      const c = await env.DB.prepare('UPDATE audio_books SET cover_msg_store = ?, cover_file_id = ? WHERE ch = ? AND cover_msg = ?')
        .bind(store, fid, ch, src).run();
      if (c && c.meta && c.meta.changes > 0) n++;
      if (fid) withId++;
    }
    if (n) await addWriteUsage(env, n);
    return json({ ok: true, updated: n, with_file_id: withId }, 200, false);
  }

  // ---- audiobooks ingest (scripts/audio_catalog.py + audio_ingest.py) ----
  // Chunked on purpose: the caller posts a few dozen books per request, so no
  // single call runs long enough to hit a Worker limit, and a re-run is cheap
  // because a book whose file count and total size already match is skipped.
  if (request.method === 'POST' && url.pathname === '/ingest/audio') {
    if (!(await mayWriteNonEssential(env))) {
      return json({ error: 'write_budget', books: 0 }, 429, false);
    }
    const b = await request.json().catch(() => null);
    if (!b || !Array.isArray(b.books)) return json({ error: 'bad body' }, 400, false);
    const ch = String(b.channel || AUDIO_CH);
    let books = 0, files = 0, skipped = 0, writes = 0;
    for (const bk of b.books.slice(0, 60)) {
      const first = Number(bk.first_msg) || 0;
      if (!first) continue;
      const fl = Array.isArray(bk.files) ? bk.files.filter(f => Number(f.msg) > 0) : [];
      if (!fl.length) continue;
      const totalSize = fl.reduce((a, f) => a + (Number(f.size) || 0), 0);
      const totalDur = fl.reduce((a, f) => a + (Number(f.dur) || 0), 0);
      const prev = await env.DB.prepare('SELECT id, files_count, total_size FROM audio_books WHERE ch = ? AND first_msg = ?').bind(ch, first).first();
      if (prev && Number(prev.files_count) === fl.length && Number(prev.total_size) === totalSize) { skipped++; continue; }
      const title = String(bk.title || '').slice(0, 300) || ('كتاب صوتي ' + first);
      const header = String(bk.header || '').slice(0, 1500);
      await env.DB.prepare(
        `INSERT INTO audio_books(ch, first_msg, cover_msg, title, title_norm, author, header, date, files_count, total_size, total_dur)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(ch, first_msg) DO UPDATE SET
           cover_msg = CASE WHEN excluded.cover_msg > 0 THEN excluded.cover_msg ELSE audio_books.cover_msg END,
           title = excluded.title, title_norm = excluded.title_norm, author = excluded.author,
           header = excluded.header, date = excluded.date, files_count = excluded.files_count,
           total_size = excluded.total_size, total_dur = excluded.total_dur`
      ).bind(ch, first, Number(bk.cover_msg) || 0, title, norm(title), String(bk.author || '').slice(0, 200),
        header, String(bk.date || '').slice(0, 30), fl.length, totalSize, totalDur).run();
      writes++;
      const row = await env.DB.prepare('SELECT id FROM audio_books WHERE ch = ? AND first_msg = ?').bind(ch, first).first();
      const bid = row && row.id;
      if (!bid) continue;
      // Rows are upserted, never wiped: store_msg/file_id record hours of upload
      // work and must survive a catalog refresh. Only rows the catalog no longer
      // has for this book are dropped.
      const keep = fl.map(f => Number(f.msg) || 0).filter(Boolean);
      let ord = 0;
      for (let i = 0; i < fl.length; i += 20) {
        const stmts = fl.slice(i, i + 20).map(f => env.DB.prepare(
          `INSERT INTO audio_files(book_id, ch, msg, ord, title, performer, descr, file_name, ext, size_bytes, dur, link)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(ch, msg) DO UPDATE SET
             book_id = excluded.book_id, ord = excluded.ord, title = excluded.title,
             performer = excluded.performer, descr = excluded.descr, file_name = excluded.file_name,
             ext = excluded.ext, size_bytes = excluded.size_bytes, dur = excluded.dur, link = excluded.link`
        ).bind(bid, ch, Number(f.msg) || 0, ord++, String(f.title || '').slice(0, 300), String(f.performer || '').slice(0, 200),
          String(f.descr || '').slice(0, 1500), String(f.file_name || '').slice(0, 400), String(f.ext || '').slice(0, 12),
          Number(f.size) || 0, Number(f.dur) || 0, `https://t.me/${ch}/${Number(f.msg) || 0}`));
        await env.DB.batch(stmts);
      }
      if (keep.length) {
        const marks = keep.map(() => '?').join(',');
        await env.DB.prepare(`DELETE FROM audio_files WHERE book_id = ? AND msg NOT IN (${marks})`)
          .bind(bid, ...keep).run();
      }
      files += fl.length;
      writes += fl.length + 1;
      books++;
    }
    try {
      const c = await env.DB.prepare('SELECT COUNT(*) AS c FROM audio_books').first();
      await env.DB.prepare("INSERT INTO settings(key, value) VALUES('audio_books_count', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(String((c && c.c) || 0)).run();
    } catch (e) {}
    if (writes) await addWriteUsage(env, writes);
    return json({ ok: true, books, files, skipped }, 200, false);
  }

  // Cover file ids: the covers live in the source channel and the bot cannot
  // read an old post, so they are pulled once (scripts/audio_covers.py) and
  // stored here; /cover/<book id> then serves the picture from the edge cache.
  if (request.method === 'POST' && url.pathname === '/ingest/audio-covers') {
    const b = await request.json().catch(() => null);
    if (!b || !Array.isArray(b.covers)) return json({ error: 'bad body' }, 400, false);
    const ch = String(b.channel || AUDIO_CH);
    let n = 0;
    for (const c of b.covers.slice(0, 200)) {
      const first = Number(c.book) || 0;
      const fid = String(c.file_id || '');
      if (!first || !fid) continue;
      const r = await env.DB.prepare('UPDATE audio_books SET cover_file_id = ? WHERE ch = ? AND first_msg = ?').bind(fid, ch, first).run();
      if (r && r.meta && r.meta.changes > 0) n++;
    }
    if (n) await addWriteUsage(env, n);
    return json({ ok: true, updated: n }, 200, false);
  }

  if (request.method !== 'POST') return json({ error: 'method' }, 405, false);
  if (!(await mayWriteNonEssential(env))) {
    // Daily write budget reached: stop ingesting rather than burn the reserve
    // the control panel and the bot need. Search keeps working from the snapshot.
    return json({ error: 'write_budget', added: 0, message: 'daily D1 write budget reached; ingest paused until 00:00 UTC' }, 429, false);
  }
  const body = await request.json().catch(() => null);
  if (!body || !Array.isArray(body.items)) return json({ error: 'bad body' }, 400, false);
  const channel = String(body.channel || '').toLowerCase();
  const ingestSettings = await getSettings(env).catch(() => null);
  if (!ingestOpen(ingestSettings) && !sourceAllowed(channel)) return json({ error: 'source_not_allowed', channel, added: 0 }, 403, false);
  let added = 0;
  for (const it of body.items.slice(0, 500)) {
    const title = String(it.title || '').slice(0, 300);
    if (!title || !it.message_id) continue;
    const delivery = it.file_id ? 'copy' : (body.bot_member ? 'copy' : 'link');
    const r = await upsertFile(env, {
      title, file_name: String(it.file_name || '').slice(0, 500), author: String(it.author || '').slice(0, 200),
      ext: String(it.ext || '').toLowerCase(), size_bytes: Number(it.size_bytes) || 0,
      channel, message_id: Number(it.message_id),
      link: `https://t.me/${channel}/${it.message_id}`,
      file_id: String(it.file_id || ''), delivery,
    });
    if (r && r.meta && r.meta.changes > 0) added++;
  }
  if (channel && body.backfill_cursor) {
    await env.DB.prepare('UPDATE channels SET backfill_cursor = CASE WHEN backfill_cursor = 0 THEN ? ELSE MIN(backfill_cursor, ?) END WHERE username = ?')
      .bind(Number(body.backfill_cursor), Number(body.backfill_cursor), channel).run();
  }
  if (channel && body.last_message_id) {
    await env.DB.prepare(
      'UPDATE channels SET last_message_id = MAX(last_message_id, ?) WHERE username = ?'
    ).bind(Number(body.last_message_id), channel).run();
  }
  if (channel && added > 0) {
    await env.DB.prepare('UPDATE channels SET file_count = file_count + ? WHERE username = ?').bind(added, channel).run();
  }
  // Account for the bulk writes (insert + FTS index row) so the budget guard
  // knows how much of the daily allowance the crawler used.
  if (added > 0) await addWriteUsage(env, added * 2);
  if (added > 0) await markSync(env);
  return json({ ok: true, added }, 200, false);
}

// ---------- router ----------
export default {
  async scheduled(event, env, ctx) {
    try {
      await migrate(env);
      if (!snapOn) {
        const rows = await withTimeout(env.DB.prepare(
          "SELECT id FROM broadcasts WHERE status IN ('pending','sending') ORDER BY id LIMIT 3"
        ).all(), 3000);
        for (const r of rows.results || []) ctx.waitUntil(runBroadcastChunk(env, r.id, 25));
        if (new Date().getUTCMinutes() % 30 === 0) ctx.waitUntil(recheckMemberships(env));
        if (new Date().getUTCMinutes() % 10 === 3) ctx.waitUntil(retryPendingExports(env).catch(() => {}));
        ctx.waitUntil(drainIngestRetry(env).catch(() => {}));
      }
    } catch (e) { snapNote(); console.error('scheduled failed:', (e && e.stack) || e); }
  },

  async fetch(request, env, ctx) {
    RL_ENV = env;   // عدّاد الطلبات بيحتاج الـKV لعلم الحجب
    try {
      return await handleFetch(request, env, ctx);
    } catch (e) {
      // Log the detail, never ship a stack trace to the caller.
      console.error('fetch failed:', (e && e.stack) || e);
      return json({ error: 'internal' }, 500, false);
    }
  },
};

// Full-table COUNT(*) reads are expensive on D1 (one row read per row); the
// monitor polls this route, so keep the numbers for five minutes.
let d1CountsCache = { at: 0, v: null };
// COUNT(*) over files reads every row (about 99k reads per call), and the monitor
// plus the admin page call it all day. The files total moves slowly, so it is
// cached for 6 hours, shared across isolates through the colo cache.
let d1FilesCache = { at: 0, c: null };
let syncStatsCache = { at: 0, v: null };
let lastSyncWrite = 0;
// Stamp the moment a sync actually put books in, at most once every 10 minutes
// so the cron does not spend its write budget on the timestamp itself.
async function markSync(env) {
  const now = Date.now();
  if (now - lastSyncWrite < 10 * 60 * 1000) return;
  lastSyncWrite = now;
  try {
    await env.DB.prepare("INSERT INTO settings(key, value) VALUES('sync:last', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(String(Math.floor(now / 1000))).run();
  } catch (e) {}
}
// Live D1 total: one COUNT(*), cached a minute. Used by /api/stats so the number
// users see is the real catalog and not a snapshot taken days ago.
let liveFilesCache = { at: 0, c: 0 };
async function liveFilesCount(env) {
  if (liveFilesCache.c && Date.now() - liveFilesCache.at < 60 * 1000) return liveFilesCache.c;
  // One number everywhere: the same counter the admin panel shows (snapshot
  // total plus the books bundled in the worker), so users and the panel can
  // never disagree. A raw D1 COUNT(*) is not the catalog: D1 holds a slice.
  let c = Number(await d1FilesCount(env)) || 0;
  if (!c) { d1FilesCache = { at: 0, c: null }; c = Number(await d1FilesCount(env)) || 0; }
  if (c) liveFilesCache = { at: Date.now(), c };
  return c;
}
// عدد ملفات الكتالوج: من العدّاد المحفوظ في settings (بدون COUNT(*) على ١٠٥ ألف
// صف)، وبعدها من السنابشوت. الدالة دي كانت مستخدمة في ٣ مواضع ومش معرّفة خالص،
// فكانت بترمي ReferenceError وتخلي الـisolate في وضع «الداتابيز واقعة».
// كاش مشترك في KV للاستعلامات اللي بتقرا الجدول كله (GROUP BY / MAX على files).
// كل استدعاء ليهم كان بيقرا ~٦٠٤ ألف صف من D1، وده اللي خلى حد القراءة اليومي
// يخلص قبل نص اليوم ويقفل كل الكتابات.
async function kvCached(env, key, ttlSec, fn) {
  try {
    if (env.AUDIO_KV) {
      const raw = await env.AUDIO_KV.get(key);
      if (raw) { const p = JSON.parse(raw); if (p && p.at && (Date.now() / 1000 - Number(p.at)) < ttlSec) return p.v; }
    }
  } catch (e) {}
  let v = null;
  try { v = await fn(); } catch (e) { return null; }
  try { if (env.AUDIO_KV && v != null) await env.AUDIO_KV.put(key, JSON.stringify({ at: Math.floor(Date.now() / 1000), v })); } catch (e) {}
  return v;
}
async function d1FilesCount(env) {
  try {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'files_count'").first();
    const n = Number(row && row.value) || 0;
    if (n > 0) return n;
  } catch (e) { snapNote(); }
  try {
    const m = await snapMeta();
    return Number(m && m.files) || 0;
  } catch (e) { return 0; }
}
// Read-cheap counts. COUNT(*) over files reads every row (~100k per call), and
// the monitor plus the admin page ask for totals all day, so: files comes from
// the maintained settings counter, and the small-table counts are persisted in
// settings and refreshed at most once every 6 hours.
const D1_COUNTS_TTL = 6 * 3600 * 1000;
async function d1Counts(env) {
  if (d1CountsCache.v && Date.now() - d1CountsCache.at < D1_COUNTS_TTL) return d1CountsCache.v;
  const ck = (typeof caches !== 'undefined' && caches.default) ? new Request('https://countcache.internal/d1counts-v2') : null;
  if (ck) {
    try {
      const hit = await caches.default.match(ck);
      if (hit) { const j = await hit.json(); d1CountsCache = { at: Date.now(), v: j }; return j; }
    } catch (e) {}
  }
  const files = await d1FilesCount(env);
  let v = null;
  try {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key='counts_cache'").first();
    if (row && row.value) {
      const j = JSON.parse(row.value);
      if (j && j.at && Date.now() - j.at < D1_COUNTS_TTL) v = { files, users: j.users || 0, searches: j.searches || 0, channels: j.channels || 0 };
    }
  } catch (e) {}
  if (!v) {
    const one = (sql) => env.DB.prepare(sql).first();
    const [users, searches, channels] = await Promise.all([
      one('SELECT COUNT(*) c FROM users'),
      one('SELECT COUNT(*) c FROM searches'),
      one('SELECT COUNT(*) c FROM channels WHERE active = 1'),
    ]);
    v = { files: files || 0, users: users.c || 0, searches: searches.c || 0, channels: channels.c || 0 };
    try {
      await env.DB.prepare("INSERT INTO settings(key, value) VALUES('counts_cache', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .bind(JSON.stringify({ at: Date.now(), users: v.users, searches: v.searches, channels: v.channels })).run();
    } catch (e) {}
  }
  d1CountsCache = { at: Date.now(), v };
  if (ck) { try { await caches.default.put(ck, new Response(JSON.stringify(v), { headers: { 'cache-control': 'max-age=21600' } })); } catch (e) {} }
  return v;
}

let audioIdCache = { at: 0, set: null };
async function audioIdInSnap(id) {
  const now = Date.now();
  if (!audioIdCache.set || now - audioIdCache.at > 300000) {
    let set = new Set();
    try {
      const j = await snapGet('/audio.json');
      for (const b of ((j && j.books) || [])) set.add(Number(b.id));
    } catch (e) { set = new Set(); }
    audioIdCache = { at: now, set };
  }
  return audioIdCache.set.has(Number(id));
}
async function coverServe(env, ctx, bid, kind) {
      if (!Number.isFinite(bid) || bid <= 0) return new Response('', { status: 404 });
      // كتاب محذوف: غلافه مايتعرضش.
      if (kind !== 'audio') { try { if (await delKvHas(env, bid)) return new Response('', { status: 404, headers: { 'cache-control': 'no-store' } }); } catch (e) {} }
      // الصوتيات مساحة أغلفة منفصلة: أرقام الكتب الصوتية بتتصادم مع أرقام كتب
      // PDF، فكان الكتاب الصوتي بياخد غلاف كتاب ورقي.
      if (kind === 'audio') {
        try {
          const akey = 'cover:a:' + bid;
          let afid = '';
          try { afid = (await env.AUDIO_KV.get(akey)) || ''; } catch (e) { afid = ''; }
          // مفتاح الكاش بيشيل بصمة الـfile_id: الغلاف البديل بيظهر فورًا بدل القديم.
          const ckA = new Request('https://tgcover.internal/a/' + bid + (afid ? '/' + String(afid).slice(-12) : ''));
          try { const hitA = await caches.default.match(ckA); if (hitA) return hitA; } catch (e) {}
          if (!afid) {
            try {
              const ab = await env.DB.prepare('SELECT cover_file_id FROM audio_books WHERE id = ?').bind(bid).first();
              afid = (ab && ab.cover_file_id) || '';
            } catch (e) { afid = ''; }
          }
          if (afid) {
            const gfA = await tg(env, 'getFile', { file_id: afid });
            const fpA = gfA && gfA.result && gfA.result.file_path;
            if (fpA) {
              const upA = await fetch('https://api.telegram.org/file/bot' + env.BOT_TOKEN + '/' + fpA);
              if (upA.ok) {
                const resA = new Response(upA.body, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=60, s-maxage=86400', 'x-robots-tag': 'noindex' } });
                try { ctx.waitUntil(caches.default.put(ckA, resA.clone())); } catch (e) {}
                return resA;
              }
            }
          }
        } catch (e) {}
        // مؤقت (أمر الأب ٢٩/١٢): كارت SVG بديل لحد ما كل صوتي ياخد صورته الأصلية،
        // عشان مفيش كتاب يظهر بلا صورة في الميني آب. الاستبدال واحد-بواحد عبر
        // `cover:a:<id>`. لما العدّاد يخلص: شيل الفرع ده وخليه 404 (قاعدة محمد).
        try {
          let b = null;
          try { b = await kvAudioBook(env, bid); } catch (e) { b = null; }
          if (!b) { try { b = await env.DB.prepare('SELECT id, title, author FROM audio_books WHERE id = ?').bind(bid).first(); } catch (e) { b = null; } }
          const t0 = cleanDisplayTitle((b && b.title) || 'كتاب صوتي') || 'كتاب صوتي';
          return bookCover({ id: bid, title: t0, author: String((b && b.author) || ''), ext: 'كتاب صوتي' });
        } catch (e) {}
        return new Response('', { status: 404, headers: { 'cache-control': 'no-store' } });
      }
      // A real cover collected from the book itself (first page) or from the
      // source post's photo wins over anything generated.
      // Telegram-stored cover first: free, unlimited, and independent of the
      // Durable Object space that kept running out.
      try {
        // مفتاح الكاش بيشيل بصمة الـfile_id: لما الغلاف يتبدل بجودة أعلى،
        // الصورة القديمة المتكاشة مايفضلش يخدمها ٢٤ ساعة.
        const fid0 = await coverTgGet(env, bid);
        const ck = new Request('https://tgcover.internal/' + bid + (fid0 ? '/' + String(fid0).slice(-12) : ''));
        try { const hit = await caches.default.match(ck); if (hit) return hit; } catch (e) {}
        const fid = fid0;
        if (fid) {
          const gf = await tg(env, 'getFile', { file_id: fid });
          const fp = gf && gf.result && gf.result.file_path;
          if (fp) {
            const up = await fetch('https://api.telegram.org/file/bot' + env.BOT_TOKEN + '/' + fp);
            if (up.ok) {
              const res = new Response(up.body, {
                headers: {
                  'content-type': 'image/jpeg',
                  'cache-control': 'public, max-age=60, s-maxage=86400',
                  'x-robots-tag': 'noindex',
                },
              });
              try { ctx.waitUntil(caches.default.put(ck, res.clone())); } catch (e) {}
              return res;
            }
          }
        }
      } catch (e) {}
      const stored = await coverGet(env, bid).catch(() => null);
      if (stored) return stored;
      let b = await kvAudioMeta(env, bid);
      if (!b && !(await kvAudioIndex(env))) {
        try { b = await env.DB.prepare('SELECT id, cover_file_id, cover_url FROM audio_books WHERE id = ?').bind(bid).first(); } catch (e) { b = null; }
      }
      if (!b) {
        // Books added from the bot live in D1 only.
        try { b = await env.DB.prepare('SELECT id, title, author, cover_file_id, cover_url FROM audio_books WHERE id = ? AND ch = \'owner\'').bind(bid).first(); } catch (e) { b = null; }
      }
      const xbCover = extraBook(bid);
      if (!b && xbCover && EXTRA_COVER) {
        const bin = Uint8Array.from(atob(EXTRA_COVER), ch => ch.charCodeAt(0));
        return new Response(bin, { headers: { 'content-type': 'image/jpeg', 'cache-control': COVER_CACHE, 'x-robots-tag': 'noindex' } });
      }
      if (!b) {
        // A catalog file (not an audiobook): serve a real cover of its own,
        // generated from its title and cached at the edge.
        const ckBook = new Request('https://bookcover.internal/' + bid);
        try { const hit = await caches.default.match(ckBook); if (hit) return hit; } catch (e) {}
        let row = null;
        try { row = await getFileById(env, bid); } catch (e) { row = null; }
        if (!row) {
          // أحدث الإضافات بتعيش في خريطة recent (مش في D1)، وكانت بترجع 404
          // فالكارت يطلع من غير غلاف خالص. بنرسم غلاف من عنوانها.
          const rec = bid >= NEW_BASE ? recentById(bid) : null;
          if (rec) {
            const res2 = bookCover({ id: bid, title: rec.title || rec.file_name || '', author: rec.author || '', ext: rec.ext || '' });
            try { ctx.waitUntil(caches.default.put(ckBook, res2.clone())); } catch (e) {}
            return res2;
          }
          return new Response('', { status: 404 });
        }
        const res = bookCover(row);
        try { ctx.waitUntil(caches.default.put(ckBook, res.clone())); } catch (e) {}
        return res;
      }
      // The picture itself travels in the KV catalog: the channel scan read it
      // from the source post, so no Bot API file_id and no D1 row is needed.
      if (extraBook(bid) && EXTRA_COVER) {
        const bin = Uint8Array.from(atob(EXTRA_COVER), ch => ch.charCodeAt(0));
        return new Response(bin, { headers: { 'content-type': 'image/jpeg', 'cache-control': COVER_CACHE, 'x-robots-tag': 'noindex' } });
      }
      const autoCover = COVERS_AUTO[String(bid)];
      if (autoCover) {
        const bin = Uint8Array.from(atob(autoCover), ch => ch.charCodeAt(0));
        return new Response(bin, { headers: { 'content-type': 'image/jpeg', 'cache-control': COVER_CACHE, 'x-robots-tag': 'noindex' } });
      }
      const bundledCover = COVERS_EXTRA[String(bid)];
      if (bundledCover) {
        const bin = Uint8Array.from(atob(bundledCover), ch => ch.charCodeAt(0));
        return new Response(bin, { headers: { 'content-type': 'image/jpeg', 'cache-control': COVER_CACHE, 'x-robots-tag': 'noindex' } });
      }
      let coverChunk = (b.cover_chunk !== undefined && b.cover_chunk !== null) ? b.cover_chunk : null;
      if (coverChunk === null) {
        const cmap = await kvGet(env, 'cover:map');
        if (cmap && cmap[String(bid)] !== undefined) coverChunk = cmap[String(bid)];
      }
      if (coverChunk !== null) {
        const ckk = new Request('https://coverkv.internal/' + bid);
        try { const hit = await caches.default.match(ckk); if (hit) return hit; } catch (e) {}
        const pack = await kvGet(env, 'cover:' + coverChunk);
        const b64 = pack && pack[String(bid)];
        if (b64) {
          const bin = Uint8Array.from(atob(b64), ch => ch.charCodeAt(0));
          const res = new Response(bin, {
            headers: {
              'content-type': 'image/jpeg',
              'cache-control': COVER_CACHE,
              'x-robots-tag': 'noindex',
            },
          });
          try { ctx.waitUntil(caches.default.put(ckk, res.clone())); } catch (e) {}
          return res;
        }
      }
      if (b.cover_url) return Response.redirect(b.cover_url, 302);
      if (!b.cover_file_id) return generatedCover(b);
      const ck = new Request('https://covercache.internal/' + encodeURIComponent(b.cover_file_id));
      try { const hit = await caches.default.match(ck); if (hit) return hit; } catch (e) {}
      const gf = await tg(env, 'getFile', { file_id: b.cover_file_id });
      if (!gf || !gf.ok || !gf.result || !gf.result.file_path) return new Response('', { status: 404 });
      const up = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${gf.result.file_path}`);
      if (!up.ok) return new Response('', { status: 404 });
      // Telegram serves photos as application/octet-stream; send an image type
      // so the WebView never has to guess.
      const upType = String(up.headers.get('content-type') || '');
      const res = new Response(up.body, {
        headers: {
          'content-type': upType.startsWith('image/') ? upType : 'image/jpeg',
          'cache-control': COVER_CACHE,
          'x-robots-tag': 'noindex',
        },
      });
      try { ctx.waitUntil(caches.default.put(ck, res.clone())); } catch (e) {}
      return res;
    
}

async function handleFetch(request, env, ctx) {
    if (env.SNAPSHOT_BASE) SNAP_BASE = env.SNAPSHOT_BASE;
    // Migrate off the reply path: never block a webhook ack or an API answer on DDL.
    defer(ctx, migrate(env).then(() => {}, (e) => { snapNote(); }));
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') return json({ ok: true }, 200);

    if (path === '/health') return json({ ok: true, service: 'islamic-library', build: 'u-20261227' }, 200, false);

    // Direct download: streams the file straight from Telegram (Bot API getFile)
    // so a tap on "تحميل" saves it without opening the bot. The Bot API cannot
    // download files over 20 MB, so bigger ones fall back to the bot deep link.
    // Book covers: the photo lives in the source channel. The bot cannot read an
    // old channel post, so the cover's file_id is recorded once by the ingest
    // (scripts/audio_covers.py) and served from here, cached at the edge.
    if (path.startsWith('/cover/audio/') || path.startsWith('/cover/book/')) {
      // مساحتان منفصلتان لنفس الرقم: غلاف الصوتي مش غلاف الكتاب.
      const wantAudio = path.startsWith('/cover/audio/');
      const sid = parseInt(path.split('/').pop(), 10);
      if (!Number.isFinite(sid) || sid <= 0) return new Response('', { status: 404 });
      let isAudio = false;
      try {
        if (await kvAudioMeta(env, sid)) isAudio = true;
        else {
          const ar = await env.DB.prepare('SELECT 1 AS x FROM audio_books WHERE id = ?').bind(sid).first();
          isAudio = !!ar;
        }
      } catch (e) { isAudio = false; }
      if (wantAudio && !isAudio) {
        // الكتب الصوتية اللي مالهاش صف في D1 لسه كتب صوتية: بنتحقق من لقطة الصوت.
        try { if (await audioIdInSnap(sid)) isAudio = true; } catch (e) {}
      }
      if (wantAudio !== isAudio) return new Response('', { status: 404, headers: { 'cache-control': 'no-store' } });
      return coverServe(env, ctx, sid, wantAudio ? 'audio' : 'book');
    }

    if (path.startsWith('/cover/')) {
      const bid0 = parseInt(path.slice(7), 10);
      if (!Number.isFinite(bid0) || bid0 <= 0) return new Response('', { status: 404 });
      return coverServe(env, ctx, bid0, 'book');
    }

    if (path.startsWith('/d/')) {
      const did = parseInt(path.slice(3), 10);
      const botDeep = `${env.BOT_USERNAME ? 'https://t.me/' + env.BOT_USERNAME : 'https://t.me/ISLAMIC_BOOKS_LIBRbot'}?start=dl_${did}`;
      const noFile = (msg) => new Response(msg, { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
      if (!Number.isFinite(did) || did <= 0) return noFile('ملف غير معروف');
      let row = null;
      try { row = await getFileById(env, did); } catch (e) { row = null; }
      // A storage-channel book has no Bot API file_id: the only way to hand it
      // over is the bot copying it into the chat. Never bounce the user into a
      // t.me deep link (that opens Telegram X instead of delivering the file).
      const storageBook = did >= NEW_BASE || (row && String(row.channel || '') === '6015972238');
      if (storageBook) {
        // There is no user identity on this route, so it cannot send anything
        // itself. Say where the file comes from instead of bouncing the tap
        // into another app.
        return noFile('الملف بيتبعت من البوت جوه المحادثة');
      }
      if (!row || !row.file_id) return noFile('الملف بيتبعت من البوت جوه المحادثة');
      if (Number(row.size_bytes || 0) > 19 * 1024 * 1024) return noFile('الملف كبير — بيتبعت من البوت جوه المحادثة');
      const gf = await tg(env, 'getFile', { file_id: row.file_id });
      if (!gf || !gf.ok || !gf.result || !gf.result.file_path) return noFile('الملف بيتبعت من البوت جوه المحادثة');
      const upstream = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${gf.result.file_path}`);
      if (!upstream.ok) return noFile('تعذّر جلب الملف');
      // The saved file keeps the book's real name: no underscores, no stray
      // separators, only the characters a file system rejects are replaced.
      const clean = String(row.file_name || row.title || ('book-' + did))
        .replace(/[\\/:*?"<>|\r\n]+/g, ' ').replace(/_+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || ('book-' + did);
      return new Response(upstream.body, {
        headers: {
          'content-type': upstream.headers.get('content-type') || 'application/octet-stream',
          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(clean)}`,
          'cache-control': 'private, max-age=300',
          'x-robots-tag': 'noindex',
        },
      });
    }

    // Deep health for the monitor: bot-side facts the public endpoints cannot
    // show (Telegram webhook backlog + last delivery error), real search
    // latency, and catalog/D1 counts. Read-only, key-gated.
    if (path === '/health/deep') {
      // مفيش مفتاح في الملف خالص: الوصول للمالك بس عن طريق initData الموقّع.
      const _u = await apiUser(env, request).catch(() => null);
      if (!_u || String(_u.id) !== String(env.OWNER_ID)) return json({ error: 'unauthorized' }, 401, false);
      const out = { ok: true, at: Math.floor(Date.now() / 1000) };
      try {
        const wh = await tg(env, 'getWebhookInfo', {});
        const r = wh && wh.result;
        out.webhook = r ? {
          // The webhook URL is the bot's update endpoint: report only where it
          // lives, never the secret path (this endpoint's key is in a public repo).
          url: String(r.url || '').replace(/\/tg\/[^/]+$/, '/tg/***'),
          pending_update_count: r.pending_update_count || 0,
          last_error_date: r.last_error_date || null,
          last_error_message: r.last_error_message || null,
          max_connections: r.max_connections || null,
        } : { error: 'no_result' };
      } catch (e) { out.webhook = { error: String((e && e.message) || e).slice(0, 200) }; }
      // No `q`: the last query belongs to a user, not to a health report.
      out.search = { last_ms: lastSearch.ms, last_at: lastSearch.at, results: lastSearch.results, base: snapOn ? 'd1_down_snapshot_only' : 'snapshot', d1_down: snapOn };
      try {
        const meta = await snapMeta();
        out.catalog = { files: meta.files || 0, channels: meta.channels || 0, generated_at: meta.generated_at || 0, chunks: meta.chunks || 0 };
      } catch (e) { out.catalog = { error: 'snapshot_unreachable' }; }
      try { out.d1 = await d1Counts(env); } catch (e) { out.d1 = { error: 'db_unavailable' }; }
      // Cheap by construction: no COUNT(*) over files, and the small-table
      // counts are persisted in settings and refreshed at most every 6 hours.
      out.light = { counts: 'settings_cache', files_count_source: 'settings.files_count', count_star_on_files: false };
      out.write_budget = { used: await writeUsed(env), cap: D1_WRITE_CAP, limit: WRITE_BUDGET, blocked: !(await mayWriteNonEssential(env)) };
      return json(out, 200, false);
    }

    const wa = await webhookAuth(env);
    const isNewHook = Boolean(wa) && path === wa.path;
    const isLegacyHook = Boolean(env.WEBHOOK_SECRET) && path === `/tg/${env.WEBHOOK_SECRET}`
      && env.ALLOW_LEGACY_WEBHOOK === '1';  // transition only; off in production
    if (request.method === 'POST' && (isNewHook || isLegacyHook)) {
      const hdr = request.headers.get('x-telegram-bot-api-secret-token') || '';
      if (!(isNewHook && secretEq(hdr, wa.token)) && !isLegacyHook) return json({ ok: false }, 401, false);
      const update = await request.json().catch(() => null);
      try { if (env.AUDIO_KV) await env.AUDIO_KV.put('dbg:wh', JSON.stringify({ at: Date.now(), keys: update ? Object.keys(update) : null, cap: update && update.channel_post ? String(update.channel_post.caption || '').slice(0, 20) : '' })); } catch (e) {}
      if (update) ctx.waitUntil(handleUpdate(env, update, ctx).catch(async e => {
        console.error('handleUpdate failed:', (e && e.stack) || e);
        // never stay silent: a user text message that crashed gets a plain retry notice
        try {
          const m = update.message;
          if (m && m.chat && m.chat.type === 'private' && m.text && !m.text.startsWith('/')) {
            await tg(env, 'sendMessage', { chat_id: m.chat.id, text: '⚠️ حدث خطأ مؤقت أثناء البحث. أعد إرسال اسم الكتاب بعد لحظات من فضلك.' });
          }
        } catch (e2) {}
      }));
      return json({ ok: true }, 200, false);
    }

    if (path === '/ingest/cover') {
      const url0 = new URL(request.url);
      if (!ingestOk(env, request)) return json({ error: 'nope' }, 403);
      if (request.method === 'GET') {
        const cid = Number(url0.searchParams.get('id')) || 0;
        const stub = await coverDo(env);
        if (!stub) return json({ ok: false });
        const r = await stub.fetch('https://fav/cover-has?id=' + cid);
        return new Response(r.body, { headers: { 'content-type': 'application/json' } });
      }
      const body0 = await request.json().catch(() => ({}));
      const cid = Number(body0.id) || 0;
      if (!cid) return json({ ok: false, error: 'bad_id' }, 400);
      let fid = String(body0.file_id || '');
      // No file_id? Put the JPEG on Telegram once and keep only its id.
      if (!fid && body0.b64) {
        try {
          const bytes = Uint8Array.from(atob(String(body0.b64)), ch => ch.charCodeAt(0));
          if (!bytes.byteLength || bytes.byteLength > 4 * 1024 * 1024) return json({ ok: false, error: 'bad_size' }, 400);
          const fd = new FormData();
          fd.append('chat_id', String(env.COVER_CHAT || BOOKS_STORE_CHAT));
          fd.append('disable_notification', 'true');
          fd.append('photo', new Blob([bytes], { type: 'image/jpeg' }), 'cover-' + cid + '.jpg');
          const up = await fetch('https://api.telegram.org/bot' + env.BOT_TOKEN + '/sendPhoto', { method: 'POST', body: fd });
          const uj = await up.json().catch(() => null);
          const ph = uj && uj.ok && uj.result && Array.isArray(uj.result.photo) ? uj.result.photo[uj.result.photo.length - 1] : null;
          fid = (ph && ph.file_id) || '';
        } catch (e) { fid = ''; }
      }
      if (!fid) return json({ ok: false, error: 'no_file_id' }, 500);
      if (!(await coverTgPut(env, cid, fid))) return json({ ok: false, error: 'db', detail: coverTgErr }, 500);
      return json({ ok: true, id: cid, file_id: fid });
    }

    if (path === '/ingest/coverdel') {
      const url0 = new URL(request.url);
      if (!ingestOk(env, request)) return json({ error: 'nope' }, 403);
      const stub = await coverDo(env);
      if (!stub) return json({ ok: false }, 500);
      // دفعة واحدة: ?ids=1,2,3 — أسرع بكتير من نداء لكل غلاف (تنضيف مساحة الـDO).
      const many = String(url0.searchParams.get('ids') || '').trim();
      if (many) {
        const list = many.split(',').map(x => Number(x)).filter(x => x > 0).slice(0, 600);
        let okN = 0;
        for (const one of list) {
          try {
            const rr = await stub.fetch('https://fav/cover-del?id=' + one);
            const jj = await rr.json().catch(() => null);
            if (jj && jj.ok) okN++;
          } catch (e) {}
        }
        return json({ ok: true, deleted: okN, asked: list.length });
      }
      const r = await stub.fetch('https://fav/cover-del?id=' + (Number(url0.searchParams.get('id')) || 0));
      return new Response(r.body, { headers: { 'content-type': 'application/json' } });
    }

    if (path === '/ingest/coverids') {
      const url0 = new URL(request.url);
      if (!ingestOk(env, request)) return json({ error: 'nope' }, 403);
      const stub = await coverDo(env);
      if (!stub) return json({ ok: false }, 500);
      const r = await stub.fetch('https://fav/cover-ids');
      return new Response(r.body, { headers: { 'content-type': 'application/json' } });
    }

    // Which ids already have a cover: the cover worker skips them instead of
    // re-uploading the same photo on every pass.
    if (path === '/ingest/coverids') {
      const u0 = new URL(request.url);
      if (!ingestOk(env, request)) return json({ error: 'nope' }, 403);
      const stub0 = await coverDo(env);
      if (!stub0) return json({ ok: false }, 500);
      const r0 = await stub0.fetch('https://fav/cover-ids');
      return new Response(r0.body, { headers: { 'content-type': 'application/json' } });
    }
    if (path === '/ingest/coverstats') {
      const url0 = new URL(request.url);
      if (!ingestOk(env, request)) return json({ error: 'nope' }, 403);
      const stub = await coverDo(env);
      if (!stub) return json({ ok: false }, 500);
      const r = await stub.fetch('https://fav/cover-stats');
      return new Response(r.body, { headers: { 'content-type': 'application/json' } });
    }

    if (path === '/ingest/cover-size') {
      const url1 = new URL(request.url);
      if (!ingestOk(env, request)) return json({ error: 'nope' }, 403);
      const stub = await coverDo(env);
      if (!stub) return json({ ok: false }, 500);
      const r = await stub.fetch('https://fav/size');
      return new Response(r.body, { headers: { 'content-type': 'application/json' } });
    }

    if (path.startsWith('/ingest')) return handleIngest(env, request);


    if (path.startsWith('/f/')) return handleFileStream(env, request);

    if (path.startsWith('/api/')) return handleApi(env, request, path, ctx);

    return json({ error: 'not found' }, 404, false);
}

export { volInfo, volSort, smartQueries, stripLeadingBookWord, isBlockedQuery };

// ============================================================================
// Favourites store: one SQLite-backed Durable Object for all users.
// Ops: load (has this user been migrated?), save (replace the whole list).
// ============================================================================
export class FavStore {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    const sql = state.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS fav (uid TEXT NOT NULL, id INTEGER NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (uid, id))');
    sql.exec('CREATE TABLE IF NOT EXISTS meta (uid TEXT PRIMARY KEY, migrated INTEGER NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS gone (uid TEXT NOT NULL, id INTEGER NOT NULL, PRIMARY KEY (uid, id))');
    sql.exec('CREATE TABLE IF NOT EXISTS covers (id INTEGER PRIMARY KEY, jpeg BLOB NOT NULL, kind TEXT, at INTEGER)');
  }
  async fetch(request) {
    const u = new URL(request.url);
    const sqlc = this.state.storage.sql;
    if (u.pathname === '/size') {
      let db = 0;
      try { db = sqlc.databaseSize || 0; } catch (e) {}
      let pages = {};
      try { const r1 = [...sqlc.exec('PRAGMA page_count')][0]; const r2 = [...sqlc.exec('PRAGMA freelist_count')][0]; const r3 = [...sqlc.exec('PRAGMA page_size')][0];
        pages = { page_count: Number(Object.values(r1)[0] || 0), freelist: Number(Object.values(r2)[0] || 0), page_size: Number(Object.values(r3)[0] || 0) }; } catch (e) { pages = { err: String(e).slice(0, 80) }; }
      let tot = { c: 0, bytes: 0 }, byKind = [];
      try { const r = [...sqlc.exec('SELECT COUNT(*) c, COALESCE(SUM(LENGTH(jpeg)),0) b FROM covers')][0]; tot = { c: Number(r.c || 0), bytes: Number(r.b || 0) }; } catch (e) {}
      try { byKind = [...sqlc.exec('SELECT COALESCE(kind,\'\') AS k, COUNT(*) AS c, COALESCE(SUM(LENGTH(jpeg)),0) AS b FROM covers GROUP BY 1')].map(r => ({ kind: String(r.k), c: Number(r.c || 0), bytes: Number(r.b || 0) })); } catch (e) { byKind = [{ err: String(e).slice(0, 120) }]; }
      return Response.json({ databaseSize: db, pages, covers: tot, byKind });
    }
    if (u.pathname.startsWith('/img/')) {
      const cid = Number(u.pathname.slice(5)) || 0;
      const rows = [...sqlc.exec('SELECT jpeg, kind FROM covers WHERE id = ?', cid)];
      if (!rows.length) return new Response('', { status: 404 });
      const r = rows[0];
      return new Response(r.jpeg, { headers: { 'content-type': 'image/jpeg', 'x-kind': String(r.kind || 'page') } });
    }
    if (u.pathname === '/cover-put') {
      const b0 = await request.json().catch(() => ({}));
      const cid = Number(b0.id) || 0;
      if (!cid || !b0.b64) return new Response('', { status: 400 });
      const bin = Uint8Array.from(atob(b0.b64), ch => ch.charCodeAt(0));
      sqlc.exec('INSERT OR REPLACE INTO covers (id, jpeg, kind, at) VALUES (?, ?, ?, ?)', cid, bin, String(b0.kind || 'page'), Date.now());
      return Response.json({ ok: true });
    }
    if (u.pathname === '/cover-kind') {
      const cid = Number(u.searchParams.get('id')) || 0;
      const rows = [...sqlc.exec('SELECT kind FROM covers WHERE id = ?', cid)];
      return Response.json({ has: rows.length > 0, kind: rows.length ? String(rows[0].kind) : '' });
    }
    if (u.pathname === '/cover-del') {
      const cid = Number(u.searchParams.get('id')) || 0;
      sqlc.exec('DELETE FROM covers WHERE id = ?', cid);
      return Response.json({ ok: true });
    }
    if (u.pathname === '/cover-ids') {
      const ids = [...sqlc.exec('SELECT id FROM covers')].map(r => Number(r.id));
      return Response.json({ ok: true, ids });
    }
    if (u.pathname === '/cover-stats') {
      const rows = [...sqlc.exec('SELECT kind, COUNT(*) AS c FROM covers GROUP BY kind')];
      const out = {};
      for (const r of rows) out[String(r.kind)] = Number(r.c);
      return Response.json({ ok: true, counts: out, total: rows.reduce((a, r) => a + Number(r.c), 0) });
    }
    if (u.pathname === '/cover-has') {
      const cid = Number(u.searchParams.get('id')) || 0;
      const rows = [...sqlc.exec('SELECT 1 FROM covers WHERE id = ?', cid)];
      return Response.json({ ok: true, has: rows.length > 0 });
    }
    const b = await request.json().catch(() => ({}));
    const uid = String(b.uid || '');
    if (!uid) return new Response(JSON.stringify({ error: 'uid' }), { status: 400, headers: { 'content-type': 'application/json' } });
    const sql = this.state.storage.sql;
    if (b.op === 'load') {
      const m = [...sql.exec('SELECT migrated FROM meta WHERE uid = ?', uid)];
      const rows = [...sql.exec('SELECT payload FROM fav WHERE uid = ? ORDER BY at DESC LIMIT 200', uid)];
      const itemsNow = rows.map(r => { try { return JSON.parse(r.payload); } catch (e) { return null; } }).filter(Boolean);
      // Not migrated yet: still hand back what the degraded mode has stored,
      // so taps made today show up immediately.
      if (!m.length || Number(m[0].migrated) !== 1) return Response.json({ migrated: false, items: itemsNow });
      return Response.json({ migrated: true, items: itemsNow });
    }
    if (b.op === 'save') {
      const list = Array.isArray(b.list) ? b.list.slice(0, 200) : [];
      sql.exec('DELETE FROM fav WHERE uid = ?', uid);
      for (const it of list) {
        if (!it || !it.id) continue;
        sql.exec('INSERT OR REPLACE INTO fav (uid, id, payload, at) VALUES (?, ?, ?, ?)',
          uid, Number(it.id), JSON.stringify(it), Number(it.at || Date.now()));
      }
      sql.exec('INSERT OR REPLACE INTO meta (uid, migrated) VALUES (?, 1)', uid);
      sql.exec('DELETE FROM gone WHERE uid = ?', uid);
      return Response.json({ ok: true, count: list.length });
    }
    if (b.op === 'add') {
      const it = b.item || {};
      if (!it.id) return Response.json({ error: 'item' }, { status: 400 });
      sql.exec('INSERT OR REPLACE INTO fav (uid, id, payload, at) VALUES (?, ?, ?, ?)',
        uid, Number(it.id), JSON.stringify(it), Number(it.at || Date.now()));
      sql.exec('DELETE FROM gone WHERE uid = ? AND id = ?', uid, Number(it.id));
      const m = [...sql.exec('SELECT migrated FROM meta WHERE uid = ?', uid)];
      if (!m.length) sql.exec('INSERT INTO meta (uid, migrated) VALUES (?, 0)', uid);
      return Response.json({ ok: true });
    }
    if (b.op === 'reset') {
      sql.exec('DELETE FROM fav WHERE uid = ?', uid);
      sql.exec('DELETE FROM gone WHERE uid = ?', uid);
      sql.exec('DELETE FROM meta WHERE uid = ?', uid);
      return Response.json({ ok: true });
    }
    if (b.op === 'forget') {
      // test/cleanup only: drop the row and any tombstone, so a later merge
      // still sees whatever the old copy holds for this id.
      const id = Number(b.id || 0);
      sql.exec('DELETE FROM fav WHERE uid = ? AND id = ?', uid, id);
      sql.exec('DELETE FROM gone WHERE uid = ? AND id = ?', uid, id);
      return Response.json({ ok: true });
    }
    if (b.op === 'del') {
      const id = Number(b.id || 0);
      sql.exec('DELETE FROM fav WHERE uid = ? AND id = ?', uid, id);
      const m = [...sql.exec('SELECT migrated FROM meta WHERE uid = ?', uid)];
      if (!m.length) sql.exec('INSERT INTO meta (uid, migrated) VALUES (?, 0)', uid);
      const m2 = [...sql.exec('SELECT migrated FROM meta WHERE uid = ?', uid)];
      if (m2.length && Number(m2[0].migrated) === 0) {
        sql.exec('INSERT OR REPLACE INTO gone (uid, id) VALUES (?, ?)', uid, id);
      }
      return Response.json({ ok: true });
    }
    if (b.op === 'merge') {
      const list = Array.isArray(b.list) ? b.list.slice(0, 200) : [];
      const gone = new Set([...sql.exec('SELECT id FROM gone WHERE uid = ?', uid)].map(r => Number(r.id)));
      const have = [...sql.exec('SELECT id, payload, at FROM fav WHERE uid = ?', uid)];
      const map = new Map();
      for (const it of list) { if (it && it.id && !gone.has(Number(it.id))) map.set(Number(it.id), it); }
      for (const r of have) {
        if (gone.has(Number(r.id))) continue;
        let it = null; try { it = JSON.parse(r.payload); } catch (e) {}
        if (it && it.id) map.set(Number(it.id), it);
      }
      const out = [...map.values()].sort((x, y) => Number(y.at || 0) - Number(x.at || 0)).slice(0, 200);
      sql.exec('DELETE FROM fav WHERE uid = ?', uid);
      for (const it of out) {
        sql.exec('INSERT OR REPLACE INTO fav (uid, id, payload, at) VALUES (?, ?, ?, ?)',
          uid, Number(it.id), JSON.stringify(it), Number(it.at || Date.now()));
      }
      sql.exec('INSERT OR REPLACE INTO meta (uid, migrated) VALUES (?, 1)', uid);
      sql.exec('DELETE FROM gone WHERE uid = ?', uid);
      return Response.json({ ok: true, items: out });
    }
    return new Response(JSON.stringify({ error: 'op' }), { status: 400, headers: { 'content-type': 'application/json' } });
  }
}
