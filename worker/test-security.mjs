// Security regression tests: webhook authenticity, fail-closed secrets,
// initData freshness, catalog upload gating, and health output redaction.
// Runs the real worker module against a mock Telegram API and a DB that fails
// every query (the strictest case: nothing may depend on D1 being up).
import http from 'node:http';
import crypto from 'node:crypto';
import worker from './worker.js';

const tgCalls = [];

const tgServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    const method = req.url.split('/').pop();
    let parsed = {};
    try { parsed = JSON.parse(body || '{}'); } catch (e) {}
    tgCalls.push({ method, body: parsed });
    let result = { ok: true, result: { status: 'member' } };
    if (method === 'getChatMember') result = { ok: true, result: { status: 'member' } };
    if (method === 'getWebhookInfo') result = { ok: true, result: { url: 'https://example.workers.dev/tg/LEAKEDSECRET123', pending_update_count: 0 } };
    if (method === 'sendMessage' || method === 'copyMessage' || method === 'sendDocument') result = { ok: true, result: { message_id: 1 } };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(result));
  });
});
await new Promise(r => tgServer.listen(8796, r));

// ---- D1 that is down for everything ----
const deadStmt = {
  bind() { return this; },
  async run() { throw new Error('D1 unavailable'); },
  async first() { throw new Error('D1 unavailable'); },
  async all() { throw new Error('D1 unavailable'); },
};
const deadDB = {
  prepare() { return { ...deadStmt }; },
  async batch() { throw new Error('D1 unavailable'); },
};

const SECRET = 'wh123';
const TOKEN = 'TEST_TOKEN';
const OWNER_ID = '999999';
const MONITOR_KEY = 'monkey';

function baseEnv(extra = {}) {
  return {
    DB: deadDB,
    BOT_TOKEN: TOKEN,
    INGEST_SECRET: 'ingest123',
    WEBHOOK_SECRET: SECRET,
    ADMIN_SETUP_CODE: 'setup123',
    MONITOR_KEY,
    OWNER_ID,
    MINIAPP_URL: 'http://miniapp.local/',
    BOT_USERNAME: 'ISLAMIC_BOOKS_LIBbot',
    MAIN_CHANNEL: 'cr_wrr',
    TG_API_BASE: 'http://127.0.0.1:8796',
    SNAPSHOT_BASE: 'http://127.0.0.1:1',
    WQ_API_BASE: 'http://127.0.0.1:1',
    KB_API_BASE: 'http://127.0.0.1:1',
    AJ_API_BASE: 'http://127.0.0.1:1',
    ...extra,
  };
}

