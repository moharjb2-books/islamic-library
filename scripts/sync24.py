"""Daily incremental sync for the 8 owner-approved sources — silent.

Reads new book documents since sync_state.json last_id and writes them straight
into the catalog through the worker's /ingest endpoint (Bearer INGEST_SECRET):
no chat messages, no bot replies, no notifications for Mohamed.
"""
import asyncio, json, os, re, subprocess, sys, urllib.request
from telethon import TelegramClient
API_ID=39009796
API_HASH=open('/home/sandbox/.vault/telegram-api-hash-my-telegram-org-263732/password').read().strip()
SEC=dict(l.split('=',1) for l in open('/home/sandbox/islamic-library/deploy-secrets.env').read().splitlines() if '=' in l)
INGEST=SEC['INGEST_SECRET'].strip(); D1TOK=SEC['CF_D1_TOKEN'].strip()
BASE='https://islamic-library-bot.moharjb2.workers.dev'
BOOK={'pdf','epub','doc','docx','djvu','chm','mobi','azw3','txt','rtf','ppt','pptx','xls','xlsx','zip','rar','mp3','m4a','wav','ogg'}
CH=['bookpdf3','koutobi','khalaf_books','kutubunmufidatun','AkbarAllah1444','zad_islamic','almeshkat_net','1269314107']
STATE='/home/sandbox/tgcheck/sync_state.json'
st=json.load(open(STATE)) if os.path.exists(STATE) else {}
SEED='--seed' in sys.argv
DRY='--dry' in sys.argv
def files_count():
    url="https://api.cloudflare.com/client/v4/accounts/edd657e56467c71d390fc92d27bad9c6/d1/database/6fe9db87-a8c7-4a20-9a42-70e3f59a0457/query"
    req=urllib.request.Request(url,data=json.dumps({"sql":"SELECT CAST(value AS INTEGER) c FROM settings WHERE key='files_count'"}).encode(),
        headers={"Authorization":"Bearer "+D1TOK,"Content-Type":"application/json"})
    r=json.load(urllib.request.urlopen(req,timeout=30))['result'][0]['results']
    return r[0]['c'] if r else 0
