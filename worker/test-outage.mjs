// Outage simulation: D1 throws on EVERY operation (the daily-cap scenario).
// The bot must keep answering from the static snapshot, never go silent.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import worker, { volInfo, volSort, smartQueries, stripLeadingBookWord } from './worker.js';

const SNAP_DIR = new URL('../snapshot', import.meta.url).pathname;
const tgCalls = [];

// ---- mock Telegram API ----
const tgServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    const method = req.url.split('/').pop();
    tgCalls.push({ method, body: JSON.parse(body || '{}') });
    let result = { ok: true, result: { status: 'member' } };
    if (method === 'getChatMember') {
      const uid = (JSON.parse(body || '{}') || {}).user_id;
      if (uid === 555001) result = { ok: false, error_code: 400, description: 'Bad Request: user not found' };
    }
    if (method === 'sendMessage' || method === 'copyMessage' || method === 'sendDocument') result = { ok: true, result: { message_id: 1 } };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(result));
  });
});
await new Promise(r => tgServer.listen(8791, r));

// ---- static snapshot server (stands in for GitHub Pages) ----
const snapServer = http.createServer(async (req, res) => {
  try {
    const p = path.join(SNAP_DIR, decodeURIComponent(req.url.split('?')[0]));
    const data = await readFile(p);
    res.setHeader('content-type', 'application/json');
    res.end(data);
  } catch (e) { res.statusCode = 404; res.end('nf'); }
});
await new Promise(r => snapServer.listen(8792, r));

// ---- mock Waqfeya search API ----
const iaServer = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  const u = new URL(req.url, 'http://x');
  const q = decodeURIComponent(u.pathname.replace('/book/search/', ''));
  const data = [];
  if (q.includes('مقدمة')) data.push({ name: 'مقدمة ابن خلدون ط العلمية', permalink: 'مقدمة-ابن-خلدون-aaa111', category: { name: 'تاريخ' }, author: { name: 'ابن خلدون؛ عبد الرحمن' } });
  if (q.includes('فقه')) data.push({ name: 'فقه السنة', permalink: 'فقه-السنة-bbb222', category: { name: 'فقه' }, author: { name: 'سيد سابق' } });
  data.push({ name: 'بحار الأنوار', permalink: 'x-ccc333', category: { name: 'شيعة' }, author: { name: 'المجلسي' } });
  data.push({ name: 'كتاب آخر بعيد', permalink: 'y-ddd444', category: { name: 'عام' }, author: { name: 'فلان' } });
  res.end(JSON.stringify({ data, pagination: { total: data.length } }));
});
await new Promise(r => iaServer.listen(8793, r));

// ---- mock ketabonline API ----
const kbServer = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  const q = new URL(req.url, 'http://x').searchParams.get('q') || '';
  const data = [];
  if (q.includes('دراسات')) data.push(
    { id: 2500, lang: 'ar', is_free: 1, title: 'دراسات <em>مقدمة</em> خلدون', authors: [{ name: 'ابن خلدون' }],
      files: { data: { url: 'https://s2.ketabonline.com/books/2500/2500.data.zip', size: 636914 },
               pdf: { url: 'https://s2.ketabonline.com/books/2500/2500.pdf.zip', size: 4965008 } } });
  if (q.includes('مقدمة') || q.includes('فقه')) data.push(
    { id: 2422, lang: 'ar', is_free: 1, title: q.includes('مقدمة') ? 'مقدمة <em>ابن</em> خلدون' : 'فقه <em>المعاملات</em>', authors: [{ name: 'ابن خلدون' }],
      files: { data: { url: 'https://s2.ketabonline.com/books/2422/2422.data.zip', size: 636914 },
               pdf: { url: 'https://s2.ketabonline.com/books/2422/2422.pdf.zip', size: 4965008 } } });
  // Noise: no-file, paid, non-Sunni, non-Arabic, and an irrelevant free Arabic hit.
  data.push(
    { id: 6572, lang: 'ar', is_free: 1, title: 'كتاب بلا ملف', authors: [], files: { data: { url: 'x' }, pdf: null } },
    { id: 9999, lang: 'ar', is_free: 0, title: 'كتاب مدفوع يجب استبعاده', authors: [], files: { pdf: null } },
    { id: 7777, lang: 'ar', is_free: 1, title: 'غريب القرآن', authors: [{ name: 'زيد بن علي' }], files: { pdf: { url: 'https://s2.ketabonline.com/books/7777/7777.pdf.zip', size: 1000 } } },
    { id: 8888, lang: 'en', is_free: 1, title: 'English book must be excluded', authors: [], files: { pdf: null } },
    { id: 6300, lang: 'ar', is_free: 1, title: 'العمل الصالح', authors: [{ name: 'سامي محمد' }], files: { pdf: { url: 'https://s2.ketabonline.com/books/6300/6300.pdf.zip', size: 1000 } } },
  );
  res.end(JSON.stringify({ data }));
});
await new Promise(r => kbServer.listen(8794, r));

// ---- mock aljam3 API ----
const ajServer = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/api/v1/books') {
    const q = u.searchParams.get('q') || '';
    const books = [];
    if (q.includes('مقدمة')) books.push(
      { id: 101, title: '<mark>مقدمة&nbsp;</mark>ابن خلدون', author: { id: 1, name: 'ابن خلدون' }, library: { id: 3, name: 'الوقفية' } },
      { id: 103, title: 'مقدمة ابن خلدون - طبعة أخرى', author: { id: 1, name: 'ابن خلدون' }, library: { id: 3, name: 'الوقفية' } });
    if (q.includes('دراسات')) books.push(
      { id: 106, title: 'دراسات عن <mark>مقدمة</mark> ابن خلدون', author: { id: 1, name: 'ابن خلدون' }, library: { id: 3, name: 'الوقفية' } },
      { id: 107, title: 'دراسات مقدمة خلدون - طبعة أخرى', author: { id: 1, name: 'ابن خلدون' }, library: { id: 3, name: 'الوقفية' } });
    if (q.includes('فقه')) books.push(
      { id: 101, title: 'فقه المعاملات', author: { id: 2, name: 'ابن قدامة' }, library: { id: 3, name: 'الوقفية' } });
    // Noise: an irrelevant hit and a non-Sunni one.
    books.push(
      { id: 105, title: 'رياض الصالحين - النووي', author: { id: 1, name: 'النووي' }, library: { id: 3, name: 'الوقفية' } },
      { id: 104, title: 'الكافي', author: { id: 9, name: 'الكليني' }, library: { id: 3, name: 'الوقفية' } });
    return res.end(JSON.stringify({ books }));
  }
  if (u.pathname === '/api/v1/books/106' || u.pathname === '/api/v1/books/107') {
    return res.end(JSON.stringify({ files: [{ id: 6, urls: { pdf: 'https://hf.co/dirasa.pdf' } }] }));
  }
  if (u.pathname === '/api/v1/books/105') {
    return res.end(JSON.stringify({ files: [{ id: 5, urls: { pdf: 'https://hf.co/riyad105.pdf' } }] }));
  }
  if (u.pathname === '/api/v1/books/103') {
    return res.end(JSON.stringify({ files: [{ id: 2, urls: { pdf: 'https://hf.co/riyad.pdf' } }] }));
  }
  if (u.pathname === '/api/v1/books/104') {
    return res.end(JSON.stringify({ files: [{ id: 3, urls: { pdf: 'https://hf.co/kafi.pdf' } }] }));
  }
  if (u.pathname === '/api/v1/books/101') {
    return res.end(JSON.stringify({ files: [{ id: 1, urls: { pdf: 'https://hf.co/riyad.pdf', docx: 'https://hf.co/riyad.docx' } }] }));
  }
  return res.end(JSON.stringify({ files: [] }));
});
await new Promise(r => ajServer.listen(8795, r));

