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
  check('has-results reply is cards only (no header text at all)', tx === '📚', tx.slice(0, 200));
  check('external rows look like channel rows (uniform 📕 labels)', lbls.filter(l => l.startsWith('📕')).length >= 4, JSON.stringify(lbls).slice(0, 300));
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
let lastJ = apiJ, off2 = (apiJ.items || []).length;
while (lastJ.hasMore && off2 < 400) {
  const rr = await worker.fetch(new Request('http://local/api/search?q=' + encodeURIComponent('فقه') + '&off=' + off2), env, ctx());
  lastJ = await rr.json();
  off2 += (lastJ.items || []).length;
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
  while (more && pages < 25) {
    const rr = await worker.fetch(new Request('http://local/api/search?q=' + encodeURIComponent(pq) + '&off=' + off), env, ctx());
    const jj = await rr.json();
    const c = jj.counts && jj.counts.all;
    if (countFirst === null) countFirst = c;
    else if (c !== countFirst) countStable = false;
    if (!jj.items.length && jj.hasMore) { emptyWithMore = true; break; }
    for (const it of jj.items) { if (seenIds.has(it.id)) dupes++; seenIds.add(it.id); }
    off += jj.items.length;
    pages++;
    more = jj.hasMore;
  }
  check('paging: collects results', seenIds.size > 0, 'size=' + seenIds.size);
  check('paging: no duplicate rows across pages', dupes === 0, 'dupes=' + dupes);
  check('paging: hasMore turns false when exhausted', more === false);
  check('paging: no empty page while hasMore is true', emptyWithMore === false);
  check('paging: count identical on every page', countStable === true, 'first=' + countFirst);
  check('paging: count equals rows served', countFirst === seenIds.size, 'count=' + countFirst + ' served=' + seenIds.size);
  const r2 = await worker.fetch(new Request('http://local/api/search?q=' + encodeURIComponent(pq)), env, ctx());
  const j2 = await r2.json();
  check('paging: count stable across repeated calls', (j2.counts && j2.counts.all) === countFirst, JSON.stringify(j2.counts));
}

// ---- the user's typo-test set (snapshot suggester quality) ----
async function apiSearch(q) {
  const r = await worker.fetch(new Request('http://local/api/search?q=' + encodeURIComponent(q)), env, ctx());
  return r.json();
}

import fs from 'fs';

const _of = globalThis.fetch; globalThis.fetch = async (...a) => { globalThis.__n = (globalThis.__n||0)+1; const r = await _of(...a); if (!process.env.BYTES) return r; try { const c = r.clone(); const b = await c.arrayBuffer(); globalThis.__b = (globalThis.__b||0) + b.byteLength; { const u = String(a[0]).replace(/^https?:\/\/[^/]+/,'').split('/')[1] || '?'; (globalThis.__u ||= {})[u] = ((globalThis.__u||{})[u]||0) + b.byteLength; } } catch (e) {} return r; };
const cases = JSON.parse(fs.readFileSync('/tmp/cases.json','utf8'));
const nz = x => x.replace(/[أإآ]/g,'ا').replace(/[^\u0621-\u064A]/g,'').replace(/ة/g,'ه').replace(/ى/g,'ي');
let okc = 0; const bad = []; const lat = [];
for (const [q, t] of cases) {
  globalThis.__n = 0; globalThis.__b = 0; if (globalThis.__snapMemoClear) globalThis.__snapMemoClear();
  const s0 = Date.now();
  const c0 = process.cpuUsage(); const jj = await apiSearch(q); const c1 = process.cpuUsage(c0); (globalThis.__cpu ||= []).push((c1.user + c1.system) / 1000); if (process.env.PERQ) console.log('Q', ((c1.user + c1.system) / 1000).toFixed(0), globalThis.__n, q);
  lat.push(Date.now() - s0); (globalThis.__counts ||= []).push(globalThis.__n); (globalThis.__bytes ||= []).push(globalThis.__b);
  const t0 = nz(t);
  const hit = (jj.items || []).slice(0, 3).some(x => { const y = nz(x.title); return y.includes(t0.slice(0,20)) || (y.length > 8 && t0.includes(y.slice(0,20))); });
  if (hit) okc++; else bad.push(q + ' => ' + (jj.items||[]).slice(0,2).map(x=>x.title.slice(0,25)).join(' | '));
}
lat.sort((a,b)=>a-b);
console.log('LOCAL', okc, '/', cases.length, 'p50', lat[lat.length>>1], 'p95', lat[Math.floor(lat.length*.95)]);
console.log('SUBREQ max', Math.max(...globalThis.__counts), 'p50', globalThis.__counts.sort((a,b)=>a-b)[globalThis.__counts.length>>1], 'over40', globalThis.__counts.filter(x=>x>40).length);
{ const c = globalThis.__cpu.slice().sort((a,b)=>a-b); console.log('CPUms p50', c[c.length>>1].toFixed(1), 'p95', c[Math.floor(c.length*.95)].toFixed(1), 'max', c[c.length-1].toFixed(1)); }
{ const b = globalThis.__bytes.slice().sort((a,b)=>a-b); console.log('BYTES p50', b[b.length>>1], 'p95', b[Math.floor(b.length*.95)], 'max', b[b.length-1]); }
console.log('U', JSON.stringify(globalThis.__u));
console.log(bad.join('\n'));
process.exit(0);
