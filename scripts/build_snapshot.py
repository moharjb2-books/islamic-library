#!/usr/bin/env python3
"""Build a static search snapshot from a D1 dump: inverted index + row chunks.

Output under ~/islamic-library/snapshot/:
  meta.json            {v, generated_at, files, channels, chunks, idx_shards}
  latest.json          {items: [row, ...]}  newest 100 rows
  rows/cNNN.json       [[row], ...] 500 per chunk, ordered by id ASC
  idx/<2chars>.json    {token: [gidx, ...]}  inverted index, sharded by token[:2]
  byid/bN.json         [[id, gidx], ...] sorted by id; N = id % 64

Row layout: [id, title, file_name, author, ext, size_bytes, channel,
             message_id, link, file_id, delivery, created_at]
Only public file metadata is exported (no users/searches tables).
"""
import json, re, sqlite3, sys, time, unicodedata, os

DB = '/tmp/d1.db'
OUT = os.path.expanduser('~/islamic-library/snapshot')
CHUNK = 500

def norm(s):
    s = (s or '')
    s = re.sub('[ً-ْٰـ]', '', s)
    s = re.sub('[أإآٱ]', 'ا', s)
    s = s.replace('ة', 'ه').replace('ى', 'ي')
    s = re.sub('[ؤئ]', 'ء', s)
    s = s.lower()
    s = re.sub(r'[_.\-–—,،;:!?؟()\[\]{}«»"\'/\\|~*+=]+', ' ', s)
    s = re.sub(r'\s+', ' ', s).strip()
    return s


# User-facing lists show real books only: archives and scraped code names stay
# in the row data (delivery by id still works) but are never indexed or listed.
BOOK_EXTS = {'pdf','epub','doc','docx','txt','rtf','mobi','azw3','azw','djvu','chm','ppt','pptx','xls','xlsx'}
AUDIO_EXTS = {'mp3','m4a','ogg','oga','opus','wav','aac','flac','weba','audio'}
# Channels whose whole library is posted as zip/rar archives of books: their
# archives are the books, so they are listed and indexed.
ARCHIVE_BOOK_CHANNELS = set()
def visible_row2(ext, title, fname, ch):
    if (ext or '').lower() in ('zip', 'rar') and ch in ARCHIVE_BOOK_CHANNELS:
        return not junk_title(fname and re.sub(r'\.[A-Za-z0-9]{1,5}$', '', fname) if False else (title or fname))
    return visible_row(ext, title, fname)
def junk_title(t):
    s = (t or '').strip()
    if not s:
        return True
    if not re.search('[\u0621-\u064A]', s):
        if re.search(r'\d', s) or '_' in s or len(s) < 4:
            return True
        return False
    return len([c for c in s if c.isalpha()]) < 3
def visible_row(ext, title, fname):
    e = (ext or '').lower()
    if e not in BOOK_EXTS and e not in AUDIO_EXTS:
        return False
    return not junk_title(fname or title)

db = sqlite3.connect(DB)
rows = db.execute(
    'SELECT id, title, file_name, author, ext, size_bytes, channel, message_id, link, file_id, delivery, created_at FROM files ORDER BY id ASC'
).fetchall()
channels = db.execute('SELECT COUNT(*) FROM channels WHERE active = 1').fetchone()[0]

# Optional: merge a staged channel export straight into the snapshot,
# bypassing D1 entirely (search serves these rows immediately; D1 ingest
# can proceed later at its own pace for admin/consistency).
import os as _os
STAGED = _os.environ.get('STAGED_ITEMS', '')
import glob as _glob
# Persistent owner exports: every scripts/staged/*.f.json is merged on every
# rebuild unless its channel already has rows (so D1 ingest later is not doubled
# and a rebuild from D1 never drops them).
_staged_files = [s for s in STAGED.split(',') if s and _os.path.exists(s)] + sorted(_glob.glob(_os.path.join(_os.path.dirname(_os.path.abspath(__file__)), 'staged', '*.f.json')))
import collections as _co
_have_n = _co.Counter(r[6] for r in rows)
_have_ch = set()
for STAGED_ONE in _staged_files:
    st = json.load(open(STAGED_ONE))
    ch = st['channel']
    if any((it.get('ext') or '').lower() in ('zip', 'rar') for it in st['items'][:50]) and sum(1 for it in st['items'] if (it.get('ext') or '').lower() in ('zip', 'rar')) > 0.8 * len(st['items']):
        ARCHIVE_BOOK_CHANNELS.add(ch)  # zip libraries: searchable, never on the latest shelf
    if ch in _os.environ.get('FORCE_RESTAGE', '').split(','):
        rows = [r for r in rows if r[6] != ch]
        _have_n[ch] = 0
    if _have_n.get(ch, 0) >= len(st['items']):
        _aa = int(st.get('added_at') or _os.path.getmtime(STAGED_ONE))
        rows = [(r[:11] + (_aa,)) if (r[6] == ch and not r[11]) else r for r in rows]
        print('staged skipped (channel already complete):', ch)
        continue
    if _have_n.get(ch, 0):
        # partial D1 copy: drop it, the staged export is the complete source
        rows = [r for r in rows if r[6] != ch]
    bot_member = st.get('bot_member')
    added_at = int(st.get('added_at') or _os.path.getmtime(STAGED_ONE))
    next_id = max(r[0] for r in rows) + 1
    for it in st['items']:
        mid = it['message_id']
        rows.append((next_id, it['title'], (it['title'] + '.' + (it.get('ext') or '')) if ch in ARCHIVE_BOOK_CHANNELS else (it.get('file_name') or it['title']), it.get('author') or '',
                     (it.get('ext') or '').lower(), it.get('size_bytes') or 0, ch, mid,
                     f'https://t.me/{ch}/{mid}', '', 'copy' if bot_member else 'link', added_at))
        next_id += 1
    print('staged merged:', len(st['items']), 'from', ch)

