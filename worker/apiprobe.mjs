import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import worker from './worker.js';
const SNAP_DIR = new URL('../snapshot', import.meta.url).pathname;
const snapServer = http.createServer(async (req, res) => {
  try {
    const data = await readFile(path.join(SNAP_DIR, decodeURIComponent(req.url.split('?')[0])));
    res.setHeader('content-type', 'application/json'); res.end(data);
  } catch (e) { res.statusCode = 404; res.end('nf'); }
});
await new Promise(r => snapServer.listen(8797, r));
const deadDB = { prepare() { return { bind() { return this; }, first: async () => { throw new Error('no db'); }, run: async () => { throw new Error('no db'); }, all: async () => { throw new Error('no db'); } }; }, batch: async () => { throw new Error('no db'); } };
const env = { DB: deadDB, BOT_TOKEN: 'T', INGEST_SECRET: 'i', WEBHOOK_SECRET: 'w', ADMIN_SETUP_CODE: 'a', MAIN_CHANNEL: 'cr_wrr', BOT_USERNAME: 'b', OWNER_ID: '999999', TG_API_BASE: 'http://127.0.0.1:1', SNAPSHOT_BASE: 'http://127.0.0.1:8797', IA_API_BASE: 'http://127.0.0.1:1', KB_API_BASE: 'http://127.0.0.1:1', AJ_API_BASE: 'http://127.0.0.1:1' };
const q = process.argv[2] || 'تفسير الطبري';
const off = parseInt(process.argv[3] || '0', 10);
const c = { promises: [], waitUntil(p) { this.promises.push(p); } };
const r = await worker.fetch(new Request(`http://local/api/search?q=${encodeURIComponent(q)}&off=${off}&limit=20`), env, c);
await Promise.allSettled(c.promises);
const j = await r.json();
console.log('hasMore', j.hasMore, 'counts', JSON.stringify(j.counts));
(j.items || []).forEach((f, i) => console.log(String(off + i + 1).padStart(3), f.id, '|', f.title));
process.exit(0);