function signInit(userId, authDate = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams();
  params.set('auth_date', String(authDate));
  params.set('query_id', 'AAE');
  params.set('user', JSON.stringify({ id: userId, first_name: 'T' }));
  const pairs = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort();
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(TOKEN).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(pairs.join('\n')).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

const sha40 = (tag) => crypto.createHash('sha256').update(tag + '|' + SECRET + '|' + TOKEN).digest('hex').slice(0, 40);
const HOOK_PATH = '/tg/' + sha40('wh');
const HOOK_TOKEN = sha40('st');

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} ${extra}`); }
}
function ctx() { return { promises: [], waitUntil(p) { this.promises.push(p); } }; }

async function post(path, body, headers = {}, env = baseEnv()) {
  const c = ctx();
  const r = await worker.fetch(new Request('http://local' + path, {
    method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers,
  }), env, c);
  await Promise.allSettled(c.promises);
  return r;
}

const startUpdate = (id = 1) => ({
  update_id: id,
  message: { message_id: id, chat: { id: 12345, type: 'private' }, from: { id: 12345, first_name: 'T' }, text: '/start' },
});

// ---- 1. webhook path is not the only gate ----
{
  const env = baseEnv();
  let r = await post('/tg/' + SECRET, startUpdate(), {}, env);
  check('leaked legacy path rejected in production', r.status === 404 || r.status === 401, 'status ' + r.status);

  r = await post('/tg/' + SECRET, startUpdate(), {}, baseEnv({ ALLOW_LEGACY_WEBHOOK: '1' }));
  check('legacy path accepted only during transition', r.status === 200, 'status ' + r.status);

  r = await post(HOOK_PATH, startUpdate(), {}, env);
  check('derived path without secret_token header rejected', r.status === 401, 'status ' + r.status);

  r = await post(HOOK_PATH, startUpdate(), { 'x-telegram-bot-api-secret-token': 'wrong' }, env);
  check('derived path with wrong secret_token rejected', r.status === 401, 'status ' + r.status);

  tgCalls.length = 0;
  r = await post(HOOK_PATH, startUpdate(), { 'x-telegram-bot-api-secret-token': HOOK_TOKEN }, env);
  check('derived path with correct secret_token accepted', r.status === 200, 'status ' + r.status);
  check('authentic update is processed', tgCalls.some(c => c.method === 'sendMessage'), JSON.stringify(tgCalls).slice(0, 200));
}

// ---- 2. ingest fails closed ----
{
  const noSecret = baseEnv({ INGEST_SECRET: '' });
  let r = await post('/ingest', { items: [] }, { authorization: 'Bearer undefined' }, noSecret);
  check('ingest refuses "Bearer undefined" when no secret is set', r.status === 401, 'status ' + r.status);
  r = await post('/ingest', { items: [] }, { authorization: 'Bearer wrong' }, baseEnv());
  check('ingest refuses a wrong bearer', r.status === 401, 'status ' + r.status);
  r = await post('/ingest', { items: [] }, {}, baseEnv());
  check('ingest refuses a missing bearer', r.status === 401, 'status ' + r.status);
}

// ---- 3. admin claim fails closed without a configured code ----
{
  const env = baseEnv({ ADMIN_SETUP_CODE: '' });
  tgCalls.length = 0;
  await post(HOOK_PATH, {
    update_id: 9,
    message: { message_id: 9, chat: { id: 12345, type: 'private' }, from: { id: 12345, first_name: 'T' }, text: '/start admin_undefined' },
  }, { 'x-telegram-bot-api-secret-token': HOOK_TOKEN }, env);
  const granted = tgCalls.some(c => c.method === 'sendMessage' && String(c.body.text || '').includes('تم تفعيل صلاحية المشرف'));
  check('/start admin_undefined grants nothing when no code is set', !granted, JSON.stringify(tgCalls).slice(0, 300));
}

// ---- 4. initData freshness ----
{
  const sign = (authDate) => signInit(Number(OWNER_ID), authDate);
  const now = Math.floor(Date.now() / 1000);
  let r;
  const c1 = ctx();
  r = await worker.fetch(new Request('http://local/api/me?init=' + encodeURIComponent(sign(now - 3 * 86400))), baseEnv(), c1);
  check('initData older than 24h is rejected', r.status === 401, 'status ' + r.status);
  const c2 = ctx();
  r = await worker.fetch(new Request('http://local/api/me?init=' + encodeURIComponent(sign(now))), baseEnv(), c2);
  check('fresh initData is accepted', r.status === 200, 'status ' + r.status);
}

// ---- 5. a stranger's upload goes to review, never into the catalog ----
{
  const env = baseEnv();
  const mk = (id, name, from) => ({
    update_id: id,
    message: {
      message_id: id, chat: { id: from, type: 'private' }, from: { id: from, first_name: 'T' },
      document: { file_id: 'F' + id, file_name: name, file_size: 100 },
    },
  });

  // executables are refused outright
  tgCalls.length = 0;
  await post(HOOK_PATH, mk(21, 'setup.exe', 12345), { 'x-telegram-bot-api-secret-token': HOOK_TOKEN }, env);
  let txt = tgCalls.filter(c => c.method === 'sendMessage').map(c => String(c.body.text || '')).join(' | ');
  check('executable upload is refused', txt.includes('الملفات المقبولة'), txt.slice(0, 200));

  // a book from a stranger is queued (or declined if the DB is down), never added
  tgCalls.length = 0;
  await post(HOOK_PATH, mk(22, 'كتاب المراجعة.pdf', 12345), { 'x-telegram-bot-api-secret-token': HOOK_TOKEN }, env);
  txt = tgCalls.filter(c => c.method === 'sendMessage').map(c => String(c.body.text || '')).join(' | ');
  check('stranger upload never enters the catalog', !txt.includes('تم إضافة كتاب'), txt.slice(0, 200));
  check('stranger upload is queued for review or declined, never silent',
    txt.includes('قيد المراجعة') || txt.includes('مش متاح'), txt.slice(0, 200));

  // the owner still goes straight in
  tgCalls.length = 0;
  await post(HOOK_PATH, mk(23, 'كتاب المراجعة.pdf', Number(OWNER_ID)), { 'x-telegram-bot-api-secret-token': HOOK_TOKEN }, env);
  const ownerTxt = tgCalls.filter(c => c.method === 'sendMessage').map(c => String(c.body.text || '')).join(' | ');
  check('owner upload skips the queue', !ownerTxt.includes('قيد المراجعة') && !ownerTxt.includes('الملفات المقبولة'), ownerTxt.slice(0, 200));
}

// ---- 5b. the review queue is admin-only ----
{
  let c = ctx();
  let r = await worker.fetch(new Request('http://local/api/admin/pending'), baseEnv(), c);
  check('pending queue refuses an anonymous caller', r.status === 401, 'status ' + r.status);

  c = ctx();
  r = await worker.fetch(new Request('http://local/api/admin/pending?init=' + encodeURIComponent(signInit(4242))), baseEnv(), c);
  check('pending queue refuses a normal user', r.status === 403, 'status ' + r.status);

  c = ctx();
  r = await worker.fetch(new Request('http://local/api/admin/pending', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ init: signInit(4242), id: 1, action: 'approve' }),
  }), baseEnv(), c);
  check('a normal user cannot approve a book', r.status === 403, 'status ' + r.status);
}

// ---- 6. health output never carries the webhook secret ----
{
  const c = ctx();
  const r = await worker.fetch(new Request('http://local/health/deep?key=' + MONITOR_KEY), baseEnv(), c);
  const j = await r.json();
  const raw = JSON.stringify(j);
  check('health key still required', r.status === 200, 'status ' + r.status);
  check('health masks the webhook secret', !raw.includes('LEAKEDSECRET123') && String(j.webhook.url || '').endsWith('/tg/***'), raw.slice(0, 300));
  check('health does not echo the last user query', !('q' in (j.search || {})), raw.slice(0, 300));
  const c2 = ctx();
  const r2 = await worker.fetch(new Request('http://local/health/deep?key=nope'), baseEnv(), c2);
  check('health rejects a wrong key', r2.status === 401, 'status ' + r2.status);
}

// ---- 7. unhandled errors do not leak a stack ----
{
  const env = baseEnv();
  env.DB = { prepare() { throw new Error('boom secret stack'); }, batch() { throw new Error('boom'); } };
  const c = ctx();
  const r = await worker.fetch(new Request('http://local/api/stats'), env, c);
  const txt = await r.text();
  check('500 body carries no stack trace', !/at .*\(.*:\d+:\d+\)/.test(txt) && !txt.includes('boom secret stack'), txt.slice(0, 200));
}

console.log(`\n${pass} passed, ${fail} failed`);
tgServer.close();
process.exit(fail ? 1 : 0);
