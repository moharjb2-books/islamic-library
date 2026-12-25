#!/usr/bin/env python3
"""Build the audiobooks catalog for the mini app + bot from a Telegram Desktop
export (result.json) of a public channel.

Input : the channel's export (result.json). The export has no media bytes, only
        message ids, captions, audio metadata (title/performer), file names,
        sizes and durations.
Output: scripts/staged/audio_catalog.json — books in source order, each with its
        cover message id and its files in source order, every description kept
        verbatim from the source.

Grouping rule (the channel's own layout):
  * a non-audio message with real text  -> opens a new book (its title)
  * a photo message without text        -> opens a new book (cover only)
  * stickers / service rows / arrows or emoji-only text -> ignored
  * an audio run with no new header and a previous book -> continues that book
So one book = one header post + the audio messages posted under it.

Usage: python3 scripts/audio_catalog.py /path/result.json [-o out.json]
"""
import json, re, sys, datetime

ARABIC = re.compile(r'[\u0621-\u064A]')


def text_of(m):
    t = m.get('text')
    if isinstance(t, list):
        return ''.join(x if isinstance(x, str) else x.get('text', '') for x in t)
    return t or ''


def meaningful(t):
    """A header line carries a real title, not just arrows/emoji/hashtags."""
    s = (t or '').strip()
    if len(s) < 3:
        return False
    stripped = re.sub(r'#[\w\u0621-\u064A_]+', ' ', s)
    stripped = re.sub(r'[\U0001F000-\U0001FAFF\u2190-\u21FF\u2600-\u27BF\uFE0F\u200d]', ' ', stripped)
    stripped = stripped.strip(' :،.-_\n\t')
    return len(ARABIC.findall(stripped)) >= 2


def fix_enc(s):
    """Some of the export's audio metadata was written in Windows-1256 bytes
    that the exporter read as Latin-1 ("ÃÏÇÁ ÇáÞÇÑìÁ"). Repair it so the
    narrator names are readable."""
    s = s or ''
    if not s or not re.search(r'[\u00C0-\u00FF]', s):
        return s
    try:
        fixed = s.encode('latin-1').decode('cp1256')
    except Exception:
        return s
    return fixed if len(ARABIC.findall(fixed)) >= len(ARABIC.findall(s)) else s


def one_line(t, limit=110):
    t = re.sub(r'\s+', ' ', (t or '').replace('\u200f', ' ')).strip(' :،.-')
    return t[:limit].strip()


def clean_name(name):
    n = re.sub(r'\.(mp3|m4a|ogg|opus|aac|wav|mp4|m4b|flac)$', '', name or '', flags=re.I)
    return re.sub(r'[_\s]+', ' ', n).strip()


def is_audio(m):
    return m.get('media_type') in ('audio_file', 'voice_message')


def main():
    src = sys.argv[1]
    out = sys.argv[2] if len(sys.argv) > 2 else 'scripts/staged/audio_catalog.json'
    d = json.load(open(src, encoding='utf-8'))
    msgs = sorted([m for m in d.get('messages', []) if m.get('type') == 'message'],
                  key=lambda m: m['id'])

    books = []
    pend_title, pend_cover, pend_cover_date = '', 0, None
    cur = None          # book being filled
    skipped = 0

    def new_book():
        b = {'first_msg': 0, 'cover_msg': 0, 'title': '', 'author': '',
             'date': '', 'files': []}
        books.append(b)
        return b

    def close():
        nonlocal cur
        cur = None

    for m in msgs:
        if is_audio(m):
            if cur is None:
                if pend_title or pend_cover:
                    cur = new_book()
                    cur['title'] = pend_title
                    cur['cover_msg'] = pend_cover
                    cur['date'] = pend_cover_date or m.get('date', '')
                elif books:
                    cur = books[-1]          # continuation of the previous book
                else:
                    cur = new_book()
                    cur['date'] = m.get('date', '')
            if not cur['first_msg']:
                cur['first_msg'] = m['id']
            cur['files'].append({
                'msg': m['id'],
                'title': fix_enc((m.get('title') or '').strip()),
                'performer': fix_enc((m.get('performer') or '').strip()),
                'descr': fix_enc(text_of(m).strip()),  # caption, verbatim
                'file_name': fix_enc(m.get('file_name') or ''),
                'ext': (m.get('mime_type') or '').split('/')[-1].lower() or 'mp3',
                'size': int(m.get('file_size') or 0),
                'dur': int(m.get('duration_seconds') or 0),
                'date': m.get('date', ''),
            })
            pend_title, pend_cover, pend_cover_date = '', 0, None
            continue

        # ---- non-audio row ----
        t = fix_enc(text_of(m))
        if m.get('photo'):
            close()
            pend_title = t.strip() if meaningful(t) else ''
            pend_cover = m['id']
            pend_cover_date = m.get('date', '')
        elif meaningful(t):
            close()
            pend_title = t.strip()
            pend_cover = 0
            pend_cover_date = m.get('date', '')
        # everything else (stickers, service rows, arrows/emoji) keeps the run open

    # ---- finalize ----
    out_books = []
    for b in books:
        if not b['files']:
            skipped += 1
            continue
        files = b['files']
        header = b['title']
        title = header
        if not title:
            title = files[0]['title'] or clean_name(files[0]['file_name'])
        title = one_line(title)
        # Author/narrator: the performer most of the run agrees on.
        perf = {}
        for f in files:
            if f['performer'] and f['performer'] not in ('<unknown>', 'unknown'):
                perf[f['performer']] = perf.get(f['performer'], 0) + 1
        author = max(perf.items(), key=lambda kv: kv[1])[0] if perf else ''
        if not author and ' - ' in title:
            author = title.split(' - ')[-1].strip()
        out_books.append({
            'first_msg': b['first_msg'],
            'cover_msg': b['cover_msg'],
            'title': title,
            'header': header,      # the channel's own header text, verbatim
            'author': author,
            'date': b['date'],
            'files': files,
        })

    out_books.sort(key=lambda b: b['first_msg'])
    for i, b in enumerate(out_books):
        b['ord'] = i
        for j, f in enumerate(b['files']):
            f['ord'] = j

    doc = {
        'channel': d.get('name') or '',
        'channel_id': d.get('id'),
        'generated_at': datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds'),
        'books_count': len(out_books),
        'files_count': sum(len(b['files']) for b in out_books),
        'books': out_books,
    }
    with open(out, 'w', encoding='utf-8') as fh:
        json.dump(doc, fh, ensure_ascii=False)
    print('books', doc['books_count'], 'files', doc['files_count'], 'empty-headers-skipped', skipped)
    print('books without cover', sum(1 for b in out_books if not b['cover_msg']))
    print('books without author', sum(1 for b in out_books if not b['author']))


if __name__ == '__main__':
    main()
