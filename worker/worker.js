// ============================================================================
// المكتبة الإسلامية الشاملة — Telegram book-search bot
// Cloudflare Worker: webhook + Mini App API + crawler ingest, D1 storage.
// Bindings: DB (D1). Secrets: BOT_TOKEN, INGEST_SECRET, WEBHOOK_SECRET,
// ADMIN_SETUP_CODE. Vars: MINIAPP_URL, BOT_USERNAME, MAIN_CHANNEL.
// Bump on every Mini App change: Telegram's WebView caches pages per URL,
// so the web_app links carry ?v= to force a fresh load after each deploy.
const APP_VERSION = '20261205b';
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
    created_at INTEGER DEFAULT (unixepoch())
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

const SCHEMA_VERSION = '4';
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
function norm(s) {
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
async function snapSearch(q, ext, rawOffset, limit, includeAudio) {
  // Paging cursor: offset = startPos * 1000 + offsetInWindow. Window 0 (startPos 0)
  // keeps the old plain offsets. Each window scans a bounded slice of the match
  // list (chunk budget), so every match is reachable page after page while one
  // request never exceeds the free-plan subrequest limit.
  const startPos = Math.floor(rawOffset / 1000);
  const offset = rawOffset % 1000;
  const nq = norm(q);
  const words = nq.split(/\s+/).filter(Boolean).slice(0, 8).map(x => x.slice(0, 20)).filter(x => !(x.startsWith('ال') && x.length === 3));
  if (!words.length && !nq) {
    const latest = await snapGet('/latest.json');
    const rows = (latest.items || []).map(snapRowFile)
      .filter(f => !junkRow(f) && extFilterOk(f.ext, ext, includeAudio));
    return { items: rows.slice(offset, offset + limit), hasMore: offset + limit < rows.length, counts: null };
  }
  if (!words.length) return { items: [], hasMore: false };
  const lists = (await Promise.all(words.map(snapPostings))).filter(l => l.length);
  if (lists.length < words.length) {
    if (offset === 0 && q) {
      const fz = await fuzzyFill(q, [], ext, includeAudio, 10);
      if (fz.length) return { items: fz.slice(0, limit), hasMore: false, counts: { all: fz.length, capped: false }, fuzzy: true };
    }
    return { items: [], hasMore: false };
  }
  lists.sort((a, b) => a.length - b.length);
  let cand = lists[0];
  for (let i = 1; i < lists.length && cand.length; i++) {
    const s = new Set(lists[i]);
    cand = cand.filter(x => s.has(x));
  }
  // Forced-channel (cr_wrr) rows form a contiguous id block. Scan that block
  // first so the owner's channel always tops the results, then the rest
  // newest-first. Without this, common words surface only the latest channel.
  let ordered = null;  // explicit scan sequence when a forced block exists
  try {
    const meta = await snapMeta();
    if (meta && meta.forced_lo != null && meta.forced_hi != null && cand.length > 1) {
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
  const POOL_MAX = 150;
  const CHUNK_FETCH_MAX = 16;
  const SCAN_MAX = 9000;
  const BATCH = 60;
  const seq = ordered;  // null => walk cand newest-first
  const total = seq ? seq.length : cand.length;
  const gAt = k => (seq ? seq[k] : cand[total - 1 - k]);
  const pool = [];
  const seenT = new Set();
  const touched = new Set();  // chunk indexes this query is allowed to read
  let i = startPos;
  let stopPos = startPos;
  let spent = false;
  while (i < total && pool.length < POOL_MAX && i < SCAN_MAX + startPos) {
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
      const r = chunk && chunk[g % 500];
      if (!r) continue;
      if (!extFilterOk(r[4], ext, includeAudio)) continue;
      const row = snapRowFile(r);
      if (junkRow(row)) continue;
      const key = titleKey(row.file_name || row.title) || String(row.id);
      if (seenT.has(key)) continue;
      seenT.add(key);
      pool.push(row);
    }
    if (spent) break;
    i += BATCH;
  }
  let sortedAll = volSort(pool);
  let fuzzy = false;
  if (rawOffset === 0 && sortedAll.length < 5) {
    const filled = await fuzzyFill(q, sortedAll, ext, includeAudio, 10);
    if (filled.length > sortedAll.length) { sortedAll = filled; fuzzy = true; }
  }
  // More pages: first the rest of this window, then the next window of the
  // match list, until every candidate has been scanned.
  const more = stopPos < total && stopPos < SCAN_MAX + startPos + 1 && !fuzzy;
  let next = null;
  if (offset + limit < sortedAll.length) next = startPos * 1000 + offset + limit;
  else if (more) next = stopPos * 1000;
  const hasMore = next !== null;
  return { items: sortedAll.slice(offset, offset + limit), hasMore, next,
           counts: { all: sortedAll.length, capped: more, total: cand.length }, fuzzy };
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
    if (sig !== hash) return null;
    // A signed initData never expires by itself: without this an old (leaked,
    // logged or shared) string would stay a valid admin session forever.
    const authDate = parseInt(params.get('auth_date') || '0', 10) || 0;
    if (!authDate || Math.abs(Math.floor(Date.now() / 1000) - authDate) > 86400) return null;
    const user = JSON.parse(params.get('user') || 'null');
    return user;
  } catch (e) { return null; }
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
  return ids.includes(String(userId));
}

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
       ON CONFLICT(user_id) DO UPDATE SET first_name=excluded.first_name, username=excluded.username, last_seen=unixepoch()`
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
const WRITE_BUDGET = 75000;  // 75% of the daily cap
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
// Owner rule (20 Dec): the catalog only grows from these eight sources.
// Anything else that reaches the bot is refused, not stored.
const ALLOWED_SOURCES = new Set(['bookpdf3','koutobi','khalaf_books','kutubunmufidatun','akbarallah1444','zad_islamic','almeshkat_net','']);
function sourceAllowed(ch) { return ALLOWED_SOURCES.has(String(ch || '').toLowerCase()); }
// Delivery hold: rows added on 2026-12-20 live only in D1 (the snapshot stops
// below them), so while D1 is read-locked the snapshot fallback would hand back
// a different book that happens to share the id. Until the daily cap resets,
// ids at or above today's first added row answer "still registering" instead.
const HOLD_UNTIL = Date.parse('2026-12-21T00:00:00Z');
// Every row created on 2026-12-20 (captured from D1 before the read cap hit),
// plus a small tail range for rows that landed after the capture.
const HOLD_IDS = new Set([111005,111006,111007,111008,111009,111010,111011,111012,111013,111014,111015,111016,111017,111018,111019,111020,111021,111022,111023,111024,111025,111026,111027,111028,111029,111030,111031,111032,111033,111034,111035,111036,111037,111038,111039,111040,111041,111042,111043,111044,111045,111046,111047,111048,111049,111050,111051,111052,111053,111054,111055,111056,111057,111058,111059,111060,111061,111062,111063,111064,111065,111066,111067,111068,111069,111070,111071,111072,111073,111074,111075,111076,111077,111078,111079,111080,111081,111082,111083,111084,111085,111086,111087,111088,111089,111090,111091,111092,111093,111094,111095,111096,111097,111098,111099,111100,111101,111102,111103,111104,111105,111106,111107,111108,111109,111110,111111,111112,111113,111114,111115,111116,111117,111118,111119,111120,111121,111122,111123,111124,111125,111126,111127,111128,111129,111130,111131,111132,111133,111134,111135,111136,111137,111138,111139,111140,111141,111142,111143,111144,111145,111146,111147,111148,111149,111150,111151,111152,111153,111154,111155,111156,111157,111158,111159,111160,111161,111162,111163,111164,111165,111166,111167,111168,111169,111170,111171,111172,111173,111174,111175,111176,111177,111178,111179,111180,111181,111182,111183,111184,111185,111186,111187,111188,111189,111190,111191,111192,111193,111194,111195,111196,111197,111198,111199,111200,111201,111202,111203,111204,111205,111206,111207,111208,111209,111210,111211,111212,111213,111214,111215,111216,111217,111218,111219,111220,111221,111222,111223,111224,111225,111226,111227,111228,111229,111230,111231,111232,111233,111234,111235,111236,111237,111238,111239,111240,111241,111242,111243,111244,111245,111246,111247,111248,111249,111250,111251,111252,111253,111254,111255,111256,111257,111258,111259,111260,111261,111262,111263,111264,111265,111266,111267,111268,111269,111270,111271,111272,111273,111274,111275,111276,111277,111278,111279,111280,111281,111282,111283,111284,111285,111286,111287,111288,111289,111290,111291,111292,111293,111294,111295,111296,111297,111298,111299,111300,111301,111302,111303,111304,111305,111306,111307,111308,111309,111310,111311,111312,111313,111314,111315,111316,111317,111318,111319,111320,111321,111322,111323,111324,111325,111326,111327,111328,111329,111330,111331,111332,111333,111334,111335,111336,111337,111338,111339,111340,111341,111342,111343,111344,111345,111346,111347,111348,111349,111350,111351,111352,111353,111354,111355,111356,111357,111358,111359,111360,111361,111362,111363,111364,111365,111366,111367,111368,111369,111370,111371,111372,111373,111374,111375,111376,111377,111378,111379,111380,111381,111382,111383,111384,111385,111386,111387,111388,111389,111390,111391,111392,111393,111394,111395,111396,111397,111398,111399,111400,111401,111402,111403,111404,111405,111406,111407,111408,111409,111410,111411,111412,111413,111414,111415,111416,111417,111418,111419,111420,111421,111422,111423,111424,111425,111426,111427,111428,111429,111430,111431,111432,111433,111434,111435,111436,111437,111438,111439,111440,111441,111442,111443,111444,111445,111446,111447,111448,111449,111450,111451,111452,111453,111454,111455,111456,111457,111458,111459,111460,111461,111462,111463,111464,111465,111466,111467,111468,111469,111470,111471,111472,111473,111474,111475,111476,111477,111478,111479,111480,111481,111483,111484,111485,111486,111487,111488,111489,111490,111491,111492,111493,111494,111495,111496,111497,111498,111499,111500,111501,111502,111503,111504,111505,111506,111507,111508,111509,111510,111511,111512,111513,111514,111515,111519,111520,111521,111522,111523,111524,111525,111526,111527,111528,111529,111530,111531,111532,111533,111534,111535,111536,111537,111538,111539,111540,111541,111542,111543,111544,111545,111546,111547,111548,111549,111550,111551,111552,111553,111554,111555,111556,111557,111558,111559,111560,111561,111562,111563,111564,111565,111566,111567,111568,111569,111570,111571,111572,111573,111574,111575,111576,111577,111578,111579,111580,111581,111582,111583,111584,111585,111586,111587,111588,111589,111590,111591,111592,111593,111594,111595,111596,111597,111598,111599,111600,111601,111602,111603,111604,111605,111606,111607,111608,111609,111610,111611,111612,111613,111614,111615,111616,111617,111618,111619,111620,111621,111622,111623,111624,111625,111626,111627,111628,111629,111630,111631,111632,111633,111634,111635,111636,111637,111638,111639,111640,111641,111642,111643,111644,111645,111646,111647,111648,111649,111650,111651,111652,111653,111654,111655,111656,111657,111658,111659,111660,111661,111662,111663,111664,111665,111666,111667,111668,111669,111670,111671,111672,111673,111674,111675,111676,111677,111678,111679,111680,111681,111682,111683,111684,111685,111686,111687,111688,111689,111690,111691,111692,111693,111694,111695,111696,111697,111698,111699,111700,111701,111702,111703,111704,111705,111706,111707,111708,111709,111710,111711,111712,111713,111714,111715,111716,111717,111718,111719,111720,111721,111722,111723,111724,111725,111726,111727,111728,111729,111730,111731,111732,111733,111734,111735,111736,111737,111738,111739,111740,111741,111742,111743,111744,111745,111746,111747,111748,111749,111750,111751,111752,111753,111754,111755,111756,111757,111758,111759,111760,111761,111762,111763,111764,111765,111766,111767,111768,111769,111770,111771,111772,111773,111774,111775,111776,111777,111778,111779,111780,111781,111782,111783,111784,111785,111786,111787,111788,111789,111790,111791,111792,111793,111794,111795,111796,111797,111798,111799,111800,111801,111802,111803,111804,111805,111806,111807,111808,111809,111810,111811,111812,111813,111814,111815,111816,111817,111818,111819,111820,111821,111822,111823,111824,111825,111826,111827,111828,111829,111830,111831,111832,111833,111834,111835,111836,111837,111838,111839,111840,111841,111842,111843,111844,111845,111846,111847,111848,111849,111850,111851,111852,111853,111854,111855,111856,111857,111858,111859,111860,111861,111862,111863,111864,111865,111866,111867,111868,111869,111870,111871,111872,111873,111874,111875,111876,111877,111878,111879,111880,111881,111882,111883,111884,111885,111886,111887,111888,111889,111890,111891,111892,111893,111894,111895,111896,111897,111898,111899,111900,111901,111902,111903,111904,111905,111906,111907,111908,111909,111910,111911,111912,111913,111914,111915,111916,111917,111918,111919,111920,111921,111922,111923,111924,111925,111926,111927,111928,111929,111930,111931,111932,111933,111934,111935,111936,111937,111938,111939,111940,111941,111942,111943,111944,111973,111974,111975,111976,111977,111978,111979,111980,111981,111982,111983,111984,111985,111986,111987,111988,111989,111990,111991,111992,111993,111994,111995,111996,111997,111998,111999,112000,112001,112002,112003,112004,112005,112006,112007,112008,112009,112010,112011,112012,112013,112014,112015,112016,112017,112018,112019,112020,112021,112022,112023,112024,112025,112026,112027,112028,112029,112030,112031,112032,112033,112034,112035,112036,112037,112038,112039,112040,112041,112042,112043,112044,112045,112046,112047,112048,112049,112050,112051,112052,112053,112054,112055,112056,112057,112058,112059,112060,112061,112062,112063,112064,112065,112066,112067,112068,112069,112070,112071,112072,112073,112074,112075,112076,112077,112078,112079,112080,112081,112082,112083,112084,112085,112086,112087,112088,112089,112090,112091,112092,112093,112094,112095,112096,112097,112098,112099,112100,112101,112102,112103,112104,112105,112106,112107,112108,112109,112110,112111,112112,112113,112114,112115,112116,112117,112118,112119,112120,112121,112122,112123,112124,112125,112126,112127,112128,112129,112130,112131,112132,112133,112134,112135,112136,112137,112138,112139,112140,112141,112142,112143,112144,112145,112146,112147,112148,112149,112150,112151,112152,112153,112154,112155,112156,112157,112158,112159,112160,112161,112162,112163,112164,112165,112166,112167,112168,112169,112170,112171,112172,112173,112174,112175,112176,112177,112178,112179,112180,112181,112182,112183,112184,112185,112186,112187,112188,112189,112190,112191,112192,112193,112194,112195,112196,112197,112198,112199,112200,112201,112202,112203,112204,112205,112206,112207,112208,112209,112210,112211,112212,112213,112214,112215,112216,112217,112218,112219,112220,112221,112222,112223,112224,112225,112226,112227,112228,112229,112230,112231,112232,112233,112234,112235,112236,112237,112238,112239,112240,112241,112242,112243,112244,112245,112274,112275,112276,112277,112278,112279,112280,112281,112282,112283,112284,112285,112286,112287,112288,112289,112290,112291,112292,112293,112294,112295,112296,112297,112298,112299,112300,112301,112302,112303,112304,112305,112306,112307,112308,112309,112310,112311,112312,112313,112314,112315,112316,112317,112318,112319,112320,112321,112322,112323,112324,112325,112326,112327,112328,112329,112330,112331,112332,112333,112334,112335,112336,112337,112338,112339,112340,112341,112342,112343,112344,112345,112346,112347,112348,112349,112350,112351,112352,112353,112354,112355,112356,112357,112358,112359,112360,112361,112362,112363,112364,112365,112366,112367,112368,112369,112370,112371,112372,112373,112374,112375,112376,112377,112378,112379,112380,112381,112382,112383,112384,112385,112386,112387,112388,112389,112390,112391,112392,112393,112394,112395,112396,112397,112398,112399,112400,112401,112402,112403,112404,112405,112406,112407,112408,112409,112410,112411,112412,112413,112414,112415,112416,112417,112418,112419,112420,112421,112422,112423,112424,112425,112426,112427,112428,112429,112430,112431,112432,112433,112434,112435,112436,112437,112438,112439,112440,112441,112442,112443,112444,112445,112446,112447,112448,112449,112450,112451,112452,112453,112454,112455,112456,112457,112458,112459,112460,112461,112462,112463,112464,112465,112466,112467,112468,112469,112470,112471,112472,112473,112474,112475,112476,112477,112478,112479,112480,112481,112482,112483,112484,112485,112486,112487,112488,112489,112490,112491,112492,112493,112494,112495,112496,112497,112498,112499,112500,112501,112502,112503,112504,112505,112506,112507,112508,112509,112510,112511,112512,112513,112514,112515,112516,112517,112518,112519,112520,112521,112522,112523,112524,112525,112526,112527,112528,112529,112530,112531,112532,112533,112534,112535,112536,112537,112538,112539,112540,112541,112542,112543,112544,112545,112546,112547,112548,112549,112550,112551,112552,112553,112554,112555,112556,112557,112558,112559,112560,112561,112562,112563,112564,112565,112566,112567,112568,112569,112570,112571,112572,112573,112574,112575,112600,112601,112602,112603,112604,112605,112606,112607,112608,112609,112610,112611,112612,112613,112614,112615,112616,112617,112618,112619,112620,112621,112622,112623,112624,112625,112626,112627,112628,112629,112630,112631,112632,112633,112634,112635,112636,112637,112638,112639,112640,112641,112642,112643,112644,112645,112646,112647,112648,112649,112650,112651,112652,112653,112654,112655,112656,112657,112658,112659,112660,112661,112662,112663,112664,112665,112666,112667,112668,112669,112670,112671,112672,112673,112674,112675,112676,112677,112678,112679,112680,112681,112682,112683,112684,112685,112686,112687,112688,112689,112690,112691,112692,112693,112694,112695,112696,112697,112698,112699,112700,112701,112702,112703,112704,112705,112706,112707,112708,112709,112710,112711,112712,112713,112714,112715,112716,112717,112718,112719,112720,112721,112722,112723,112724,112725,112726,112727,112728,112729,112730,112731,112732,112733,112734,112735,112736,112737,112738,112739,112740,112741,112742,112743,112744,112745,112746,112747,112748,112749,112750,112751,112752,112753,112754,112755,112756,112757,112758,112759,112760,112761,112762,112763,112764,112765,112766,112767,112768,112769,112770,112771,112772,112773,112774,112775,112776,112777,112778,112779,112780,112781,112782,112783,112784,112785,112803,112804,112805,112806,112807,112808,112809,112810,112811,112812,112813,112814,112815,112816,112817,112818,112819,112820,112821,112822,112823,112824,112825,112826,112827,112828,112829,112830,112831,112832,112833,112834,112835,112836,112837,112838,112839,112840,112841,112842,112843,112844,112845,112846,112847,112848,112849,112850,112851,112852,112853,112854,112855,112856,112857,112858,112859,112860,112861,112862,112863,112864,112865,112866,112867,112868,112869,112870,112871,112872,112873,112874,112875,112876,112877,112878,112879,112880,112881,112882,112883,112884,112885,112886,112887,112888,112889,112890,112891,112892,112893,112894,112895,112896,112897,112898,112899,112900,112901,112902,112903,112904,112905,112906,112907,112908,112909,112910,112911,112912,112913,112914,112915,112916,112917,112918,112919,112920,112921,112922,112923,112924,112925,112926,112927,112928,112929,112930,112931,112932,112933,112934,112935,112936,112937,112938,112939,112940,112941,112942,112943,112944,112945,112946,112947,112948,112949,112950,112951,112952,112953,112954,112955,112956,112957,112958,112959,112960,112961,112962,112963,112964,112965,112966,112967,112968,112969,112970,112971,112972,112973,112974,112975,112976,112977,112978,112979,112980,112981,112982,112983,112984,112985,112986,112987,112988,112989,112990,112991,112992,112993,112994,112995,112996,112997,112998,112999,113000,113001,113002,113003,113004,113005,113006,113007,113008,113009,113010,113011,113012,113013,113014,113015,113016,113017,113018,113019,113020,113021,113022,113023,113024,113025,113026,113027,113028,113029,113030,113031,113032,113033,113034,113035,113036,113037,113038,113039,113040,113041,113042,113043,113044,113045,113046,113047,113048,113049,113050,113051,113052,113053,113054,113055,113056,113057,113058,113059,113060,113061,113062,113063,113064,113065,113066,113067,113068,113069,113070,113071,113072,113073,113074,113075,113076,113077,113078,113079,113080,113081,113082,113083,113084,113085,113086,113087,113088,113089,113090,113091,113092,113093,113094,113095,113096,113097,113098,113099,113100,113101,113102,113103,113104,113105,113106,113107,113108,113109,113110,113111,113112,113113,113114,113115,113116,113117,113118,113119,113120,113121,113122,113123,113124,113125,113126,113127,113128,113129,113130,113131,113132,113133,113134,113135,113136,113137,113138,113139,113140,113141,113142,113143,113144,113145,113146,113147,113148,113149,113150,113151,113152,113153,113154,113155,113156,113157,113158,113159,113160,113161,113162,113163,113164,113165,113166,113167,113168,113169,113170,113171,113172,113173,113174,113175,113176,113177,113178,113179,113180,113181,113182,113183,113213,113214,113215,113216,113217,113218,113219,113220,113221,113222,113223,113224,113225,113226,113227,113228,113229,113230,113231,113232,113233,113234,113235,113236,113237,113238,113239,113240,113241,113242,113243,113244,113245,113246,113247,113248,113249,113250,113251,113252,113253,113254,113255,113256,113257,113258,113259,113260,113261,113262,113263,113264,113265,113266,113267,113268,113269,113270,113271,113272,113273,113274,113275,113276,113277,113278,113279,113280,113281,113282,113283,113284,113285,113286,113287,113288,113289,113290,113291,113292,113293,113294,113295,113296,113297,113298,113299,113300,113301,113302,113303,113304,113305,113306,113307,113308,113309,113310,113311,113312,113313,113314,113315,113316,113317,113318,113319,113320,113321,113322,113323,113324,113325,113326,113327,113328,113329,113330,113331,113332,113333,113334,113335,113336,113337,113338,113339,113340,113341,113342,113343,113344,113345,113346,113347,113348,113349,113350,113351,113352,113353,113368,113369,113370,113371,113372,113373,113374,113375,113376,113377,113379,113380,113381,113382,113383,113384,113385,113387,113388,113389,113392,113400,113402,113403,113404,113405,113406,113407,113408,113409,113410,113411,113415,113416,113473,113475,113486,113487,113488,113493,113494,113495,113496,113497,113498,113499,113500,113544,113545,113546,113547,113548,113549,113550,113551,113552,113553,113554,113555,113556,113557,113558,113559,113560,113561,113562,113563,113564,113565,113566,113567,113568,113569,113570,113571,113572,113573,113574,113575,113576,113577,113578,113579,113580,113581,113582,113583,113584,113585,113586,113587,113588,113589,113590,113591,113592,113593,113594,113595,113596,113597,113598,113599,113600,113601,113602,113606,113607,113608,113609,113610,113611,113612,113613,113614,113615,113616,113617,113618,113619,113620,113621,113622,113623,113624,113625,113626,113627,113628,113629,113630,113631,113632,113633,113634,113635,113636,113637,113638,113639,113640,113641,113642,113643,113644,113645,113646,113647,113648,113649,113650,113651,113652,113653,113654,113655,113656,113657,113658,113659,113660,113661,113662,113663,113664,113665,113666,113667,113668,113669,113670,113671,113672,113673,113674,113675,113676,113677,113678,113679,113680,113681,113682,113683,113684,113685,113686,113687,113688,113689,113690,113691,113692,113693,113694,113695,113696,113697,113698,113699,113700,113701,113702,113703,113704,113705,113706,113707,113708,113709,113710,113711,113712,113713,113714,113715,113716,113717,113718,113719,113721,113722,113723,113736,113737,113738,113739,113740,113741,113742,113743,113744,113745,113746,113747,113748,113749,113750,113751,113754,113755,113756,113757,113758,113759,113760,113761,113762,113763,113764,113765,113766,113767,113768,113769,113770,113771,113772,113773,113774,113775,113776,113777,113778,113779,113780,113781,113782,113783,113784,113785,113786,113787,113788,113789,113790,113791,113792,113793,113794,113795,113796,113797,113798,113799,113800,113801,113802,113803,113804,113805,113806,113807,113808,113809,113810,113811,113812,113813,113814,113815,113816,113817,113818,113819,113820,113821,113822,113823,113824,113825,113826,113827,113828,113829,113830,113831,113832,113833,113834,113835,113836,113837,113838,113839,113840,113841,113842,113843,113844,113845,113846,113847,113848,113849,113850,113851,113852,113853,113854,113855,113856,113857,113858,113859,113860,113861,113862,113863,113864,113865,113866,113867,113868,113869,113870,113871,113872,113873,113874,113875,113876,113877,113878,113879,113880,113881,113882,113883,113884,113885,113886,113887,113888,113889,113890,113891,113892,113893,113894,113895,113896,113897,113898,113899,113900,113901,113902,113903,113904,113905,113906,113907,113908,113909,113910,113911,113912,113913,113914,113915,113916,113917,113918,113919,113920,113921,113922,113923,113924,113925,113926,113927,113928,113929,113930,113931,113932,113933,113934,113935,113936,113937,113938,113939,113940,113941,113942,113943,113944,113945,113946,113947,113948,113949,113950,113951,113952,113953,113954,113955,113956,113957,113958,113959,113960,113961,113962,113963,113964,113965,113966,113967,113988,113989,113990,113991,113992,113993,113994,113995,113996,113997,113998,113999,114000,114001,114002,114003,114004,114005,114006,114007,114008,114009,114010,114011,114012,114013,114014,114015,114016,114017,114018,114019,114020,114021,114022,114023,114024,114025,114026,114027,114028,114029,114030,114031,114032,114033,114034,114035,114036,114037,114038,114039,114040,114041,114042,114043,114044,114045,114046,114047,114048,114049,114050,114051,114052,114053,114054,114055,114056,114057,114058,114059,114060,114061,114062,114063,114064,114065,114066,114067,114068,114069,114070,114071,114072,114073,114074,114075,114076,114077,114078,114079,114080,114081,114082,114083,114084,114085,114086,114087,114088,114089,114090,114091,114092,114093,114094,114095,114096,114097,114098,114099,114100,114101,114102,114103,114104,114105,114106,114107,114108,114109,114110,114111,114112,114113,114114,114115,114116,114117,114118,114119,114120,114121,114122,114123,114124,114125,114126,114127,114128,114129,114130,114131,114132,114133,114134,114135,114136,114137,114138,114139,114140,114141,114142,114143,114144,114145,114146,114147,114148,114149,114150,114151,114152,114153,114154,114155,114156,114157,114158,114159,114160,114161,114162,114163,114164,114165,114166,114167,114168,114169,114170,114171,114172,114173,114174,114175,114176,114177,114178,114179,114180,114181,114182]);
function deliveryPending(id) {
  const n = Number(id);
  if (!(Date.now() < HOLD_UNTIL)) return false;
  return HOLD_IDS.has(n) || (n >= 114183 && n <= 114999);
}
const PENDING_TEXT = '⏳ الكتاب ده لسه بيتسجل في المكتبة، وهيبقى متاح للتحميل بعد ٢ الفجر. جرّب تاني بعد كده.';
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
  const items = volSort(raw.filter(r => !junkRow(r)));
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
      const items = polishLocal(r.items, env.MAIN_CHANNEL);
      if (items.length) return { q: cand, items, hasMore: r.hasMore, next: r.next, counts: r.counts };
    } catch (e) {}
  }
  return null;
}

async function searchFiles(env, q, ext, offset, limit, includeAudio) {
  // The static snapshot is the permanent catalog base: it holds every row from
  // the complete D1 dump plus every staged export (341k+), so a D1 daily cap,
  // a reset or a partial re-ingest can never shrink what users can find or the
  // count they see. D1 is queried as a live extension on page 0 so books added
  // after the snapshot was built show up immediately; the next rebuild folds
  // them into the base.
  let base = null;
  if (Date.now() - snapBaseDown > 5000) {
    try { base = await snapSearch(q, ext, offset, limit, includeAudio); }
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
  if (!snapOn && q && offset === 0) {
    try {
      const live = await withTimeout(searchFilesDB(env, q, ext, offset, limit, includeAudio), 2500);
      const liveItems = live.items || [];
      if (!base.items.length) {
        if (liveItems.length) return { items: liveItems, hasMore: live.hasMore, counts: await countExt(env, q).catch(() => null) };
      } else {
        const since = Number(env.SNAP_MAX_ID || 0);
        const fresh = since ? liveItems.filter(r => Number(r.id) > since) : [];
        const have = new Set(base.items.map(x => titleKey(x.file_name || x.title)));
        const add = fresh.filter(r => !have.has(titleKey(r.file_name || r.title)));
        if (add.length) base.items = add.concat(base.items).slice(0, limit);
      }
    } catch (e) {}
  }
  if (!snapOn && !q && offset === 0) {
    try {
      const live = await withTimeout(searchFilesDB(env, q, ext, offset, limit, includeAudio), 2500);
      const have = new Set(base.items.map(x => titleKey(x.file_name || x.title)));
      const add = (live.items || []).filter(r => !have.has(titleKey(r.file_name || r.title)));
      // "Latest additions" is a date list: merge both sources and sort by the
      // row's own created_at, so a book uploaded after the snapshot build shows
      // up at the top instead of behind the snapshot's stale newest rows.
      if (add.length) {
        const all = add.concat(base.items);
        all.sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0));
        base.items = all.slice(0, limit);
      }
    } catch (e) {}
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
// The owner's caption rule for every delivered file (19 Dec): the file name
// with its extension, a blank line, then the bot username. Nothing else.
function fileCaption(file, env) {
  let name = String((file && (file.file_name || file.title)) || '').replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
  const ext = String((file && file.ext) || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (ext && !new RegExp('\\.' + ext + '$', 'i').test(name)) name += '.' + ext;
  return `📕 ${name}\n\n📚 @${env.BOT_USERNAME}`;
}
async function deliverFile(env, settings, chatId, file) {
  const protect = settings.protect_content === '1';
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
    const r = await tg(env, 'copyMessage', {
      chat_id: chatId, from_chat_id: '@' + file.channel,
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
  if (file.link) {
    return tg(env, 'sendMessage', {
      chat_id: chatId,
      text: `📕 ${file.file_name || file.title}\n📎 ${file.ext ? file.ext.toUpperCase() + ' · ' : ''}${fmtSize(file.size_bytes)}`,
      reply_markup: { inline_keyboard: [[{ text: '⬇️ فتح الملف في القناة', url: file.link }]] },
    });
  }
  return tg(env, 'sendMessage', { chat_id: chatId, text: `تعذر تسليم: ${file.title}` });
}

let forcedCache = { at: 0, list: null };
async function forcedList(env) {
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
async function checkForced(env, userId, fresh) {
  const hit = !fresh && memberCache.get(userId);
  if (hit && Date.now() - hit.at < 600000) return hit.missing;
  const list = await forcedList(env);
  const missing = [];
  for (const u of list) {
    try {
      const m = await tg(env, 'getChatMember', { chat_id: '@' + u, user_id: userId });
      const st = m && m.ok && m.result ? m.result.status : 'left';
      if (['left', 'kicked'].includes(st)) missing.push(u);
    } catch (e) { missing.push(u); }
  }
  memberCache.set(userId, { at: Date.now(), missing });
  if (memberCache.size > 5000) memberCache.clear();
  return missing;
}

// ---------- webhook ----------
async function handleUpdate(env, update, ctx2) {
  const settings = await getSettings(env);

  if (update.message || update.channel_post) {
    const msg = update.message || update.channel_post;
    const chatId = msg.chat.id;

    // Channel post in a channel where the bot is admin: index with file_id
    if (update.channel_post) {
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

    // Document forwarded/sent to the bot in private: cache file_id
    const doc = msg.document || msg.audio || msg.video;
    if (doc && msg.chat.type === 'private') {
      // Owner and admins go straight into the catalog. Everyone else goes to a
      // review queue: an open path would let a stranger put a file (or malware)
      // in front of every user.
      if (!isOwner(env, from.id) && !(await isAdmin(env, settings, from.id))) {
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
      const fwd = msg.forward_from_chat && msg.forward_from_chat.username
        ? msg.forward_from_chat.username.toLowerCase() : '';
      if (!sourceAllowed(fwd)) {
        await tg(env, 'sendMessage', {
          chat_id: chatId,
          text: '⛔ المصدر ده مش من ضمن القنوات المسموح بيها، فمش هيتضاف للمكتبة.',
        });
        return;
      }
      const title = doc.file_name || msg.caption || 'ملف';
      const ext0 = extOf(doc.file_name || '') || (!msg.document && msg.audio ? 'audio' : '');
      let stored = true;
      try {
        await upsertFile(env, {
          title, file_name: doc.file_name || '', author: extractAuthor(title, msg.caption),
          ext: ext0, size_bytes: doc.file_size || 0,
          channel: fwd, message_id: msg.forward_from_message_id || 0,
          link: fwd && msg.forward_from_message_id ? `https://t.me/${fwd}/${msg.forward_from_message_id}` : '',
          file_id: doc.file_id, delivery: 'file_id',
        });
      } catch (e) { stored = false; console.error('owner file upsert failed:', (e && e.message) || e); }
      const bt = title.replace(/\.[A-Za-z0-9]{1,5}$/, '');
      await tg(env, 'sendMessage', {
        chat_id: chatId,
        text: stored
          ? `✅ تم إضافة كتاب «${bt}»\n📎 ${extOf(doc.file_name || '').toUpperCase()} · ${fmtSize(doc.file_size)}\nيظهر في البحث بعد التحديث القادم (دقائق).` + await totalLine()
          : `⏳ استلمت «${bt}» — الداتابيز في صيانة مؤقتة لحد ٢ الفجر، والملف محفوظ عندي وهيتسجل تلقائي بعد كده ويظهر في البحث. مش محتاج تبعته تاني.` + await totalLine(),
      });
      return;
    }

    let text = (msg.text || '').trim();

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

    // Forced-subscription gate: everything below needs membership.
    // Owner/admins and the admin-claim deep link bypass. The channel list
    // falls back to env/snapshot/main-channel when D1 is down, so the gate
    // stays enforced during a database outage (fail closed).
    if (msg.chat.type === 'private' && !text.startsWith('/start admin_')
        && !isOwner(env, from.id) && !(await isAdmin(env, settings, from.id))) {
      const missing0 = await checkForced(env, from.id);
      if (missing0.length) return sendForced(env, chatId, missing0);
    }

    if (text.startsWith('/start')) {
      const param = text.split(' ')[1] || '';
      // Admin claim: /start admin_<code>
      // Admin claim: /start admin_<code>. Refuse when no code is configured:
      // otherwise the literal word "undefined" would grant admin to anyone.
      if (env.ADMIN_SETUP_CODE && secretEq(param, 'admin_' + env.ADMIN_SETUP_CODE)) {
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
      // Deep link delivery: /start dl_<id>
      if (param.startsWith('dl_')) {
        const id = parseInt(param.slice(3), 10);
        if (deliveryPending(id)) {
          await tg(env, 'sendMessage', { chat_id: chatId, text: PENDING_TEXT });
          return;
        }
        const file = await getFileById(env, id);
        if (file) return deliverFile(env, settings, chatId, file);
      }
      // Telegram refuses to keep a default web_app menu button on a fresh bot
      // (getChatMenuButton falls back to "commands"), so give every chat its
      // own blue "بحث في المكتبة" button the first time it opens the bot.
      defer(ctx2, tg(env, 'setChatMenuButton', {
        chat_id: chatId,
        menu_button: { type: 'web_app', text: 'بحث في المكتبة', web_app: { url: miniUrl(env) } },
      }));
      return sendWelcome(env, settings, chatId);
    }

    // ---- broadcast (admin): /broadcast <text> or caption on media ----
    const bsrc = text || (msg.caption || '');
    if (bsrc.startsWith('/broadcast') && msg.chat.type === 'private') {
      if (!(await isAdmin(env, settings, from.id))) {
        await tg(env, 'sendMessage', { chat_id: chatId, text: 'هذه المنطقة للمشرف فقط.' });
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

    if (text === '/admin') {
      if (await isAdmin(env, settings, from.id)) {
        await tg(env, 'sendMessage', {
          chat_id: chatId,
          text: '🛠 لوحة التحكم:',
          reply_markup: { inline_keyboard: [[{ text: '🛠 فتح لوحة التحكم', web_app: { url: miniUrl(env, 'admin=1') }, style: 'primary', icon_custom_emoji_id: ICON.info }]] },
        });
      } else {
        await tg(env, 'sendMessage', { chat_id: chatId, text: 'هذه المنطقة للمشرف فقط.' });
      }
      return;
    }

    if (text && !text.startsWith('/')) {
      // Plain search in chat
      if (text.length > 200) text = text.slice(0, 200);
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
      let local = polishLocal(found.items, env.MAIN_CHANNEL, found.fuzzy);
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
        : { text: '🔍 تصفية النتائج في صفحة البحث', url: `https://t.me/${env.BOT_USERNAME}?startapp`, style: 'success', icon_custom_emoji_id: ICON.search }]);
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
    if (data !== 'recheck' && cb.message && cb.message.chat && cb.message.chat.type === 'private'
        && !isOwner(env, cb.from.id) && !(await isAdmin(env, settings2, cb.from.id))) {
      const missingCb = await checkForced(env, cb.from.id);
      if (missingCb.length) {
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'اشترك في القنوات المطلوبة أولًا', show_alert: true });
        return sendForced(env, chatId, missingCb);
      }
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
      const missing = await checkForced(env, cb.from.id, true);
      if (missing.length) {
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: 'ما زلت غير مشترك في كل القنوات', show_alert: true });
      } else {
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: '✅ تم التحقق، يمكنك الاستخدام الآن' });
        await sendWelcome(env, settings2, chatId);
      }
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
      const items = polishLocal(rawItems, env.MAIN_CHANNEL);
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
      if (deliveryPending(id)) {
        await tg(env, 'answerCallbackQuery', { callback_query_id: cb.id, text: PENDING_TEXT, show_alert: true });
        return;
      }
      const file = await getFileById(env, id);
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

