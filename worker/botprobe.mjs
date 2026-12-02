import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import worker from './worker.js';
const SNAP_DIR = new URL('../snapshot', import.meta.url).pathname;
const tgCalls = [];
const tgServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    const method = req.url.split('/').pop();
    tgCalls.push({ method, body: JSON.parse(body || '{}') });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, result: { message_id: 1, status: 'member' } }));
  });
});
await new Promise(r => tgServer.listen(8796, r));
const snapServer = http.createServer(async (req, res) => {
  try {
    const p = path.join(SNAP_DIR, decodeURIComponent(req.url.split('?')[0]));
    const data = await readFile(p);
    res.setHeader('content-type', 'application/json');
    res.end(data);
  } catch (e) { res.statusCode = 404; res.end('nf'); }
});
await new Promise(r => snapServer.listen(8797, r));
const deadDB = {
  prepare() { return { bind() { return this; }, first: async () => { throw new Error('no db'); }, run: async () => { throw new Error('no db'); }, all: async () => { throw new Error('no db'); } }; },
  batch: async () => { throw new Error('no db'); },
};
const env = {
  DB: deadDB, BOT_TOKEN: 'T', INGEST_SECRET: 'i', WEBHOOK_SECRET: 'w', ADMIN_SETUP_CODE: 'a',
  MAIN_CHANNEL: 'cr_wrr', BOT_USERNAME: 'ISLAMIC_BOOKS_LIBbot', OWNER_ID: '999999',
  TG_API_BASE: 'http://127.0.0.1:8796', SNAPSHOT_BASE: 'http://127.0.0.1:8797',
  IA_API_BASE: 'http://127.0.0.1:1', KB_API_BASE: 'http://127.0.0.1:1', AJ_API_BASE: 'http://127.0.0.1:1',
};
const ctx = () => ({ promises: [], waitUntil(p) { this.promises.push(p); } });
async function fire(update) {
  const c = ctx();
  const r = await worker.fetch(new Request('http://local/tg/w', { method: 'POST', body: JSON.stringify(update) }), env, c);
  await Promise.allSettled(c.promises);
  return r;
}
const labels = (m) => ((m.body.reply_markup || {}).inline_keyboard || []).map(row => row[0].text);
const q = process.argv[2] || 'تفسير ابن كثير';
tgCalls.length = 0;
await fire({ update_id: 1, message: { message_id: 1, chat: { id: 555, type: 'private' }, from: { id: 555, first_name: 'M' }, text: q } });
await new Promise(r => setTimeout(r, 800));
let m = tgCalls.filter(c => c.method === 'sendMessage').pop();
console.log('PAGE1 text:', JSON.stringify(m.body.text));
labels(m).forEach((t, i) => console.log('  ', i + 1, t));
const moreBtn = ((m.body.reply_markup || {}).inline_keyboard || []).flat().find(b => (b.callback_data || '').startsWith('more:'));
console.log('more callback:', moreBtn && moreBtn.callback_data);
if (moreBtn) {
  tgCalls.length = 0;
  await fire({ update_id: 2, callback_query: { id: 'cb1', from: { id: 555, first_name: 'M' }, message: { chat: { id: 555 } }, data: moreBtn.callback_data } });
  await new Promise(r => setTimeout(r, 800));
  const m2 = tgCalls.filter(c => c.method === 'sendMessage').pop();
  console.log('PAGE2 text:', JSON.stringify(m2.body.text));
  labels(m2).forEach((t, i) => console.log('  ', i + 1, t));
}
process.exit(0);