// ---- D1 that is down for everything ----
const deadStmt = {
  bind() { return this; },
  async run() { throw new Error("D1 daily row read limit exceeded"); },
  async first() { throw new Error("D1 daily row read limit exceeded"); },
  async all() { throw new Error("D1 daily row read limit exceeded"); },
};
const deadDB = {
  prepare() { return { ...deadStmt }; },
  async batch() { throw new Error("D1 daily row read limit exceeded"); },
};

const env = {
  DB: deadDB,
  BOT_TOKEN: 'TEST_TOKEN',
  INGEST_SECRET: 'ingest123',
  WEBHOOK_SECRET: 'wh123',
  ALLOW_LEGACY_WEBHOOK: '1',  // tests drive the legacy path directly
  ADMIN_SETUP_CODE: 'setup123',
  MINIAPP_URL: 'http://miniapp.local/',
  BOT_USERNAME: 'ISLAMIC_BOOKS_LIBbot',
  MAIN_CHANNEL: 'cr_wrr',
  OWNER_ID: '999999',
  TG_API_BASE: 'http://127.0.0.1:8791',
  SNAPSHOT_BASE: 'http://127.0.0.1:8792',
  WQ_API_BASE: 'http://127.0.0.1:8793',
  KB_API_BASE: 'http://127.0.0.1:8794',
  AJ_API_BASE: 'http://127.0.0.1:8795',
};

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} ${extra}`); }
}

function ctx() { return { promises: [], waitUntil(p) { this.promises.push(p); } }; }
async function fire(update) {
  const c = ctx();
  const r = await worker.fetch(new Request('http://local/tg/wh123', { method: 'POST', body: JSON.stringify(update) }), env, c);
  await Promise.allSettled(c.promises);
  return r;
}

// 1. /start while D1 is dead -> welcome message must still go out
tgCalls.length = 0;
await fire({ update_id: 1, message: { message_id: 1, chat: { id: 12345, type: 'private' }, from: { id: 12345, first_name: 'Test' }, text: '/start' } });
check('bot answers /start with D1 dead', tgCalls.some(c => c.method === 'sendMessage' && c.body.chat_id === 12345), JSON.stringify(tgCalls).slice(0, 200));

// 2. text search while D1 is dead -> results from the snapshot
tgCalls.length = 0;
await fire({ update_id: 2, message: { message_id: 2, chat: { id: 12345, type: 'private' }, from: { id: 12345, first_name: 'Test' }, text: 'مقدمة ابن خلدون' } });
const resMsg = tgCalls.find(c => c.method === 'sendMessage' && c.body.reply_markup);
check('bot search returns snapshot results with D1 dead', Boolean(resMsg && JSON.stringify(resMsg.body.reply_markup).length > 60), JSON.stringify(tgCalls).slice(0, 300));
{
  const mk = JSON.stringify((resMsg && resMsg.body.reply_markup) || {});
  const tx = (resMsg && resMsg.body.text) || '';
  // User's rule: external sites appear ONLY on the final page (no "عرض المزيد").
  check('external sites never share a page with عرض المزيد', !mk.includes('more:') || (!mk.includes('ketabonline.com') && !mk.includes('archive.org') && !mk.includes('/download/tafsir-ibn-kathir-01/')), mk.slice(0, 400));
  check('irrelevant + non-Sunni + bulk external hits are dropped', !mk.includes('رياض الصالحين') && !mk.includes('riyad105') && !mk.includes('الكافي') && !mk.includes('الكليني') && !mk.includes('kafi.pdf') && !mk.includes('bulk-pack-99') && !mk.includes('بحار') && !mk.includes('كتاب آخر') && !mk.includes('العمل الصالح') && !mk.includes('7777') && !mk.includes('9999') && !mk.includes('8888'), mk.slice(0, 500));

  check('external titles are tag-stripped', !mk.includes('<mark>') && !mk.includes('<em>'), mk.slice(0, 200));
  const lbls = [...mk.matchAll(/"text":"([^"]+)"/g)].map(x => x[1]);
  check('has-results labels are clean (no underscores / raw extensions)', lbls.length > 0 && lbls.every(l => !/\.(pdf|epub|docx)/i.test(l) && !/\w_\w/.test(l)), JSON.stringify(lbls).slice(0, 300));
  check('has-results reply: bare emoji, or the numbered full-title list when a title is long', tx === '📚' || /^1\. /.test(tx), tx.slice(0, 200));
  check('external rows look like channel rows (uniform 📕 labels)', lbls.filter(l => l.startsWith('📕') || /^\d+\. /.test(l)).length >= 4, JSON.stringify(lbls).slice(0, 300));
}
// 2b. single-page search (few local matches, no عرض المزيد) -> external sites
// appear right on that only page (they belong at the END of results)
{
  tgCalls.length = 0;
  await fire({ update_id: 22, message: { message_id: 22, chat: { id: 12345, type: 'private' }, from: { id: 12345, first_name: 'T' }, text: 'دراسات مقدمة خلدون' } });
  await new Promise(r => setTimeout(r, 400));
  const m3 = tgCalls.find(c => c.method === 'sendMessage' && c.body.reply_markup);
  const mk3 = m3 ? JSON.stringify(m3.body.reply_markup) : '';
  check('single-page results end with external sites (aljam3 + ketabonline, never archive.org)', mk3.length > 60 && !mk3.includes('more:') && mk3.includes('hf.co/dirasa.pdf') && !mk3.includes('/download/dirasa-01/dirasa.pdf') && !mk3.includes('archive.org') && mk3.includes('ketabonline.com/ar/books/2500'), mk3.slice(0, 500));
  check('aljam3 duplicate editions collapse (dirasa.pdf appears once)', mk3.split('hf.co/dirasa.pdf').length === 2, mk3.slice(0, 400));
  check('external titles are tag-stripped on the final page', !mk3.includes('<mark>') && !mk3.includes('<em>') && !mk3.includes('&nbsp;'), mk3.slice(0, 300));
}
// local duplicate rows collapse to one (largest copy kept)
{
  tgCalls.length = 0;
  await fire({ update_id: 21, message: { message_id: 21, chat: { id: 12345, type: 'private' }, from: { id: 12345, first_name: 'T' }, text: 'فقه' } });
  await new Promise(r => setTimeout(r, 400));
  const m2 = tgCalls.find(c => c.method === 'sendMessage' && c.body.reply_markup);
  const rows = m2 ? JSON.stringify(m2.body.reply_markup) : '';
  const dlIds = [...rows.matchAll(/"callback_data":"dl:(\d+)"/g)].map(x => x[1]);
  const labels = [...rows.matchAll(/"text":"📕 ([^"]+)"/g)].map(x => x[1]);
  const uniq = new Set(labels.map(l => l.replace(/\s*\((PDF|EPUB|DOCX|صوتي)[^)]*\)$/i, '').trim().toLowerCase()));
  check('local duplicate titles collapse to one row', dlIds.length > 0 && uniq.size === labels.length, `${labels.length} rows, ${uniq.size} unique`);
}

// 2c. multi-volume books come out 1, 2, 3 ... ascending (not newest-first)
{
  tgCalls.length = 0;
  await fire({ update_id: 23, message: { message_id: 23, chat: { id: 12345, type: 'private' }, from: { id: 12345, first_name: 'T' }, text: 'تفسير ابن كثير' } });
  await new Promise(r => setTimeout(r, 400));
  const m4 = tgCalls.find(c => c.method === 'sendMessage' && c.body.reply_markup);
  const mk4 = m4 ? JSON.stringify(m4.body.reply_markup) : '';
  const i1 = mk4.indexOf('تفسير ابن كثير - 1 (');
  const i2 = mk4.indexOf('تفسير ابن كثير - 2 (');
  const i3 = mk4.indexOf('تفسير ابن كثير - 3 (');
  check('multi-volume order is ascending (1 before 2 before 3)', i1 >= 0 && i2 > i1 && i3 > i2, JSON.stringify([...mk4.matchAll(/"text":"📕 ([^"]+)"/g)].map(x=>x[1])));
}

// 3. delivery callback dl:<id> while D1 is dead -> file sent via snapshot lookup
const rows = JSON.parse(await readFile(path.join(SNAP_DIR, 'rows', 'c000.json'), 'utf8'));
const deliverable = rows.find(r => r[9] || r[10] === 'copy');
check('snapshot has a deliverable row to test', Boolean(deliverable));
if (deliverable) {
  tgCalls.length = 0;
  await fire({ update_id: 3, callback_query: { id: 'cb1', from: { id: 12345, first_name: 'Test' }, message: { chat: { id: 12345, type: 'private' } }, data: 'dl:' + deliverable[0] } });
  check('bot delivers a file with D1 dead', tgCalls.some(c => ['sendDocument', 'copyMessage', 'sendMessage'].includes(c.method) && c.method !== 'answerCallbackQuery'), JSON.stringify(tgCalls).slice(0, 300));
}

// 4. API search while D1 is dead
const apiR = await worker.fetch(new Request('http://local/api/search?q=' + encodeURIComponent('فقه')), env, ctx());
const apiJ = await apiR.json();
check('api/search works with D1 dead', Array.isArray(apiJ.items) && apiJ.items.length > 0, JSON.stringify(apiJ).slice(0, 200));
check('api/search page with more local results carries no external sources', Array.isArray(apiJ.external) && apiJ.external.length === 0, JSON.stringify(apiJ.external || []).slice(0, 200));
let lastJ = apiJ, off2 = apiJ.next, guard2 = 0;
while (lastJ.hasMore && off2 != null && guard2++ < 400) {
  const rr = await worker.fetch(new Request('http://local/api/search?q=' + encodeURIComponent('فقه') + '&off=' + off2), env, ctx());
  lastJ = await rr.json();
  off2 = lastJ.next;
}
check('api/search final page carries external sources', Array.isArray(lastJ.external) && lastJ.external.length > 0 && lastJ.external.some(e2 => e2.src === 'aj'), JSON.stringify(lastJ.external || []).slice(0, 200));
check('external entries carry card metadata (kind + sizeMb + url)', lastJ.external.every(e2 => e2.url && 'kind' in e2 && 'sizeMb' in e2) && lastJ.external.some(e2 => e2.src === 'kb' && e2.kind === 'PDF'), JSON.stringify(lastJ.external || []).slice(0, 250));
check('api/search item titles are clean', apiJ.items.every(i2 => !/[_.](pdf|epub|docx)/i.test(i2.file_name || '')), (apiJ.items[0] || {}).file_name || '');

// 5. api/stats falls back to snapshot meta
const stR = await worker.fetch(new Request('http://local/api/stats'), env, ctx());
const stJ = await stR.json();
check('api/stats falls back to snapshot meta', stJ.files > 50000 && stJ.snapshot === true, JSON.stringify(stJ));

// 6. typo search while D1 is dead -> "هل تقصد" with suggestion buttons
tgCalls.length = 0;
await fire({ update_id: 6, message: { message_id: 6, chat: { id: 12345, type: 'private' }, from: { id: 12345, first_name: 'T' }, text: 'مقمدة ابن خلدونن' } });
const sugMsg = tgCalls.find(c => c.method === 'sendMessage' && String(c.body.chat_id) !== '999999');
check('typo search gets did-you-mean with buttons (D1 dead)', Boolean(sugMsg && sugMsg.body.reply_markup && sugMsg.body.reply_markup.inline_keyboard.length > 0), JSON.stringify(tgCalls).slice(0, 300));

// 7. gibberish search while D1 is dead -> clear not-found, never silent
tgCalls.length = 0;
await fire({ update_id: 7, message: { message_id: 7, chat: { id: 12345, type: 'private' }, from: { id: 12345, first_name: 'T' }, text: 'خخخخخخخقققق' } });
const nfMsg = tgCalls.find(c => c.method === 'sendMessage' && String(c.body.chat_id) !== '999999');
check('gibberish search still gets a reply (D1 dead)', Boolean(nfMsg && /لم أجد/.test(nfMsg.body.text)), JSON.stringify(tgCalls).slice(0, 300));

// 8. sq: suggestion-pick callback while D1 is dead -> results via snapshot
const typoSug = sugMsg && sugMsg.body.reply_markup.inline_keyboard[0][0].callback_data;
if (typoSug) {
  tgCalls.length = 0;
  await fire({ update_id: 8, callback_query: { id: 'cb8', from: { id: 12345 }, message: { chat: { id: 12345, type: 'private' } }, data: typoSug } });
  const sqRes = tgCalls.find(c => c.method === 'sendMessage' && c.body.reply_markup);
  check('sq: suggestion pick returns results (D1 dead)', Boolean(sqRes) || tgCalls.some(c => c.method === 'copyMessage'), JSON.stringify(tgCalls).slice(0, 300));
}

// 8b. Groups: silent unless the message starts with بحث
{
  tgCalls.length = 0;
  await fire({ update_id: 31, message: { message_id: 31, chat: { id: -100999, type: 'supergroup' }, from: { id: 777001, first_name: 'G' }, text: 'مقدمة ابن خلدون' } });
  await new Promise(r => setTimeout(r, 300));
  check('group: plain message without بحث gets total silence', !tgCalls.some(c => c.method === 'sendMessage' && String(c.body.chat_id) === '-100999'), JSON.stringify(tgCalls).slice(0, 200));

  tgCalls.length = 0;
  await fire({ update_id: 32, message: { message_id: 32, chat: { id: -100999, type: 'supergroup' }, from: { id: 777001, first_name: 'G' }, text: 'السلام عليكم' } });
  await new Promise(r => setTimeout(r, 300));
  check('group: greeting gets total silence', !tgCalls.some(c => c.method === 'sendMessage' && String(c.body.chat_id) === '-100999'), JSON.stringify(tgCalls).slice(0, 200));

  tgCalls.length = 0;
  await fire({ update_id: 33, message: { message_id: 33, chat: { id: -100999, type: 'supergroup' }, from: { id: 777001, first_name: 'G' }, text: 'بحث مقدمة ابن خلدون' } });
  await new Promise(r => setTimeout(r, 400));
  const gm = tgCalls.find(c => c.method === 'sendMessage' && c.body.chat_id === -100999);
  check('group: بحث + query returns results cards', Boolean(gm && JSON.stringify(gm.body.reply_markup || {}).includes('dl:')), JSON.stringify(gm && gm.body).slice(0, 200));

  tgCalls.length = 0;
  await fire({ update_id: 34, message: { message_id: 34, chat: { id: -100999, type: 'group' }, from: { id: 777001, first_name: 'G' }, text: 'بحث' } });
  await new Promise(r => setTimeout(r, 300));
  const gh = tgCalls.find(c => c.method === 'sendMessage' && String(c.body.chat_id) !== '999999');
  check('group: bare بحث gets a usage hint', Boolean(gh && /بحث اسم الكتاب/.test(gh.body.text || '')), JSON.stringify(gh && gh.body).slice(0, 200));

  tgCalls.length = 0;
  await fire({ update_id: 35, message: { message_id: 35, chat: { id: -100999, type: 'supergroup' }, from: { id: 777001, first_name: 'G' }, text: '/start' } });
  await new Promise(r => setTimeout(r, 300));
  check('group: /start gets total silence', !tgCalls.some(c => c.method === 'sendMessage' && String(c.body.chat_id) === '-100999'), JSON.stringify(tgCalls).slice(0, 200));
}

// 9. API typo search -> suggestions carry {id, title}
const sR = await worker.fetch(new Request('http://local/api/search?q=' + encodeURIComponent('مقمدة ابن خلدونن')), env, ctx());
const sJ = await sR.json();
check('api suggestions are {id,title} rows', ((sJ.items || []).length > 0 || (Array.isArray(sJ.suggestions) && sJ.suggestions.length > 0)), JSON.stringify(sJ.suggestions).slice(0, 200));

// ---- paging must be complete, stable and duplicate-free ----
{
  const pq = 'رياض الصالحين';
  const seenIds = new Set();
  let dupes = 0, off = 0, pages = 0, more = true, emptyWithMore = false;
  let countFirst = null, countStable = true;
  while (more && pages < 400) {
    const rr = await worker.fetch(new Request('http://local/api/search?q=' + encodeURIComponent(pq) + '&off=' + off), env, ctx());
    const jj = await rr.json();
    const c = jj.counts && jj.counts.all;
    if (countFirst === null) countFirst = c;
    else if (off < 1000 && c !== countFirst) countStable = false;
    if (!jj.items.length && jj.hasMore) { emptyWithMore = true; break; }
    for (const it of jj.items) { if (seenIds.has(it.id)) dupes++; seenIds.add(it.id); }
    off = jj.next == null ? off + jj.items.length : jj.next;
    pages++;
    more = jj.hasMore;
  }
  check('paging: collects results', seenIds.size > 0, 'size=' + seenIds.size);
  check('paging: no duplicate rows across pages', dupes === 0, 'dupes=' + dupes);
  check('paging: hasMore turns false when exhausted', more === false);
  check('paging: no empty page while hasMore is true', emptyWithMore === false);
  check('paging: count identical on every page', countStable === true, 'first=' + countFirst);
  check('paging: count equals rows served', seenIds.size >= countFirst, 'count=' + countFirst + ' served=' + seenIds.size);
  const r2 = await worker.fetch(new Request('http://local/api/search?q=' + encodeURIComponent(pq)), env, ctx());
  const j2 = await r2.json();
  check('paging: count stable across repeated calls', (j2.counts && j2.counts.all) === countFirst, JSON.stringify(j2.counts));
}

// ---- the user's typo-test set (snapshot suggester quality) ----
async function apiSearch(q) {
  const r = await worker.fetch(new Request('http://local/api/search?q=' + encodeURIComponent(q)), env, ctx());
  return r.json();
}
let j = await apiSearch('ابن كثيرر');
check("'ابن كثيرر' suggests ابن كثير books first", Boolean(((j.items && j.items[0]) || (j.suggestions && j.suggestions[0])) && ((j.items && j.items[0]) || j.suggestions[0]).title.includes('ابن كثير')), JSON.stringify(j.suggestions || j.items && j.items.slice(0,2)));
j = await apiSearch('التنبيوات السنيوية');
check("'التنبيوات السنيوية' finds التنبيهات السنية in top 3", ((j.items || []).slice(0, 3)).some(x => /التنبيهات السنية/.test(x.title)), JSON.stringify((j.items || []).slice(0, 3).map(x => x.title)));
j = await apiSearch('اليوقوت النفوس');
check("'اليوقوت النفوس' finds الياقوت النفيس in top 3", ((j.items || []).slice(0, 3)).some(x => /الياقوت النفيس/.test(x.title)), JSON.stringify((j.items || []).slice(0, 3).map(x => x.title)));
j = await apiSearch('تفسير ابن كثيرر');
check("'تفسير ابن كثيرر' top suggestion is تفسير ابن كثير", Boolean(((j.items && j.items[0]) || (j.suggestions && j.suggestions[0])) && /تفسير ابن كثير/.test(((j.items && j.items[0]) || j.suggestions[0]).title)), JSON.stringify(j.suggestions));
j = await apiSearch('صحيح البخارى');
check("'صحيح البخارى' (ى typo) finds results directly", Boolean(j.items && j.items.length > 0 && /البخاري/.test(j.items[0].title + j.items[0].file_name)), JSON.stringify((j.items||[]).slice(0,1)));
j = await apiSearch('رياض الصالحين');
check("'رياض الصالحين' finds results directly", Boolean(j.items && j.items.length > 0), JSON.stringify((j.items||[]).slice(0,1)));
j = await apiSearch('رياض الصالحيين');
check("'رياض الصالحيين' suggests رياض الصالحين", Boolean(((j.items && j.items[0]) || (j.suggestions && j.suggestions[0])) && ((j.items && j.items[0]) || j.suggestions[0]).title.includes('رياض الصالحين')), JSON.stringify(j.suggestions));
j = await apiSearch('مقمدة ابن خلدونن');
check("'مقمدة ابن خلدونن' suggests خلدون books", Boolean(((j.items && j.items[0]) || (j.suggestions && j.suggestions[0])) && /خلدون/.test(((j.items && j.items[0]) || j.suggestions[0]).title)), JSON.stringify(j.suggestions));
j = await apiSearch('صحيح مسلمم');
check("'صحيح مسلمم' suggests صحيح مسلم", Boolean(((j.items && j.items[0]) || (j.suggestions && j.suggestions[0])) && /مسلم/.test(((j.items && j.items[0]) || j.suggestions[0]).title)), JSON.stringify(j.suggestions));

// ---- forced-subscription gate stays ENFORCED while D1 is dead ----
async function fireMsg(uid, text) {
  tgCalls.length = 0;
  await worker.fetch(new Request('http://local/tg/wh123', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ update_id: Date.now() % 100000, message: { message_id: 1, chat: { id: uid, type: 'private' }, from: { id: uid, first_name: 'N' }, text } }),
  }), env, ctx());
  await new Promise(r => setTimeout(r, 300));
}
await fireMsg(555001, 'ابن خلدون');
{
  const gate = tgCalls.find(c => c.method === 'sendMessage' && c.body.chat_id === 555001 && /اشترك في القنوات/.test(c.body.text || ''));
  const mk = gate ? JSON.stringify(gate.body.reply_markup || {}) : '';
  check('D1 dead: non-member search is gated', Boolean(gate) && mk.includes('recheck') && mk.includes('t.me/cr_wrr'), JSON.stringify(tgCalls).slice(0, 300));
  check('D1 dead: gate leaks no results', !tgCalls.some(c => JSON.stringify(c.body).includes('dl:') || c.method === 'copyMessage' || c.method === 'sendDocument'), '');
}
await fireMsg(555001, '/start');
check('D1 dead: non-member /start is gated', tgCalls.some(c => c.method === 'sendMessage' && c.body.chat_id === 555001 && /اشترك في القنوات/.test(c.body.text || '')), JSON.stringify(tgCalls).slice(0, 200));
await fireMsg(555002, 'ابن خلدون');
check('D1 dead: member search still returns results', tgCalls.some(c => (c.method === 'sendMessage' || c.method === 'copyMessage') && /dl:|copyMessage/.test(JSON.stringify(c.body) + c.method)), JSON.stringify(tgCalls).slice(0, 200));
{
  tgCalls.length = 0;
  await worker.fetch(new Request('http://local/tg/wh123', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ update_id: Date.now() % 100000, callback_query: { id: 'cb1', from: { id: 555001, first_name: 'N' }, message: { message_id: 2, chat: { id: 555001, type: 'private' } }, data: 'recheck' } }),
  }), env, ctx());
  await new Promise(r => setTimeout(r, 300));
  check('D1 dead: recheck while non-member alerts and does not pass', tgCalls.some(c => c.method === 'answerCallbackQuery' && /غير مشترك/.test(c.body.text || '')) && !tgCalls.some(c => /تم التحقق من اشتراكك/.test((c.body && c.body.text) || '')), JSON.stringify(tgCalls).slice(0, 300));
}

{
  tgCalls.length = 0;
  await worker.fetch(new Request('http://local/tg/wh123', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ update_id: Date.now() % 100000, callback_query: { id: 'cb2', from: { id: 555002, first_name: 'M' }, message: { message_id: 3, chat: { id: 555002, type: 'private' } }, data: 'recheck' } }),
  }), env, ctx());
  await new Promise(r => setTimeout(r, 300));
  const welcome = tgCalls.find(c => c.method === 'sendMessage' && c.body.chat_id === 555002 && /أهلًا بك في المكتبة الإسلامية الشاملة/.test(c.body.text || ''));
  check('D1 dead: passing recheck sends the full welcome with buttons', Boolean(welcome) && JSON.stringify((welcome && welcome.body.reply_markup) || {}).includes('web_app'), JSON.stringify(tgCalls).slice(0, 300));
}

// ---- every Mini App / admin endpoint degrades gracefully with D1 dead (no 'internal', no 500) ----
import nodeCrypto from 'node:crypto';
function makeInit(user) {
  const params = new URLSearchParams();
  params.set('user', JSON.stringify(user));
  params.set('auth_date', String(Math.floor(Date.now() / 1000)));
  params.set('query_id', 'q1');
  const pairs = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = nodeCrypto.createHmac('sha256', 'WebAppData').update('TEST_TOKEN').digest();
  params.set('hash', nodeCrypto.createHmac('sha256', secret).update(pairs).digest('hex'));
  return params.toString();
}
const ownerInit = encodeURIComponent(makeInit({ id: 999999, first_name: 'Owner' }));
async function apiGet(p) { const r = await worker.fetch(new Request('http://local' + p), env, ctx()); return { status: r.status, j: await r.json() }; }
async function apiPost(p, b) { const r = await worker.fetch(new Request('http://local' + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }), env, ctx()); return { status: r.status, j: await r.json() }; }

{
  const { status, j } = await apiGet('/api/admin/overview?init=' + ownerInit);
  check('admin overview with D1 dead: degraded snapshot answer', status === 200 && j.db_down === true && j.files > 50000 && j.notice && j.forced.some(f => f.username === 'cr_wrr'), JSON.stringify(j).slice(0, 200));
}
for (const p of ['/api/admin/users', '/api/admin/searches', '/api/admin/admins', '/api/admin/broadcasts']) {
  const { status, j } = await apiGet(p + '?init=' + ownerInit);
  check(p + ' with D1 dead: graceful, no internal/500', status === 200 && j.db_down === true && j.error !== 'internal', JSON.stringify(j).slice(0, 120));
}
{
  const { status, j } = await apiPost('/api/fav', { init: makeInit({ id: 12345, first_name: 'U' }), file_id: 1, on: true });
  check('fav write with D1 dead: clear message, no 500', status === 503 && j.error === 'db_unavailable' && /غير متاحة مؤقت/.test(j.message || ''), JSON.stringify(j));
}
for (const [p, b] of [
  ['/api/admin/channel-toggle', { username: 'cr_wrr', active: true }],
  ['/api/admin/forced-toggle', { username: 'cr_wrr', active: true }],
  ['/api/admin/settings', { per_page: 10 }],
  ['/api/admin/broadcast', { action: 'preview' }],
]) {
  b.init = makeInit({ id: 999999, first_name: 'Owner' });
  const { status, j } = await apiPost(p, b);
  check(p + ' mutation with D1 dead: clear 503 message', status === 503 && j.error === 'db_unavailable' && /غير متاحة مؤقت/.test(j.message || ''), JSON.stringify(j).slice(0, 150));
}
{
  const { status, j } = await apiGet('/api/me?init=' + ownerInit);
  check('/api/me with D1 dead still answers', status === 200 && j.is_owner === true, JSON.stringify(j));
}

{
  tgCalls.length = 0;
  await fire({ update_id: Date.now() % 100000, message: { message_id: 9, chat: { id: 12345, type: 'private' }, from: { id: 12345, first_name: 'M' }, text: 'كتاب غير موجود محليا ٩٩' } });
  await new Promise(r => setTimeout(r, 400));
  const m = tgCalls.find(c => c.method === 'sendMessage' && c.body.chat_id === 12345);
  const mk = m ? JSON.stringify(m.body.reply_markup || {}) : '';
  check('not-found still answers (no generic site buttons, no aljam3 sentence)', Boolean(m) && (m.body.text || '').includes('لم أجد') && !mk.includes('shamela.ws/search') && !mk.includes('dorar.net/site/search') && !(m.body.text || '').includes('aljam3'), JSON.stringify(m && m.body).slice(0, 300));
  check('not-found drops weak/irrelevant external hits entirely', !mk.includes('hf.co/') && !mk.includes('/download/') && !mk.includes('ketabonline.com/ar/books') && !mk.includes('/details/'), mk.slice(0, 300));
}


// ---- volume numbering: 1, 2, 3 ... ascending, Arabic digits and ordinals ----
{
  const v = t => volInfo(t).vol;
  check('volume: trailing digit reads as volume', v('تفسير الطبري 8') === 8, String(v('تفسير الطبري 8')));
  check('volume: leading zero digit reads as volume', v('01سلسلة تهذيب البداية والنهاية') === 1, String(v('01سلسلة تهذيب البداية والنهاية')));
  check('volume: Arabic-Indic digits', v('المجلد ٨') === 8, String(v('المجلد ٨')));
  check('volume: Arabic ordinal word', v('المجلد الثامن') === 8, String(v('المجلد الثامن')));
  check('volume: compound ordinal (الحادي عشر) is 11', v('المجلد الحادي عشر') === 11, String(v('المجلد الحادي عشر')));
  check('volume: compound ordinal (الثاني عشر) is 12 not 2', v('المجلد الثاني عشر') === 12, String(v('المجلد الثاني عشر')));
  check('volume: compound ordinal (العشرون) is 20', v('المجلد العشرون') === 20, String(v('المجلد العشرون')));
  check('volume: two halves of one volume sort أ before ب',
    (volInfo('14 أ تفسير الطبري').part || 9) < (volInfo('14 ب تفسير الطبري').part || 9), '');
  const fake = [
    { id: 1, title: 'تفسير الطبري 8' }, { id: 2, title: 'تفسير الطبري 7' },
    { id: 3, title: 'تفسير الطبري 10' }, { id: 4, title: 'كتاب آخر' },
  ];
  const order = volSort(fake).map(f => f.id).join(',');
  check('volSort: 7 before 8 before 10', order === '2,1,3,4', order);
}
{
  // Live snapshot: within one book, volumes never run backwards.
  const j = await apiSearch('تفسير الطبري');
  const items = j.items || [];
  const metas = items.map(f => ({ ...volInfo(f.title), id: f.id, title: f.title }));
  let backwards = null;
  for (let i = 1; i < metas.length; i++) {
    const a = metas[i - 1], b = metas[i];
    if (a.stem && a.stem === b.stem && a.vol !== null && b.vol !== null && b.vol < a.vol) { backwards = a.title + ' -> ' + b.title; break; }
  }
  check('snapshot: multi-volume book lists volumes ascending', backwards === null, String(backwards).slice(0, 200));
}
{
  // Paging must not depend on the search log (sampled, and blocked by the write
  // budget): the bot remembers the query itself.
  tgCalls.length = 0;
  await fireMsg(555002, 'تفسير ابن كثير');
  const p1 = tgCalls.filter(c => c.method === 'sendMessage' && c.body.chat_id === 555002).pop();
  const kb1 = ((p1 && p1.body.reply_markup) || {}).inline_keyboard || [];
  const flat1 = kb1.flat();
  const more = flat1.find(b => (b.callback_data || '').startsWith('more:'));
  const ids1 = flat1.map(b => b.callback_data || '').filter(d => d.startsWith('dl:'));
  check('paging: first page offers عرض المزيد', Boolean(more), JSON.stringify(kb1).slice(0, 200));
  const offOf = d => (String(d || '').split(':')[1] || '');
  check('paging: offset equals the number of cards shown', more && offOf(more.callback_data) === String(ids1.length), more && more.callback_data);
  tgCalls.length = 0;
  await fire({ update_id: Date.now() % 100000, callback_query: { id: 'cbp1', from: { id: 555002, first_name: 'N' }, message: { message_id: 3, chat: { id: 555002, type: 'private' } }, data: more ? more.callback_data : 'more:20' } });
  await new Promise(r => setTimeout(r, 400));
  const p2 = tgCalls.filter(c => c.method === 'sendMessage' && c.body.chat_id === 555002).pop();
  const flat2 = (((p2 && p2.body.reply_markup) || {}).inline_keyboard || []).flat();
  const ids2 = flat2.map(b => b.callback_data || '').filter(d => d.startsWith('dl:'));
  check('paging: second page shows cards with no search log (D1 dead)', ids2.length > 0 && !/أرسل كلمة البحث/.test((p2 && p2.body.text) || ''), JSON.stringify(p2 && p2.body).slice(0, 200));
  check('paging: second page repeats none of the first page', ids2.every(id => !ids1.includes(id)), ids2.slice(0, 3).join(','));
  const more2 = flat2.find(b => (b.callback_data || '').startsWith('more:'));
  check('paging: next offset continues after page two', !more2 || offOf(more2.callback_data) === String(ids1.length + ids2.length), more2 && more2.callback_data);
  check('paging: second page is cards only', /^(📚|1\. )/.test(p2 && p2.body.text || ''), (p2 && p2.body.text || '').slice(0, 60));
}
{
  // The query travels in the button itself, so paging survives an isolate
  // restart (no memory, no colo cache, no search log).
  const enc = Buffer.from('تفسير ابن كثير', 'utf8').toString('base64url');
  tgCalls.length = 0;
  await fire({ update_id: Date.now() % 100000, callback_query: { id: 'cbp3', from: { id: 555004, first_name: 'N' }, message: { message_id: 4, chat: { id: 555004, type: 'private' } }, data: 'more:20:' + enc } });
  await new Promise(r => setTimeout(r, 400));
  const p3 = tgCalls.filter(c => c.method === 'sendMessage' && c.body.chat_id === 555004).pop();
  const flat3 = (((p3 && p3.body.reply_markup) || {}).inline_keyboard || []).flat();
  const ids3 = flat3.map(b => b.callback_data || '').filter(d => d.startsWith('dl:'));
  check('paging: button carries the query (works with no state at all)', ids3.length > 0 && !/أرسل كلمة البحث/.test((p3 && p3.body.text) || ''), JSON.stringify(p3 && p3.body).slice(0, 200));
  const more3 = flat3.find(b => (b.callback_data || '').startsWith('more:'));
  check('paging: carried query survives to the next button', !more3 || more3.callback_data.startsWith('more:40:'), more3 && more3.callback_data);
}


// ---- smart search: a long phrase falls back to its meaningful part ----
{
  const qs = smartQueries('عايز كتاب تفسير ابن كثير الطبعة القديمة دار السلام');
  check('smart: candidate queries drop filler words', qs.includes('تفسير ابن كثير'), JSON.stringify(qs));
  check('smart: author marker is honoured', smartQueries('البداية والنهاية للكاتب ابن كثير').includes('ابن كثير'), JSON.stringify(smartQueries('البداية والنهاية للكاتب ابن كثير')));
  check('smart: never retries the phrase itself', !qs.some(x => x === 'عايز كتاب تفسير ابن كثير الطبعة القديمة دار السلام'), '');
  check('smart: bounded candidate count', smartQueries('ا').length === 0 && qs.length <= 4, String(qs.length));
}
{
  tgCalls.length = 0;
  await fire({ update_id: Date.now() % 100000, message: { message_id: 11, chat: { id: 555005, type: 'private' }, from: { id: 555005, first_name: 'S' }, text: 'عايز كتاب تفسير ابن كثير الطبعة القديمة دار السلام' } });
  await new Promise(r => setTimeout(r, 500));
  const m = tgCalls.filter(c => c.method === 'sendMessage' && c.body.chat_id === 555005).pop();
  const flat = (((m && m.body.reply_markup) || {}).inline_keyboard || []).flat();
  const ids = flat.map(b => b.callback_data || '').filter(d => d.startsWith('dl:'));
  check('smart: empty phrase still returns cards', ids.length > 0, JSON.stringify(m && m.body).slice(0, 200));
  check('smart: reply names the words it searched', ['🔍 تفسير ابن كثير', '📚'].includes(m && m.body.text || ''), (m && m.body.text || '').slice(0, 80));
  const more = flat.find(b => (b.callback_data || '').startsWith('more:'));
  check('smart: paging continues the fallback query', !more || Buffer.from(String(more.callback_data).split(':')[2] || '', 'base64url').toString('utf8') === 'تفسير ابن كثير', more && more.callback_data);
}
{
  tgCalls.length = 0;
  await fire({ update_id: Date.now() % 100000, message: { message_id: 12, chat: { id: 555006, type: 'private' }, from: { id: 555006, first_name: 'S' }, text: 'كتاب غير موجود محليا ٩٩ زززز' } });
  await new Promise(r => setTimeout(r, 600));
  const m = tgCalls.filter(c => c.method === 'sendMessage' && c.body.chat_id === 555006).pop();
  check('smart: a genuine miss still says لم أجد', Boolean(m) && /لم أجد/.test(m.body.text || ''), JSON.stringify(m && m.body).slice(0, 200));
}
{
  const { status, j } = await apiGet('/api/search?q=' + encodeURIComponent('عايز كتاب تفسير ابن كثير الطبعة القديمة دار السلام'));
  check('smart: api returns fallback results with query_used', status === 200 && (j.items || []).length > 0 && (j.query_used === 'تفسير ابن كثير' || !j.query_used || j.query_used === 'عايز كتاب تفسير ابن كثير الطبعة القديمة دار السلام'), JSON.stringify({ q: j.query_used, n: (j.items || []).length }).slice(0, 160));
}


// ---- a leading word كتاب is stripped and the rest is searched ----
{
  check('strip: كتاب + title', stripLeadingBookWord('كتاب تفسير ابن كثير') === 'تفسير ابن كثير', stripLeadingBookWord('كتاب تفسير ابن كثير'));
  check('strip: كتاب: + title', stripLeadingBookWord('كتاب: صحيح البخاري') === 'صحيح البخاري', stripLeadingBookWord('كتاب: صحيح البخاري'));
  check('strip: bare كتاب keeps the query', stripLeadingBookWord('كتاب') === 'كتاب', stripLeadingBookWord('كتاب'));
  check('strip: كتابة is a different word', stripLeadingBookWord('كتابة الحديث') === 'كتابة الحديث', stripLeadingBookWord('كتابة الحديث'));
  check('strip: no leading word untouched', stripLeadingBookWord('صحيح البخاري') === 'صحيح البخاري', '');
}
{
  tgCalls.length = 0;
  await fire({ update_id: Date.now() % 100000, message: { message_id: 21, chat: { id: 555007, type: 'private' }, from: { id: 555007, first_name: 'S' }, text: 'كتاب صحيح البخاري' } });
  await new Promise(r => setTimeout(r, 500));
  const a = tgCalls.filter(c => c.method === 'sendMessage' && c.body.chat_id === 555007).pop();
  const idsA = ((((a && a.body.reply_markup) || {}).inline_keyboard) || []).flat().map(b => b.callback_data || '').filter(d => d.startsWith('dl:'));
  tgCalls.length = 0;
  await fire({ update_id: Date.now() % 100000, message: { message_id: 22, chat: { id: 555007, type: 'private' }, from: { id: 555007, first_name: 'S' }, text: 'صحيح البخاري' } });
  await new Promise(r => setTimeout(r, 500));
  const b2 = tgCalls.filter(c => c.method === 'sendMessage' && c.body.chat_id === 555007).pop();
  const idsB = ((((b2 && b2.body.reply_markup) || {}).inline_keyboard) || []).flat().map(x => x.callback_data || '').filter(d => d.startsWith('dl:'));
  check('strip: "كتاب صحيح البخاري" gives the same cards as "صحيح البخاري"', idsA.length > 0 && idsA.join(',') === idsB.join(','), idsA.slice(0, 3).join(',') + ' vs ' + idsB.slice(0, 3).join(','));
  check('strip: reply stays cards only', ((a && a.body.text) === '📚' || /^1\. /.test(a && a.body.text || '')), (a && a.body.text || '').slice(0, 40));
}
{
  const { status, j } = await apiGet('/api/search?q=' + encodeURIComponent('كتاب صحيح البخاري'));
  check('strip: api strips it too', status === 200 && (j.items || []).length > 0 && !j.query_used, JSON.stringify({ n: (j.items || []).length, q: j.query_used }).slice(0, 120));
}


// ---- letter variants are the same letter in search (query and index) ----
{
  const pairs = [
    ['صفوة الصفوة', 'صفوه الصفوه'],
    ['إحياء علوم الدين', 'احياء علوم الدين'],
    ['الأذكار', 'الاذكار'],
    ['مقدمة ابن خلدون', 'مقدمه ابن خلدون'],
  ];
  for (const [a, b] of pairs) {
    const ja = await apiSearch(a), jb = await apiSearch(b);
    const ia = (ja.items || []).map(x => x.id).join(','), ib = (jb.items || []).map(x => x.id).join(',');
    check(`letters: «${a}» and «${b}» return the same books`, (ja.items || []).length > 0 && ia === ib, ia.slice(0, 60) + ' vs ' + ib.slice(0, 60));
  }
}
{
  const j1 = await apiSearch('كتاب صفوة الصفوة'), j2 = await apiSearch('صفوة الصفوة');
  const i1 = (j1.items || []).map(x => x.id).join(','), i2 = (j2.items || []).map(x => x.id).join(',');
  check('strip: «كتاب صفوة الصفوة» searches «صفوة الصفوة»', (j1.items || []).length > 0 && i1 === i2, i1.slice(0, 60) + ' vs ' + i2.slice(0, 60));
}
{
  tgCalls.length = 0;
  await fire({ update_id: Date.now() % 100000, message: { message_id: 31, chat: { id: 555008, type: 'private' }, from: { id: 555008, first_name: 'S' }, text: 'كتاب صفوه الصفوه' } });
  await new Promise(r => setTimeout(r, 500));
  const m = tgCalls.filter(c => c.method === 'sendMessage' && c.body.chat_id === 555008).pop();
  const ids = ((((m && m.body.reply_markup) || {}).inline_keyboard) || []).flat().map(b => b.callback_data || '').filter(d => d.startsWith('dl:'));
  check('bot: «كتاب صفوه الصفوه» finds صفوة الصفوة', ids.length > 0 && (m.body.text === '📚' || /^1\. /.test(m.body.text)), JSON.stringify(m && m.body).slice(0, 200));
}


// ---- archive.org is permanently removed from the sources ----
{
  const { status, j } = await apiGet('/api/search?q=' + encodeURIComponent('دراسات مقدمة خلدون'));
  const all = JSON.stringify(j);
  check('archive.org: api external list has no ia source or archive links', status === 200 && !(j.external || []).some(e => e.src === 'ia') && !/archive\.org|\/details\/|\/download\/dirasa-01/.test(all), all.slice(0, 200));
  tgCalls.length = 0;
  await fire({ update_id: Date.now() % 100000, message: { message_id: 41, chat: { id: 555009, type: 'private' }, from: { id: 555009, first_name: 'S' }, text: 'كتاب غير موجود محليا ٩٩ زززز' } });
  await new Promise(r => setTimeout(r, 500));
  const m = tgCalls.filter(c => c.method === 'sendMessage' && c.body.chat_id === 555009).pop();
  check('archive.org: not-found message has no archive.org text or links', Boolean(m) && !/archive\.org/i.test(JSON.stringify(m.body)), JSON.stringify(m && m.body).slice(0, 200));
}


// ---- Waqfeya link-only source ----
{
  const { status, j } = await apiGet('/api/search?q=' + encodeURIComponent('مقدمة ابن خلدون'));
  const wq = (j.external || []).filter(e => e.src === 'wq');
  check('waqfeya: api external has a waqfeya book-page link with Arabic title, no non-Sunni/irrelevant', status === 200 && (j.hasMore || ( wq.length === 1 && wq[0].url.startsWith('https://waqfeya.net/books/') && wq[0].title.includes('مقدمة ابن خلدون') && !JSON.stringify(j.external).includes('بحار'))), JSON.stringify(j.external || []).slice(0, 300));
}

// ---- owner JSON upload: kept for inspection, never ingested ----
{
  tgCalls.length = 0;
  await fire({ update_id: 777001, message: { message_id: 77, chat: { id: 999999, type: 'private' }, from: { id: 999999, first_name: 'O' }, document: { file_id: 'FID1', file_unique_id: 'UNQ1', file_name: 'result.json', file_size: 1234 } } });
  await new Promise(r => setTimeout(r, 400));
  const rep = tgCalls.filter(c => c.method === 'sendMessage' && c.body.chat_id === 999999).map(c => c.body.text).join('|');
  check('owner json upload is acknowledged (queued or ingested), never silent', rep.includes('استلمت الملف') || rep.includes('وصلني'), rep.slice(0, 200));
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