os.makedirs(OUT + '/rows', exist_ok=True)
import shutil as _sh
_sh.rmtree(OUT + '/idx', ignore_errors=True)  # drop stale shards (keys change when the sharding rule changes)
os.makedirs(OUT + '/idx', exist_ok=True)
def shard_key(t):
    # 'ال' starts a huge share of all tokens: shard those by 4 chars so no shard is MBs of JSON
    return t[:4] if (t.startswith('\u0627\u0644') and len(t) >= 4) else t[:2]
os.makedirs(OUT + '/byid', exist_ok=True)

# row chunks + byid + index
idx = {}
byid = {}
compact = []
_CODE_RE = re.compile(r'^\s*(?:\d+[_ ])*[A-Za-z]{2,}\s?\d{3,}[\s_]+(?=.*[\u0621-\u064A])')
def clean_code(t):
    t = t or ''
    n = _CODE_RE.sub('', t)
    return n.replace('_', ' ').strip() if n != t else t

# تنضيف العنوان وقت البناء: نفس قواعد cleanDisplayTitle في الوركر. الكتالوج في
# D1 لسه فيه عناوين خام (بادئات مصدر، شرطات سفلية، نجوم، امتدادات)، وتنضيفها
# وقت البناء مجاني — مفيش كتابة في D1. التنضيف الفعلي في القاعدة مؤجل لبكرة.
_SRC_PREFIX_RE = re.compile(r'^\s*(?:olmaa\d+|quraan\d+[_-]?|aqidah\d+[_-]?|book\d+[_-]?|kitab\d+[_-]?)\s*', re.I)
_HEX_RE = re.compile(r'\b[0-9a-f]{10,}\b', re.I)
def clean_display_title(t):
    s = str(t or '')
    if not s:
        return ''
    s = re.sub(r'\.[A-Za-z0-9]{1,5}\s*$', ' ', s)
    s = re.sub(r'[\r\n\t]+', ' ', s)
    s = re.sub(r'[*_]+', ' ', s)
    s = _SRC_PREFIX_RE.sub(' ', s)
    s = _HEX_RE.sub(' ', s)
    s = s.replace('«', ' ').replace('»', ' ')
    s = re.sub(r'\s+', ' ', s).strip()
    return s or re.sub(r'\s+', ' ', str(t)).strip()

for g, r in enumerate(rows):
    r = (r[0], clean_display_title(clean_code(r[1])), clean_display_title(clean_code(r[2]))) + tuple(r[3:])
    rid, title, fname, author, ext, size, ch, mid, link, fid, delivery, created = r
    compact.append([rid, title, fname or '', author or '', (ext or '').lower(), size or 0,
                    ch, mid or 0, link or '', fid or '', delivery or 'link', created or 0])
    byid.setdefault(rid % 64, []).append([rid, g])
    if not visible_row2(ext, title, fname, ch):
        continue  # junk row: keep for delivery, never index it
    toks = set((norm(title) + ' ' + norm(author)).split())
    for t in toks:
        if not t: continue
        idx.setdefault(shard_key(t), {}).setdefault(t, []).append(g)

nchunks = 0
# Shrink guard: a rebuild smaller than the published snapshot (e.g. from a
# partial or failed D1 read) must never replace it. Intentional removals set
# ALLOW_SHRINK=1.
try:
    _cur = json.load(open(OUT + '/meta.json')).get('files', 0)
except Exception:
    _cur = 0
if len(compact) < _cur and os.environ.get('ALLOW_SHRINK') != '1':
    sys.exit(f'REFUSING to publish: rebuild has {len(compact)} rows < current snapshot {_cur}. Set ALLOW_SHRINK=1 only for an intentional removal.')

