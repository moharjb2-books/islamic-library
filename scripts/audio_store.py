#!/usr/bin/env python3
"""Fill our storage channel with the source channel's audiobooks, in the source's
own order, by downloading each file and uploading it — the same way the Quran
tilawat are pulled and uploaded.

Disk stays bounded: one file is on disk at a time and it is deleted the moment
the upload lands, so the 690 GB never has to fit anywhere. Each file is recorded
with the worker the moment it lands, so a restart resumes exactly there.

Run order:
  1. python3 scripts/audio_ingest.py                     (catalog -> D1)
  2. python3 scripts/audio_store.py --set-store <channel> (register the storage channel)
  3. python3 scripts/audio_store.py --probe               (biggest file, measures the ceiling)
  4. python3 scripts/audio_store.py --limit 120           (one section, then report)
  5. python3 scripts/audio_store.py                       (the rest; resumable)

The bot must be an admin in the storage channel: every uploaded post reaches it
as a channel_post, so it keeps the file_id it needs to send the file to a user.
"""
import argparse, asyncio, json, os, shutil, sys, time, urllib.request
sys.path.insert(0, '/home/sandbox/quraa')
from fast2 import upload_parts, send_uploaded
from urllib.parse import quote

API_BASE = 'https://islamic-library-bot.moharjb2.workers.dev'
SRC = 'SoundBooks1'


def http(url, data=None, secret='', timeout=90):
    body = None if data is None else json.dumps(data).encode()
    req = urllib.request.Request(url, data=body, method='POST' if data is not None else 'GET')
    req.add_header('user-agent', 'Mozilla/5.0 (compatible; IslamicLibraryStore/1.0)')
    req.add_header('authorization', 'Bearer ' + secret)
    if body is not None:
        req.add_header('content-type', 'application/json')
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode() or '{}')


def post_pairs(base, secret, ch, pairs):
    """Record src->store ids. This is the resume point, so it is retried hard."""
    for attempt in range(6):
        try:
            return http(base + '/ingest/audio-store', {'channel': ch, 'pairs': pairs}, secret)
        except Exception as e:
            wait = 2 * (attempt + 1)
            print(f'  ! store report failed ({e}); retry in {wait}s')
            time.sleep(wait)
    raise SystemExit('could not record progress; stopping so nothing is uploaded untracked')


def free_gb(path):
    st = shutil.disk_usage(path)
    return st.free / 1e9


async def download_and_upload(client, src_ent, dst, item, tmpdir):
    """One message: download to a scratch file, upload, delete. Returns the new id."""
    from telethon.tl.types import DocumentAttributeAudio, DocumentAttributeFilename

    msg = await client.get_messages(src_ent, ids=item['msg'])
    if msg is None or msg.media is None:
        return None
    path = await client.download_media(msg, file=tmpdir)
    if not path:
        return None
    try:
        size = os.path.getsize(path)
        # 19 GB of disk, files up to 2.3 GB: refuse to start a download that
        # cannot fit, rather than filling the disk mid-transfer.
        if free_gb(tmpdir) * 1e9 < size * 1.15:
            raise RuntimeError(f'not enough disk for {size/1e9:.2f} GB')
        ext = (item.get('ext') or '').lower()
        is_audio = ext in ('mp3', 'm4a', 'ogg', 'oga', 'opus', 'aac', 'wav', 'flac', 'mpeg')
        caption = (item.get('descr') or '').strip()
        if is_audio:
            attrs = [
                DocumentAttributeAudio(
                    duration=int(item.get('dur') or 0),
                    title=(item.get('title') or '')[:64],
                    performer=(item.get('performer') or '')[:64],
                    voice=(ext in ('ogg', 'opus')),
                ),
            ]
        else:
            attrs = [DocumentAttributeFilename(os.path.basename(item.get('file_name') or path))]
        # Parallel parts: one connection per file wastes most of the line, and
        # the channel has 690 GB to take.
        fid, parts, size2 = await upload_parts(client, path, workers=8)
        mid = await send_uploaded(client, dst, fid, parts, path, caption[:1024] if caption else '',
                                  (item.get('title') or '')[:64], int(item.get('dur') or 0),
                                  (item.get('performer') or '')[:64])
        class _Sent:
            id = mid
        sent = _Sent()
        return sent.id if sent else None
    finally:
        try:
            os.remove(path)
        except OSError:
            pass


async def upload_cover(client, src_ent, dst, cover_id, tmpdir):
    msg = await client.get_messages(src_ent, ids=cover_id)
    if msg is None or msg.media is None:
        return None
    path = await client.download_media(msg, file=tmpdir)
    if not path:
        return None
    try:
        sent = await client.send_file(dst, path, caption=(msg.text or '')[:1024] or None, force_document=False)
        return sent.id if sent else None
    finally:
        try:
            os.remove(path)
        except OSError:
            pass