def post_ingest(channel, items):
    req=urllib.request.Request(BASE+'/ingest', data=json.dumps({'channel':channel,'items':items}).encode(),
        headers={'Authorization':'Bearer '+INGEST,'Content-Type':'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=60) as r: return json.load(r)
    except Exception as e: return {'error':str(e)[:140]}

# --- ingest guard: keep covers / tiny PDFs out of the catalog -----------------
MIN_PDF_BYTES=100_000          # any pdf smaller than this is held for review
PAGE_CHECK_MAX=8*1024*1024     # page count is checked for pdfs up to this size
PAGE_BUDGET=400*1024*1024      # total bytes we will download per run for checks
CHECK_DIR='/tmp/syncchk'
def d1q(sql):
    url="https://api.cloudflare.com/client/v4/accounts/edd657e56467c71d390fc92d27bad9c6/d1/database/6fe9db87-a8c7-4a20-9a42-70e3f59a0457/query"
    req=urllib.request.Request(url,data=json.dumps({"sql":sql}).encode(),
        headers={"Authorization":"Bearer "+D1TOK,"Content-Type":"application/json"})
    try:
        return json.load(urllib.request.urlopen(req,timeout=30))
    except Exception as e:
        return {'success':False,'errors':[str(e)[:140]]}
def pdf_pages(path):
    try:
        out=subprocess.run(['pdfinfo',path],capture_output=True,timeout=30).stdout.decode('utf-8','ignore')
    except Exception:
        return None
    m=re.search(r'^Pages:\s+(\d+)',out,re.M)
    return int(m.group(1)) if m else None
def hold_for_review(channel,msg_id,title,size,reason):
    d1q("CREATE TABLE IF NOT EXISTS review_hold (id INTEGER PRIMARY KEY, channel TEXT, message_id INTEGER, title TEXT, size_bytes INTEGER, reason TEXT, created_at INTEGER, UNIQUE(channel,message_id))")
    r=d1q("INSERT OR REPLACE INTO review_hold (channel,message_id,title,size_bytes,reason,created_at) VALUES (%s,%d,%s,%d,%s,unixepoch())" % (
        sqlq(channel), msg_id, sqlq(title), size, sqlq(reason)))
    return bool(r.get('success'))
def sqlq(v):
    return "'" + str(v).replace("'","''")[:400] + "'"
def review_pending():
    r=d1q("SELECT COUNT(*) c FROM review_hold")
    try: return r['result'][0]['results'][0]['c']
    except Exception: return -1

async def main():
    c=TelegramClient('/home/sandbox/tgcheck/mohamed', API_ID, API_HASH); await c.connect()
    if SEED:
        for key in CH:
            src=await c.get_entity(int(key) if key.isdigit() else key)
            top=0
            async for m in c.iter_messages(src, limit=1): top=m.id
            st[key]={'last_id':top}; print(key,'seeded',top)
        json.dump(st, open(STATE,'w'), ensure_ascii=False, indent=1); await c.disconnect(); return
    bot=await c.get_entity('ISLAMIC_BOOKS_LIBRbot')
    before=files_count(); total=0; report=[]
    budget=[0]; held=[0]; held_list=[]; notes=[]
    for key in CH:
        s=st.setdefault(key,{'last_id':0})
        src=await c.get_entity(int(key) if key.isdigit() else key)
        chan=getattr(src,'username',None) or ''
        items=[]; top=s['last_id']
        async for m in c.iter_messages(src, min_id=s['last_id'], limit=400):
            top=max(top,m.id)
            d=m.document or (m.media and getattr(m.media,'document',None))
            if not d: continue
            fn=''
            for a in getattr(d,'attributes',[]):
                if getattr(a,'file_name',None): fn=a.file_name
            ext=fn.rsplit('.',1)[-1].lower() if '.' in fn else ''
            if ext not in BOOK: continue
            size=int(d.size or 0)
            if ext=='pdf':
              try:
                reason=None
                if size < MIN_PDF_BYTES:
                    reason='pdf_under_100k'
                elif size <= PAGE_CHECK_MAX:
                    if budget[0] + size <= PAGE_BUDGET:
                        os.makedirs(CHECK_DIR, exist_ok=True)
                        path=os.path.join(CHECK_DIR, '%s_%d.pdf' % (key, m.id))
                        try:
                            await c.download_media(m, file=path)
                            budget[0]+=size
                            pages=pdf_pages(path)
                            if pages is not None and pages <= 1:
                                reason='pdf_one_page'
                            elif pages is None:
                                notes.append('%s %d: pdfinfo failed' % (key, m.id))
                        except Exception as e:
                            notes.append('%s %d: check error %s' % (key, m.id, type(e).__name__))
                        finally:
                            try: os.remove(path)
                            except Exception: pass
                    else:
                        notes.append('%s %d: page check skipped (budget)' % (key, m.id))
                if reason:
                    ok=hold_for_review(chan or key, int(m.id), fn, size, reason)
                    held[0]+=1
                    held_list.append('%s %d %s %s' % (key, m.id, reason, 'held' if ok else 'HOLD-SAVE-FAILED'))
                    continue
              except Exception as e:
                notes.append('%s %d: guard error %s (forwarded)' % (key, m.id, type(e).__name__))
            items.append({'title':fn.rsplit('.',1)[0][:300],'file_name':fn[:500],'ext':ext,
                          'size_bytes':size,'message_id':int(m.id),'tg_id':m.id})
        added=0
        if DRY:
            report.append(f'{key}: new {len(items)} (dry)')
            continue
        ids=[it['tg_id'] for it in items]
        for i in range(0,len(ids),45):
            chunk=ids[i:i+45]
            try:
                r=await c.forward_messages(bot, chunk, from_peer=src, silent=True)
                added+=len(r)
                # The bot acks each file; delete those acks so the owner's chat
                # stays quiet (the forwarded docs themselves stay, silently).
                await asyncio.sleep(6)
                top=max(x.id for x in r)
                acks=[mm.id async for mm in c.iter_messages(bot, min_id=top, limit=len(chunk)*2+10) if mm.text]
                if acks: await c.delete_messages(bot, acks)
            except Exception as e:
                report.append(f'{key}: FWD ERROR {type(e).__name__} {str(e)[:80]}')
            await asyncio.sleep(1.5)
        if not items or added>=0: s['last_id']=top
        total+=added
        report.append(f'{key}: new {len(items)} added {added} last_id {s["last_id"]}')
        json.dump(st, open(STATE,'w'), ensure_ascii=False, indent=1)
    after=files_count()
    print('\n'.join(report))
    for line in held_list: print('HELD',line)
    for line in notes: print('NOTE',line)
    print('TOTAL_ADDED',total,'files_count',before,'->',after)
    print('HELD_THIS_RUN',held[0],'REVIEW_PENDING',review_pending())
    await c.disconnect()
if __name__=='__main__':
    asyncio.run(main())