for i in range(0, len(compact), CHUNK):
    with open(f'{OUT}/rows/c{i//CHUNK:03d}.json', 'w') as f:
        json.dump(compact[i:i+CHUNK], f, ensure_ascii=False, separators=(',', ':'))
    nchunks += 1
    os.makedirs(f'{OUT}/t', exist_ok=True)
    def _lite(x):
        fn = x[2]
        return [x[0], x[1], x[3], x[4], x[6], x[5], x[7], 0 if (fn == x[1] or fn == x[1] + '.' + x[4]) else fn]
    with open(f'{OUT}/t/c{i//CHUNK:03d}.json', 'w') as f:
        json.dump([_lite(x) for x in compact[i:i+CHUNK]], f, ensure_ascii=False, separators=(',', ':'))
    def _c(v): return str(v).replace('\t', ' ').replace('\n', ' ').replace('\r', ' ')
    with open(f'{OUT}/t/c{i//CHUNK:03d}.txt', 'w') as f:
        f.write('\n'.join('\t'.join(_c(v) if v else '' if v == 0 and k == 7 else _c(v) for k, v in enumerate(_lite(x))) for x in compact[i:i+CHUNK]))

SPLIT = set()
KIDS = {}
def write_shard(k, shard):
    s = json.dumps(shard, ensure_ascii=False, separators=(',', ':'))
    if len(s) > 120000 and len(k) < 7:
        # too big to parse cheaply in a Worker (free tier CPU is tiny): split by one more char.
        # Tokens that end exactly at this prefix stay in the base shard.
        SPLIT.add(k)
        sub = {}
        base = {}
        for t, v in shard.items():
            if len(t) > len(k): sub.setdefault(t[:len(k)+1], {})[t] = v
            else: base[t] = v
        write_shard(k, base) if False else open(f'{OUT}/idx/{k}.json', 'w').write(json.dumps(base, ensure_ascii=False, separators=(',', ':')))
        KIDS[k] = list(sub.keys())
        for kk, sh in sub.items(): write_shard(kk, sh)
        return
    with open(f'{OUT}/idx/{k}.json', 'w') as f:
        f.write(s)

# start from 2-char shards (re-merge the 4-char 'ال' shards back)
_base = {}
for k, shard in idx.items():
    _base.setdefault(k[:2], {}).update(shard)
idx = _base
for k, shard in idx.items():
    write_shard(k, shard)

# Skeleton index: vowel-letter typos in the MIDDLE of a word ("اليوقوت" for "الياقوت") land in a
# different prefix shard, so map each token's consonant skeleton to its tokens (with counts).
_sh.rmtree(OUT + '/skel', ignore_errors=True)
os.makedirs(OUT + '/skel', exist_ok=True)
def skel2(w):
    if w.startswith('\u0627\u0644') and len(w) >= 5: w = w[2:]
    return w if len(w) < 4 else w[0] + re.sub('[\u0627\u0648\u064a\u0647\u0649\u0621]', '', w[1:])
_sk = {}
for _k, _shard in idx.items():
    for _t, _l in _shard.items():
        if len(_t) < 4: continue
        _s = skel2(_t)
        if len(_s) < 3: continue
        _sk.setdefault(_s[:3], {}).setdefault(_s, []).append([_t, len(_l)])
for _k, _m in _sk.items():
    for _s in _m: _m[_s] = sorted(_m[_s], key=lambda x: -x[1])[:10]
    json.dump(_m, open(f'{OUT}/skel/{_k}.json', 'w'), ensure_ascii=False, separators=(',', ':'))

for k, lst in byid.items():
    lst.sort()
    with open(f'{OUT}/byid/b{k}.json', 'w') as f:
        json.dump(lst, f, separators=(',', ':'))

latest = sorted([r for r in compact if (r[4] or '').lower() in BOOK_EXTS and visible_row2(r[4], r[1], r[2], r[6]) and not re.match(r'\s*رابط', r[1] or '')],
                key=lambda r: (r[11], r[0]), reverse=True)[:300]
with open(f'{OUT}/latest.json', 'w') as f:
    json.dump({'items': latest}, f, ensure_ascii=False, separators=(',', ':'))

forced = set(r[0] for r in db.execute('SELECT username FROM forced_channels WHERE active = 1'))
fg = [g for g, r in enumerate(rows) if (r[6] or '') in forced]
meta = {'v': 1, 'generated_at': int(time.time()), 'files': len(compact),
        'channels': channels, 'chunks': nchunks, 'idx_shards': len(os.listdir(OUT + '/idx')), 'split': sorted(SPLIT), 'kids': {p: sorted(c) for p, c in KIDS.items()},
        'forced_channels': sorted(forced),
        'forced_lo': min(fg) if fg else None, 'forced_hi': max(fg) if fg else None}
with open(f'{OUT}/meta.json', 'w') as f:
    json.dump(meta, f, separators=(',', ':'))

print('rows:', len(compact), 'chunks:', nchunks, 'idx shards:', len(idx),
      'tokens:', sum(len(s) for s in idx.values()))

# typo-correction table (alt/) is derived from the fresh index
import subprocess, sys
subprocess.run([sys.executable, "scripts/build_alts.py"], check=False)

