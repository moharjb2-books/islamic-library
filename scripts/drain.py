"""Drain the bot-chat queue after the D1 daily-cap reset — silently.

Nothing is posted into Mohamed's chat. Items are written through the worker's
/ingest endpoint (Bearer INGEST_SECRET), the same path the crawler uses: no
bot reply, no notification. Items without a source channel (owner uploads) fall
back to a silent forward, and the bot's ack is deleted right after.
"""
import asyncio, datetime, json, os, sys, urllib.request
from telethon import TelegramClient
API_ID=39009796
API_HASH=open('/home/sandbox/.vault/telegram-api-hash-my-telegram-org-263732/password').read().strip()
STATE='/home/sandbox/tgcheck/drain_state.json'
SEC=dict(l.split('=',1) for l in open('/home/sandbox/islamic-library/deploy-secrets.env').read().splitlines() if '=' in l)
INGEST=SEC['INGEST_SECRET'].strip()
BASE='https://islamic-library-bot.moharjb2.workers.dev'
DRY='--dry' in sys.argv
SINCE_DT=datetime.datetime.fromisoformat(os.environ.get('DRAIN_SINCE','2026-12-20T15:30:00+02:00'))
BOOK={'pdf','epub','doc','docx','djvu','chm','mobi','azw3','txt','rtf','ppt','pptx','xls','xlsx','zip','rar','mp3','m4a','wav','ogg'}
def d1(sql):
    url="https://api.cloudflare.com/client/v4/accounts/edd657e56467c71d390fc92d27bad9c6/d1/database/6fe9db87-a8c7-4a20-9a42-70e3f59a0457/query"
    req=urllib.request.Request(url,data=json.dumps({"sql":sql}).encode(),headers={"Authorization":"Bearer "+SEC['CF_D1_TOKEN'].strip(),"Content-Type":"application/json"})
    return json.load(urllib.request.urlopen(req,timeout=60))['result'][0]['results']
def files_count():
    r=d1("SELECT CAST(value AS INTEGER) c FROM settings WHERE key='files_count'")
    return r[0]['c'] if r else 0
def post_ingest(channel, items):
    body=json.dumps({'channel':channel,'items':items}).encode()
    req=urllib.request.Request(BASE+'/ingest',data=body,headers={'Authorization':'Bearer '+INGEST,'Content-Type':'application/json'})
    try:
        with urllib.request.urlopen(req,timeout=60) as r:
            return json.load(r)
    except Exception as e:
        return {'error':str(e)[:120]}
async def main():
    st=json.load(open(STATE)) if os.path.exists(STATE) else {'done':[]}
    done=set(st['done'])
    c=TelegramClient('/home/sandbox/tgcheck/mohamed', API_ID, API_HASH); await c.connect()
    bot=await c.get_entity('ISLAMIC_BOOKS_LIBRbot')
    buckets={}; loose=[]
    async for m in c.iter_messages(bot, limit=6000):
        if m.date < SINCE_DT: break
        d=m.document
        if not d or m.id in done: continue
        fn=''
        for a in getattr(d,'attributes',[]):
            if getattr(a,'file_name',None): fn=a.file_name
        ext=fn.rsplit('.',1)[-1].lower() if '.' in fn else ''
        if ext not in BOOK: continue
        ch=getattr(m.forward_from_chat,'username',None) or ''
        mid=m.forward_from_message_id or 0
        item={'title':fn.rsplit('.',1)[0][:300],'file_name':fn[:500],'ext':ext,
              'size_bytes':int(d.size or 0),'file_id':d.file_id,'message_id':int(mid)}
        if ch and mid: buckets.setdefault(ch.lower(),[]).append((m.id, item))
        else: loose.append(m.id)
    total=sum(len(v) for v in buckets.values())
    print('queue: channel items',total,'in',len(buckets),'channels | loose',len(loose))
    if DRY:
        for k,v in list(buckets.items())[:8]: print('  ',k,len(v))
        await c.disconnect(); return
    before=files_count(); added=0
    for ch,pairs in buckets.items():
        for i in range(0,len(pairs),500):
            chunk=pairs[i:i+500]
            r=post_ingest(ch, [it for _,it in chunk])
            if r.get('error'):
                # Silent forward fallback for this chunk (ack deleted right after).
                loose.extend([mid for mid,_ in chunk])
                print('ingest FAILED',ch,len(chunk),'->',r,'fallback to silent forward')
            else:
                added+=int(r.get('added') or 0)
                print('ingest',ch,len(chunk),'->',r)
    if loose:
        # No source channel: silent forward, then delete the bot's ack.
        for i in range(0,len(loose),45):
            chunk=loose[i:i+45]
            r=await c.forward_messages(bot, chunk, from_peer=bot, silent=True)
            ids=[x.id for x in r]
            await asyncio.sleep(8)
            acks=[mm.id async for mm in c.iter_messages(bot, limit=len(ids)*2+10) if mm.id>max(ids) and not mm.document]
            if acks: await c.delete_messages(bot, acks)
            st['done']+=chunk; json.dump(st,open(STATE,'w'))

    json.dump(st,open(STATE,'w'))
    await asyncio.sleep(10)
    after=files_count()
    print('added',added,'files_count',before,'->',after,'delta',after-before)
    await c.disconnect()
asyncio.run(main())