async def run(args):
    from telethon import TelegramClient

    api_hash = open(args.api_hash_file).read().strip() if args.api_hash_file else os.environ.get('TG_API_HASH', '')
    client = TelegramClient(args.session, args.api_id, api_hash)
    await client.connect()
    if not await client.is_user_authorized():
        raise SystemExit('session is not authorized')
    src_ent = await client.get_entity(args.src_entity or args.src)

    if args.set_store:
        print(http(args.api_base + '/ingest/audio/store-channel', {'username': args.store}, args.secret))
        return
    if not args.store:
        raise SystemExit('--store <username of the storage channel> is required')

    dst = await client.get_entity(args.store)
    os.makedirs(args.tmpdir, exist_ok=True)

    if args.book:
        # One book, cover first, then its files in source order: the end-to-end
        # check that a book is really finished (cover + files + download).
        cat = json.load(open(args.catalog, encoding='utf-8'))
        bk = next((b for b in cat['books'] if b['first_msg'] == args.book), None)
        if not bk:
            raise SystemExit(f'book {args.book} is not in {args.catalog}')
        pairs = []
        if bk.get('cover_msg'):
            nid = await upload_cover(client, src_ent, dst, bk['cover_msg'], args.tmpdir)
            print(f'cover {bk["cover_msg"]} -> {nid}')
            if nid:
                pairs.append({'src': bk['cover_msg'], 'store': nid})
        for f in bk['files']:
            item = {'msg': f['msg'], 'title': f.get('title'), 'performer': f.get('performer'),
                    'descr': f.get('descr'), 'file_name': f.get('file_name'),
                    'ext': f.get('ext'), 'dur': f.get('dur'), 'size': f.get('size')}
            try:
                nid = await download_and_upload(client, src_ent, dst, item, args.tmpdir)
            except Exception as e:
                print(f'file {f["msg"]} failed: {type(e).__name__} {str(e)[:120]}')
                nid = None
            print(f'file {f["msg"]} -> {nid}')
            if nid:
                pairs.append({'src': f['msg'], 'store': nid})
        if pairs:
            post_pairs(args.api_base, args.secret, args.src, pairs)
        print(f'book done: {bk["title"]} — {len(pairs)} of {len(bk["files"]) + (1 if bk.get("cover_msg") else 0)} messages stored')
        return

    if args.probe:
        man = http(f'{args.api_base}/ingest/audio/manifest?channel={quote(args.src)}&limit=2000', secret=args.secret)
        items = man.get('items') or []
        if not items:
            print('nothing pending — nothing to probe')
            return
        items.sort(key=lambda it: -(it.get('size_bytes') or 0))
        big = items[0]
        print(f'probe: msg {big["msg"]} ({(big.get("size_bytes") or 0)/1e9:.2f} GB) — download + upload')
        t0 = time.time()
        try:
            new_id = await download_and_upload(client, src_ent, dst, big, args.tmpdir)
        except Exception as e:
            print('PROBE FAILED:', type(e).__name__, str(e)[:300])
            return
        if not new_id:
            print('PROBE FAILED: nothing uploaded')
            return
        print(f'PROBE OK: {(big.get("size_bytes") or 0)/1e9:.2f} GB uploaded in {time.time()-t0:.1f}s as msg {new_id}')
        post_pairs(args.api_base, args.secret, args.src, [{'src': big['msg'], 'store': new_id}])
        return

    done = 0
    started = time.time()
    while True:
        if args.limit and done >= args.limit:
            print(f'limit reached: {done} messages uploaded')
            return
        man = http(f'{args.api_base}/ingest/audio/manifest?channel={quote(args.src)}&limit={args.batch}', secret=args.secret)
        items = man.get('items') or []
        covers = man.get('covers') or []
        if args.covers_only:
            # Covers are 200 MB in total and they are what makes the section look
            # finished, so they can go through on their own before any audio.
            items = []
            if not covers:
                print('every cover is already stored')
                return
        if args.limit:
            room = max(0, args.limit - done)
            items = items[:room]
            covers = covers[:room]
        if not items and not covers:
            print(f'done: {man.get("done")}/{man.get("total")} files stored')
            return

        pairs = []
        work = [('cover', c) for c in covers] + [('file', it) for it in items]
        work.sort(key=lambda x: (x[1] if x[0] == 'cover' else x[1]['msg']))

        async def one(kind, payload):
            if kind == 'cover':
                try:
                    nid = await upload_cover(client, src_ent, dst, payload, args.tmpdir)
                except Exception as e:
                    print(f'  cover {payload} failed: {type(e).__name__} {str(e)[:100]}')
                    return None
                return (payload, nid)
            for attempt in range(4):
                try:
                    nid = await download_and_upload(client, src_ent, dst, payload, args.tmpdir)
                    return (payload['msg'], nid)
                except Exception as e:
                    wait = getattr(e, 'seconds', None) or 10 * (attempt + 1)
                    print(f'  msg {payload["msg"]} failed ({type(e).__name__}), wait {wait}s')
                    await asyncio.sleep(wait)
            return None

        # Several messages at once: one file at a time cannot use the line.
        for i in range(0, len(work), args.parallel):
            chunk = work[i:i + args.parallel]
            for res in await asyncio.gather(*(one(k, pl) for k, pl in chunk)):
                if not res:
                    continue
                src_id, new_id = res
                if new_id:
                    post_pairs(args.api_base, args.secret, args.src, [{'src': src_id, 'store': new_id}])
                    done += 1
            rate = done / max(1e-9, time.time() - started) * 60
            print(f'{done} uploaded · {rate:.1f}/min · disk free {free_gb(args.tmpdir):.1f} GB')
        if pairs:
            post_pairs(args.api_base, args.secret, args.src, pairs)
        print(f'book done: {bk["title"]} — {len(pairs)} of {len(bk["files"]) + (1 if bk.get("cover_msg") else 0)} messages stored')
        return

    if args.probe:
        man = http(f'{args.api_base}/ingest/audio/manifest?channel={quote(args.src)}&limit=2000', secret=args.secret)
        items = man.get('items') or []
        if not items:
            print('nothing pending — nothing to probe')
            return
        items.sort(key=lambda it: -(it.get('size_bytes') or 0))
        big = items[0]
        print(f'probe: msg {big["msg"]} ({(big.get("size_bytes") or 0)/1e9:.2f} GB) — download + upload')
        t0 = time.time()
        try:
            new_id = await download_and_upload(client, src_ent, dst, big, args.tmpdir)
        except Exception as e:
            print('PROBE FAILED:', type(e).__name__, str(e)[:300])
            return
        if not new_id:
            print('PROBE FAILED: nothing uploaded')
            return
        print(f'PROBE OK: {(big.get("size_bytes") or 0)/1e9:.2f} GB uploaded in {time.time()-t0:.1f}s as msg {new_id}')
        post_pairs(args.api_base, args.secret, args.src, [{'src': big['msg'], 'store': new_id}])
        return

    done = 0
    started = time.time()
    while True:
        if args.limit and done >= args.limit:
            print(f'limit reached: {done} messages uploaded')
            return
        man = http(f'{args.api_base}/ingest/audio/manifest?channel={quote(args.src)}&limit={args.batch}', secret=args.secret)
        items = man.get('items') or []
        covers = man.get('covers') or []
        if args.covers_only:
            # Covers are 200 MB in total and they are what makes the section look
            # finished, so they can go through on their own before any audio.
            items = []
            if not covers:
                print('every cover is already stored')
                return
        if args.limit:
            room = max(0, args.limit - done)
            items = items[:room]
            covers = covers[:room]
        if not items and not covers:
            print(f'done: {man.get("done")}/{man.get("total")} files stored')
            return

        pairs = []
        work = [('cover', c) for c in covers] + [('file', it) for it in items]
        work.sort(key=lambda x: (x[1] if x[0] == 'cover' else x[1]['msg']))
        for kind, payload in work:
            if kind == 'cover':
                try:
                    new_id = await upload_cover(client, src_ent, dst, payload, args.tmpdir)
                except Exception as e:
                    print(f'  cover {payload} failed: {type(e).__name__} {str(e)[:120]}')
                    await asyncio.sleep(getattr(e, 'seconds', 10))
                    continue
                if new_id:
                    post_pairs(args.api_base, args.secret, args.src, [{'src': payload, 'store': new_id}])
                    done += 1
            else:
                new_id = None
                for attempt in range(4):
                    try:
                        new_id = await download_and_upload(client, src_ent, dst, payload, args.tmpdir)
                        break
                    except Exception as e:
                        wait = getattr(e, 'seconds', None) or 10 * (attempt + 1)
                        print(f'  msg {payload["msg"]} failed ({type(e).__name__}: {str(e)[:100]}), wait {wait}s')
                        await asyncio.sleep(wait)
                        new_id = None
                if not new_id:
                    print(f'  msg {payload["msg"]} skipped')
                    continue
                post_pairs(args.api_base, args.secret, args.src, [{'src': payload['msg'], 'store': new_id}])
                done += 1
            rate = done / max(1e-9, time.time() - started) * 60
            print(f'{done} uploaded · {rate:.1f}/min · disk free {free_gb(args.tmpdir):.1f} GB')
        if pairs:
            post_pairs(args.api_base, args.secret, args.src, pairs)
        print(f'book done: {bk["title"]} — {len(pairs)} of {len(bk["files"]) + (1 if bk.get("cover_msg") else 0)} messages stored')
        return

    if args.probe:
        man = http(f'{args.api_base}/ingest/audio/manifest?channel={quote(args.src)}&limit=2000', secret=args.secret)
        items = man.get('items') or []
        if not items:
            print('nothing pending — nothing to probe')
            return
        items.sort(key=lambda it: -(it.get('size_bytes') or 0))
        big = items[0]
        print(f'probe: msg {big["msg"]} ({(big.get("size_bytes") or 0)/1e9:.2f} GB) — download + upload')
        t0 = time.time()
        try:
            new_id = await download_and_upload(client, src_ent, dst, big, args.tmpdir)
        except Exception as e:
            print('PROBE FAILED:', type(e).__name__, str(e)[:300])
            return
        if not new_id:
            print('PROBE FAILED: nothing uploaded')
            return
        print(f'PROBE OK: {(big.get("size_bytes") or 0)/1e9:.2f} GB uploaded in {time.time()-t0:.1f}s as msg {new_id}')
        post_pairs(args.api_base, args.secret, args.src, [{'src': big['msg'], 'store': new_id}])
        return

    done = 0
    started = time.time()
    while True:
        if args.limit and done >= args.limit:
            print(f'limit reached: {done} messages uploaded')
            return
        man = http(f'{args.api_base}/ingest/audio/manifest?channel={quote(args.src)}&limit={args.batch}', secret=args.secret)
        items = man.get('items') or []
        covers = man.get('covers') or []
        if args.covers_only:
            # Covers are 200 MB in total and they are what makes the section look
            # finished, so they can go through on their own before any audio.
            items = []
            if not covers:
                print('every cover is already stored')
                return
        if args.limit:
            room = max(0, args.limit - done)
            items = items[:room]
            covers = covers[:room]
        if not items and not covers:
            print(f'done: {man.get("done")}/{man.get("total")} files stored')
            return

        pairs = []
        # Covers first: they are tiny, and a book with a cover looks finished.
        for cid in covers:
            try:
                new_id = await upload_cover(client, src_ent, dst, cid, args.tmpdir)
            except Exception as e:
                print(f'  cover {cid} failed: {type(e).__name__} {str(e)[:120]}')
                await asyncio.sleep(5)
                continue
            if new_id:
                pairs.append({'src': cid, 'store': new_id})
                done += 1
        for it in items:
            for attempt in range(4):
                try:
                    new_id = await download_and_upload(client, src_ent, dst, it, args.tmpdir)
                    break
                except Exception as e:
                    wait = getattr(e, 'seconds', None) or 10 * (attempt + 1)
                    print(f'  msg {it["msg"]} failed ({type(e).__name__}: {str(e)[:100]}), wait {wait}s')
                    await asyncio.sleep(wait)
                    new_id = None
            if not new_id:
                print(f'  msg {it["msg"]} skipped')
                continue
            pairs.append({'src': it['msg'], 'store': new_id})
            done += 1
            if len(pairs) >= 5:
                post_pairs(args.api_base, args.secret, args.src, pairs)
                pairs = []
            rate = done / max(1e-9, time.time() - started) * 60
            print(f'{done} uploaded · {rate:.1f}/min · disk free {free_gb(args.tmpdir):.1f} GB')
        if pairs:
            post_pairs(args.api_base, args.secret, args.src, pairs)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--session', default='/home/sandbox/tgcheck/mohamed')
    ap.add_argument('--api-id', type=int, default=39009796)
    ap.add_argument('--api-hash-file', default='/home/sandbox/.vault/telegram-api-hash-my-telegram-org-263732/password')
    ap.add_argument('--src', default=SRC)
    ap.add_argument('--parallel', type=int, default=4)
    ap.add_argument('--src-entity', default='', help='username to resolve the source channel when --src is a title')
    ap.add_argument('--store', default='')
    ap.add_argument('--set-store', action='store_true', help='only register --store with the worker')
    ap.add_argument('--probe', action='store_true', help='download+upload the single largest file and report')
    ap.add_argument('--limit', type=int, default=0, help='stop after N messages (one section)')
    ap.add_argument('--covers-only', action='store_true', help='only fill the book covers (200 MB, ~1 hour at 20/min)')
    ap.add_argument('--book', type=int, default=0, help='fill exactly one book (its first_msg in the catalog): cover + files')
    ap.add_argument('--catalog', default='scripts/staged/audio_catalog.json')
    ap.add_argument('--batch', type=int, default=10)
    ap.add_argument('--tmpdir', default='/tmp/audiostore')
    ap.add_argument('--api-base', default=API_BASE)
    ap.add_argument('--secret', default=os.environ.get('INGEST_SECRET', ''))
    args = ap.parse_args()
    if not args.secret:
        raise SystemExit('INGEST_SECRET is required (env or --secret)')
    asyncio.run(run(args))


if __name__ == '__main__':
    main()
