"""Daily cover audit — keeps single-page PDFs (book covers) out of the catalog.

Any PDF added in the last 36h that is small enough to be a cover is downloaded
from its source channel and its page count checked. A PDF with one page is not a
book: it is recorded in review_hold (channel + message id + reason) and removed
from files, with files_count kept in step. Nothing else is ever deleted.

Usage: python3 audit_covers.py [--dry] [--max N]
"""
import asyncio, json, os, re, subprocess, sys, time, urllib.request
from telethon import TelegramClient

API_ID=39009796
API_HASH=open('/home/sandbox/.vault/telegram-api-hash-my-telegram-org-263732/password').read().strip()
SEC=dict(l.split('=',1) for l in open('/home/sandbox/islamic-library/deploy-secrets.env').read().splitlines() if '=' in l)
D1TOK=SEC['CF_D1_TOKEN'].strip()
D1URL="https://api.cloudflare.com/client/v4/accounts/edd657e56467c71d390fc92d27bad9c6/d1/database/6fe9db87-a8c7-4a20-9a42-70e3f59a0457/query"
DRY='--dry' in sys.argv
MAXN=int(sys.argv[sys.argv.index('--max')+1]) if '--max' in sys.argv else 40
MAXSIZE=2*1024*1024          # only files this small can be a cover
WINDOW_H=36
CHECK='/tmp/auditchk'

def d1(sql):
    req=urllib.request.Request(D1URL,data=json.dumps({"sql":sql}).encode(),
        headers={"Authorization":"Bearer "+D1TOK,"Content-Type":"application/json"})
    return json.load(urllib.request.urlopen(req,timeout=30))
def q(v):
    return "'"+str(v).replace("'","''")[:400]+"'"
def pdf_pages(path):
    try:
        out=subprocess.run(['pdfinfo',path],capture_output=True,timeout=30).stdout.decode('utf-8','ignore')
    except Exception:
        return None
    m=re.search(r'^Pages:\s+(\d+)',out,re.M)
    return int(m.group(1)) if m else None

async def main():
    since=int(time.time())-WINDOW_H*3600
    d1("CREATE TABLE IF NOT EXISTS audit_skip (file_id INTEGER PRIMARY KEY, reason TEXT, created_at INTEGER)")
    r=d1("SELECT id,channel,message_id,title,size_bytes,file_name,link FROM files WHERE created_at >= %d AND ext='pdf' AND size_bytes <= %d AND id NOT IN (SELECT file_id FROM audit_skip) ORDER BY size_bytes LIMIT %d" % (since, MAXSIZE, MAXN))
    rows=r['result'][0]['results']
    print('candidates', len(rows), flush=True)
    if not rows:
        print('AUDIT_HELD 0'); return
    os.makedirs(CHECK, exist_ok=True)
    c=TelegramClient('/home/sandbox/tgcheck/mohamed', API_ID, API_HASH, connection_retries=8); await c.connect()
    held=[]; checked=0
    for row in rows:
        ch=str(row['channel'] or '').strip(); mid=int(row['message_id'])
        if not ch:
            mm=re.search(r't\.me/([A-Za-z0-9_]+)/', str(row.get('link') or ''))
            if mm: ch=mm.group(1)
        if not ch:
            print('NOTE nochannel id=%s mid=%s (no channel or link recorded)' % (row['id'], mid), flush=True)
            if not DRY:
                d1("INSERT OR REPLACE INTO audit_skip (file_id,reason,created_at) VALUES (%d,'no_channel_recorded',unixepoch())" % int(row['id']))
            continue
        try:
            ent=await c.get_entity(int(ch) if ch.isdigit() else ch)
            m=await c.get_message(ent, ids=mid) if hasattr(c,'get_message') else await c.get_messages(ent, ids=mid)
        except Exception as e:
            print('NOTE fetch %s %s %s: %s' % (ch, mid, type(e).__name__, str(e)[:160]), flush=True); continue
        if m is None or not getattr(m,'document',None):
            print('NOTE missing %s %s' % (ch, mid), flush=True); continue
        path=os.path.join(CHECK, '%s_%d.pdf' % (ch, mid))
        try:
            await c.download_media(m, file=path)
        except Exception as e:
            print('NOTE download %s %s %s: %s' % (ch, mid, type(e).__name__, str(e)[:160]), flush=True); continue
        pages=pdf_pages(path); checked+=1
        try: os.remove(path)
        except Exception: pass
        if pages is not None and pages <= 1:
            held.append(row)
            print('COVER %s %s %s pages=%s size=%s' % (row['id'], ch, mid, pages, row['size_bytes']), flush=True)
        else:
            print('OK %s %s %s pages=%s' % (row['id'], ch, mid, pages), flush=True)
    await c.disconnect()
    if held and not DRY:
        d1("CREATE TABLE IF NOT EXISTS review_hold (id INTEGER PRIMARY KEY, channel TEXT, message_id INTEGER, title TEXT, size_bytes INTEGER, reason TEXT, created_at INTEGER, UNIQUE(channel,message_id))")
        for row in held:
            d1("INSERT OR REPLACE INTO review_hold (channel,message_id,title,size_bytes,reason,created_at) VALUES (%s,%d,%s,%d,'pdf_one_page',unixepoch())" % (
                q(row['channel']), int(row['message_id']), q(row['file_name'] or row['title']), int(row['size_bytes'])))
            d1("DELETE FROM files WHERE id=%d" % int(row['id']))
        # Never COUNT(*) the files table (D1 read budget): each held row is one row
        # removed, so decrement the cached counter by that many instead.
        d1("UPDATE settings SET value=CAST(CAST(value AS INTEGER) - %d AS TEXT) WHERE key='files_count'" % len(held))
    print('AUDIT_CHECKED', checked)
    print('AUDIT_HELD', len(held))
    print('REVIEW_PENDING', d1("SELECT COUNT(*) c FROM review_hold")['result'][0]['results'][0]['c'] if not DRY else 'dry')

asyncio.run(main())
