import asyncio, json, os, sys
from telethon import TelegramClient
from telethon.errors import FloodWaitError
API_ID=39009796
API_HASH=open('/home/sandbox/.vault/telegram-api-hash-my-telegram-org-263732/password').read().strip()
BOOK={'pdf','epub','doc','docx','djvu','chm','mobi','azw3','txt','rtf','ppt','pptx','xls','xlsx','zip','rar'}
CH=['bookpdf3','koutobi','khalaf_books','kutubunmufidatun','AkbarAllah1444','zad_islamic','almeshkat_net','1269314107']
STATE='/home/sandbox/tgcheck/sync_state.json'
st=json.load(open(STATE)) if os.path.exists(STATE) else {}
SEED='--seed' in sys.argv
def bookext(m):
    d=m.document or (m.media and getattr(m.media,'document',None))
    if not d: return None
    fn=''
    for a in getattr(d,'attributes',[]):
        if getattr(a,'file_name',None): fn=a.file_name
    ext=fn.rsplit('.',1)[-1].lower() if '.' in fn else ''
    return ext if ext in BOOK else None
async def main():
    c=TelegramClient('/home/sandbox/tgcheck/mohamed', API_ID, API_HASH); await c.connect()
    if SEED:
        for key in CH:
            src=await c.get_entity(int(key) if key.isdigit() else key)
            top=0
            async for m in c.iter_messages(src, limit=1): top=m.id
            st[key]={'last_id':top}
            print(key,'seeded',top)
        json.dump(st, open(STATE,'w'), ensure_ascii=False, indent=1)
        await c.disconnect(); return
    bot=await c.get_entity('ISLAMIC_BOOKS_LIBRbot')
    total=0; report=[]
    for key in CH:
        s=st.setdefault(key,{'last_id':0})
        src=await c.get_entity(int(key) if key.isdigit() else key)
        ids=[]; top=s['last_id']
        async for m in c.iter_messages(src, min_id=s['last_id'], limit=400):
            top=max(top,m.id)
            if bookext(m): ids.append(m.id)
        ids.sort()
        sent=0
        for i in range(0,len(ids),45):
            chunk=ids[i:i+45]
            try:
                r=await c.forward_messages(bot, chunk, from_peer=src); sent+=len(r)
            except FloodWaitError as fw:
                report.append(f'{key}: FLOOD {fw.seconds}s at {sent}/{len(ids)}')
                await asyncio.sleep(min(fw.seconds,120)); break
            except Exception as e:
                report.append(f'{key}: err {type(e).__name__} {str(e)[:50]}'); break
            await asyncio.sleep(1.5)
        if sent>=len(ids): s['last_id']=top
        total+=sent
        report.append(f'{key}: new {len(ids)} sent {sent} last_id {s["last_id"]}')
        json.dump(st, open(STATE,'w'), ensure_ascii=False, indent=1)
    print('\n'.join(report)); print('TOTAL_SENT',total)
    await c.disconnect()
asyncio.run(main())