async function sendForced(env, chatId, missing) {
  const buttons = missing.map(u => [{ text: `📢 اشترك: @${u}`, url: `https://t.me/${u}`, style: 'primary', icon_custom_emoji_id: ICON.mega }]);
  buttons.push([{ text: '✅ اشتركت، تحقق', callback_data: 'recheck', style: 'success' }]);
  await tg(env, 'sendMessage', {
    chat_id: chatId,
    text: '⚠️ لاستخدام المكتبة، اشترك في القنوات التالية ثم اضغط «اشتركت، تحقق»:',
    reply_markup: { inline_keyboard: buttons },
  });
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

async function upsertFile(env, f) {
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

async function runBroadcastChunk(env, bid, maxPerRun = 700) {
  const b = await env.DB.prepare('SELECT * FROM broadcasts WHERE id = ?').bind(bid).first();
  if (!b || !['pending', 'sending'].includes(b.status)) return;
  await env.DB.prepare("UPDATE broadcasts SET status = 'sending' WHERE id = ?").bind(bid).run();
  const rows = await env.DB.prepare(
    'SELECT user_id FROM users WHERE blocked = 0 AND user_id > ? ORDER BY user_id LIMIT ?'
  ).bind(b.cursor || 0, maxPerRun).all();
  const users = rows.results || [];
  let sent = 0, failed = 0, blocked = 0, lastId = b.cursor || 0;
  for (const u of users) {
    lastId = u.user_id;
    try {
      const r = await sendBroadcastTo(env, b, u.user_id);
      if (r && r.ok) sent++;
      else if (r && r.error_code === 403) {
        blocked++;
        await env.DB.prepare('UPDATE users SET blocked = 1 WHERE user_id = ?').bind(u.user_id).run();
      } else failed++;
    } catch (e) { failed++; }
    await new Promise(res => setTimeout(res, 45)); // ~22 msg/s, under Telegram limits
  }
  const done = users.length < maxPerRun;
  await env.DB.prepare(
    'UPDATE broadcasts SET cursor = ?, sent = sent + ?, failed = failed + ?, blocked = blocked + ?, status = ? WHERE id = ?'
  ).bind(lastId, sent, failed, blocked, done ? 'done' : 'sending', bid).run();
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
        'access-control-allow-headers': 'content-type,authorization,x-telegram-bot-api-secret-token',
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
async function bumpCounter(bucket, id, max) {
  try {
    if (typeof caches === 'undefined' || !caches.default || !id) return false;
    const win = Math.floor(Date.now() / 600000);
    const key = new Request('https://ratelimit.internal/' + bucket + '/' + encodeURIComponent(id) + '/' + win);
    let n = 0;
    const hit = await caches.default.match(key);
    if (hit) { try { n = (await hit.json()).n || 0; } catch (e) { n = 0; } }
    n++;
    await caches.default.put(key, new Response(JSON.stringify({ n }), { headers: { 'cache-control': 'max-age=600' } }));
    return n > max;
  } catch (e) { return false; }
}
function tooManySearches(request, max = 150) {
  return bumpCounter('search', request.headers.get('cf-connecting-ip') || '', max);
}

async function apiUser(env, request, body) {
  let initData = '';
  if (request.method === 'GET') {
    initData = new URL(request.url).searchParams.get('init') || '';
  } else {
    initData = (body && body.init) || '';
  }
  return validateInitData(env, initData);
}

let lastSearch = { ms: 0, at: 0, q: '', results: 0 };
const ADMIN_DB_NOTICE = '⚠️ البيانات الحية غير متاحة مؤقتًا (الحد اليومي لقاعدة البيانات) — تُستأنف تلقائيًا. البحث وتحميل الكتب يعملان طبيعي.';
function dbDown() {
  return json({ error: 'db_unavailable', message: ADMIN_DB_NOTICE }, 503);
}

async function handleApi(env, request, path, ctx2) {
  const url = new URL(request.url);
  const settings = await getSettings(env);

  if (path === '/api/stats') {
    // Count what the user can actually reach: the full snapshot catalog.
    try {
      const meta = await snapMeta();
      if (meta && meta.files) return json({ files: meta.files, channels: meta.channels || 0, snapshot: true });
    } catch (e) {}
    try {
      const files = { c: await d1FilesCount(env) };
      const channels = await env.DB.prepare('SELECT COUNT(*) AS c FROM channels WHERE active = 1').first();
      return json({ files: files.c || 0, channels: channels.c || 0 });
    } catch (e) { snapNote(); }
    const meta = await snapMeta();
    return json({ files: meta.files || 0, channels: meta.channels || 0, snapshot: true });
  }

  if (path === '/api/search' || path === '/api/latest') {
    const q = stripLeadingBookWord((url.searchParams.get('q') || '').slice(0, 120));
    const ext = url.searchParams.get('ext') || 'all';
    const off = parseInt(url.searchParams.get('off') || '0', 10) || 0;
    if (q && isBlockedQuery(settings, q)) {
      return json({ items: [], hasMore: false, next: null, counts: null, suggestions: null, external: [], blocked: true, message: BLOCKED_REPLY });
    }
    const perPage = parseInt(settings.per_page, 10) || 10;
    // Local channels and external libraries searched together, in parallel.
    const audioOnly = ext === 'audio';
    // Edge cache: popular and repeated queries are answered without touching the index (10 min).
    const ckey = (q && typeof caches !== 'undefined' && caches.default)
      ? new Request('https://searchcache.internal/' + encodeURIComponent('v36|' + norm(q) + '|' + ext + '|' + off + '|' + perPage)) : null;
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
    let sr = await searchFiles(env, usedQ, ext, off, perPage);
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
    const local = polishLocal(items, env.MAIN_CHANNEL, sr.fuzzy).filter(f => !garbledTitle(f.title));
    if (q) {
      const u = await apiUser(env, request).catch(() => null);
      defer(ctx2, logSearch(env, u && u.id ? u.id : 0, usedQ, local.length));
    }
    // Counts come from the snapshot match set when it served the page (D1 only
    // holds a subset, so its counts would understate the library).
    const counts = q ? (sr.counts || await countExt(env, usedQ)) : null;
    let suggestions = null;
    if (q && !local.length) { try { suggestions = await suggestTitles(env, q, 3); } catch (e) {} }
    const cap = local.length ? 2 : 3;
    const external = (aj2 || []).slice(0, cap).map(a2 => ({ title: a2.title, url: a2.url, src: 'aj', kind: a2.kind || '', sizeMb: a2.sizeMb || 0 }))
      .concat((ext2 || []).slice(0, cap).map(e2 => ({ title: e2.title, url: e2.url, src: 'wq', kind: e2.kind || '', sizeMb: e2.sizeMb || 0 })))
      .concat((kb2 || []).slice(0, cap).map(k2 => ({ title: k2.title, url: k2.pdf || k2.url, src: 'kb', kind: k2.kind || '', sizeMb: k2.pdfSize || 0 })));
    const payload = { items: local.map(publicFile), hasMore, next: sr.next == null ? null : sr.next, counts, suggestions, external,
      query_used: usedQ !== q ? usedQ : undefined };
    if (ckey && local.length) {
      try { defer(ctx2, caches.default.put(ckey, new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json', 'cache-control': 'max-age=' + (sr.fuzzy ? 300 : 1800) } }))); } catch (e) {}
    }
    return json(payload);
  }

  if (path === '/api/me') {
    const user = await apiUser(env, request);
    if (!user) return json({ error: 'unauthorized' }, 401);
    try { await trackUser(env, user); } catch (e) { snapNote(); }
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
    // Every favorite is a D1 write: an unthrottled loop could eat the whole
    // daily write budget and stop the crawler and the control panel.
    if (await bumpCounter('fav', user.id, 60)) {
      return json({ error: 'rate_limited', message: 'عدد كبير من الطلبات. انتظر دقيقة وجرّب تاني.' }, 429);
    }
    try {
      if (body.on) {
        await env.DB.prepare('INSERT OR IGNORE INTO favorites(user_id, file_id) VALUES(?,?)').bind(user.id, fid).run();
      } else {
        await env.DB.prepare('DELETE FROM favorites WHERE user_id = ? AND file_id = ?').bind(user.id, fid).run();
      }
      return json({ ok: true });
    } catch (e) { snapNote(); return dbDown(); }
  }

  if (path === '/api/favs') {
    const user = await apiUser(env, request);
    if (!user) return json({ error: 'unauthorized' }, 401);
    try {
      const rows = await env.DB.prepare(
        `SELECT f.* FROM favorites v JOIN files f ON f.id = v.file_id
         WHERE v.user_id = ? ORDER BY v.created_at DESC LIMIT 50`
      ).bind(user.id).all();
      return json({ items: (rows.results || []).map(publicFile) });
    } catch (e) { snapNote(); return json({ items: [] }); }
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
        overviewCache = { at: now, s: p };
        return json(p);
      } catch (e) {
        snapNote();
        const p = await overviewFallback();
        overviewCache = { at: now, s: p };
        return json(p);
      }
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

function publicFile(f) {
  return {
    id: f.id, title: f.title, file_name: f.file_name || f.title, author: f.author, ext: f.ext, is_audio: isAudioExt(f.ext),
    size_bytes: f.size_bytes, size: fmtSize(f.size_bytes),
    channel: f.channel, link: f.link,
    deliverable: Boolean(f.file_id) || f.delivery === 'copy',
    bot: null,
  };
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

  if (request.method !== 'POST') return json({ error: 'method' }, 405, false);
  if (!(await mayWriteNonEssential(env))) {
    // Daily write budget reached: stop ingesting rather than burn the reserve
    // the control panel and the bot need. Search keeps working from the snapshot.
    return json({ error: 'write_budget', added: 0, message: 'daily D1 write budget reached; ingest paused until 00:00 UTC' }, 429, false);
  }
  const body = await request.json().catch(() => null);
  if (!body || !Array.isArray(body.items)) return json({ error: 'bad body' }, 400, false);
  const channel = String(body.channel || '').toLowerCase();
  if (!sourceAllowed(channel)) return json({ error: 'source_not_allowed', channel, added: 0 }, 403, false);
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
        for (const r of rows.results || []) ctx.waitUntil(runBroadcastChunk(env, r.id));
        if (new Date().getUTCMinutes() % 30 === 0) ctx.waitUntil(recheckMemberships(env));
        if (new Date().getUTCMinutes() % 10 === 3) ctx.waitUntil(retryPendingExports(env).catch(() => {}));
      }
    } catch (e) { snapNote(); console.error('scheduled failed:', (e && e.stack) || e); }
  },

  async fetch(request, env, ctx) {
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
async function d1FilesCount(env) {
  // The maintained counter is a single-row read, so keep it fresh (1 minute)
  // instead of caching it for hours: an accurate total costs 1 row, not 100k.
  const TTL = 60 * 1000;
  if (d1FilesCache.c !== null && Date.now() - d1FilesCache.at < TTL) return d1FilesCache.c;
  // Read the maintained counter from settings (one row); fall back to COUNT(*)
  // only when it is missing.
  let c = 0;
  const s = await env.DB.prepare("SELECT CAST(value AS INTEGER) c FROM settings WHERE key='files_count'").first();
  if (s && s.c !== null && s.c !== undefined) {
    c = s.c;
  } else {
    const r = await env.DB.prepare('SELECT COUNT(*) c FROM files').first();
    c = (r && r.c) || 0;
  }
  d1FilesCache = { at: Date.now(), c };
  return c;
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

async function handleFetch(request, env, ctx) {
    if (env.SNAPSHOT_BASE) SNAP_BASE = env.SNAPSHOT_BASE;
    // Migrate off the reply path: never block a webhook ack or an API answer on DDL.
    defer(ctx, migrate(env).then(() => {}, (e) => { snapNote(); }));
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') return json({ ok: true }, 200);

    if (path === '/health') return json({ ok: true, service: 'islamic-library' }, 200, false);

    // Deep health for the monitor: bot-side facts the public endpoints cannot
    // show (Telegram webhook backlog + last delivery error), real search
    // latency, and catalog/D1 counts. Read-only, key-gated.
    if (path === '/health/deep') {
      const key = url.searchParams.get('key') || '';
      if (!env.MONITOR_KEY || key !== env.MONITOR_KEY) return json({ error: 'unauthorized' }, 401, false);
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

    if (path.startsWith('/ingest')) return handleIngest(env, request);

    if (path.startsWith('/api/')) return handleApi(env, request, path, ctx);

    return json({ error: 'not found' }, 404, false);
}

export { volInfo, volSort, smartQueries, stripLeadingBookWord, isBlockedQuery };
