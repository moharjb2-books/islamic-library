#!/usr/bin/env python3
"""Push the audiobook catalog (scripts/audio_catalog.py output) into the worker.

Chunked on purpose: a few dozen books per request keeps every call short, and a
re-run is nearly free because the worker skips a book whose file count and total
size already match what it has.

Usage:
  INGEST_SECRET=... python3 scripts/audio_ingest.py scripts/staged/audio_catalog.json
"""
import json, os, sys, time, urllib.request

API_BASE = 'https://islamic-library-bot.moharjb2.workers.dev'


def post(url, payload, secret):
    req = urllib.request.Request(url, data=json.dumps(payload).encode(), method='POST')
    # Cloudflare's bot protection rejects python-urllib's default agent (1010),
    # so present a plain browser agent.
    req.add_header('user-agent', 'Mozilla/5.0 (compatible; IslamicLibraryIngest/1.0)')
    req.add_header('authorization', 'Bearer ' + secret)
    req.add_header('content-type', 'application/json')
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.loads(r.read().decode() or '{}')


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else 'scripts/staged/audio_catalog.json'
    base = os.environ.get('API_BASE', API_BASE)
    secret = os.environ.get('INGEST_SECRET', '')
    if not secret:
        raise SystemExit('INGEST_SECRET is required')
    doc = json.load(open(path, encoding='utf-8'))
    ch = doc.get('channel') or 'SoundBooks1'
    books = doc['books']
    step = int(os.environ.get('CHUNK', '25'))
    tot_b = tot_f = tot_s = 0
    for i in range(0, len(books), step):
        chunk = books[i:i + step]
        payload = {'channel': ch, 'books': [
            {
                'first_msg': b['first_msg'], 'cover_msg': b.get('cover_msg', 0),
                'title': b['title'], 'header': b.get('header', ''), 'author': b.get('author', ''),
                'date': b.get('date', ''),
                'files': [
                    {'msg': f['msg'], 'title': f.get('title', ''), 'performer': f.get('performer', ''),
                     'descr': f.get('descr', ''), 'file_name': f.get('file_name', ''),
                     'ext': f.get('ext', ''), 'size': f.get('size', 0), 'dur': f.get('dur', 0)}
                    for f in b['files']
                ],
            } for b in chunk
        ]}
        for attempt in range(4):
            try:
                r = post(base + '/ingest/audio', payload, secret)
                break
            except Exception as e:
                print(f'  chunk {i} failed ({e}); retry')
                time.sleep(3 * (attempt + 1))
        else:
            raise SystemExit(f'chunk {i} kept failing')
        tot_b += r.get('books', 0); tot_f += r.get('files', 0); tot_s += r.get('skipped', 0)
        print(f'books {min(i + step, len(books))}/{len(books)} · inserted {tot_b} books, {tot_f} files, skipped {tot_s}')
    print('done', tot_b, 'books', tot_f, 'files', tot_s, 'skipped')


if __name__ == '__main__':
    main()
