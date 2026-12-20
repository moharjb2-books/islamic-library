"""Drain the bot-chat queue after the D1 daily-cap reset.

Every document message that reached the bot during the outage stays in the bot
chat. Re-forwarding it makes the worker ingest it again (the upsert is
idempotent on channel+message_id+title_norm), so nothing is lost.
"""
import asyncio, datetime, json, os, sys, urllib.request
from telethon import TelegramClient
API_ID=39009796
API_HASH=open('/home/sandbox/.vault/telegram-api-hash-my-telegram-org-263732/password').read().strip()
STATE='/home/sandbox/tgcheck/drain_state.json'
DRY='--dry' in sys.argv
SINCE=os.environ.get('DRAIN_SINCE','2026-12-20T15:30:00+02:00')
SINCE_DT=datetime.datetime.fromisoformat(SINCE)
def d1(sql):
    tok=[l.split('=',1)[1].strip() for l in open('/home/sandbox/islamic-library/deploy-secrets.env') if l.startswith('CF_D1_TOKEN=')][0]
    url="https://api.cloudflare.com/client/v4/accounts/edd657e56467c71d390fc92d27bad9c6/d1/database/6fe9db87-a8c7-4a20-9a42-70e3f59a0457/query"
    req=urllib.request.Request(url,data=json.dumps({"sql":sql}).encode(),headers={"Authorization":"Bearer "+tok,"Content-Type":"application/json"})
    return json.load(urllib.request.urlopen(req,timeout=60))['result'][0]['results']
def files_count():
    r=d1("SELECT CAST(value AS INTEGER) c FROM settings WHERE key='files_count'")
    return r[0]['c'] if r else 0
async def main():
    st=json.load(open(STATE)) if os.path.exists(STATE) else {'since_id':None,'done':[]}
    c=TelegramClient('/home/sandbox/tgcheck/mohamed', API_ID, API_HASH); await c.connect()
    bot=await c.get_entity('ISLAMIC_BOOKS_LIBRbot')
    msgs=[]
    async for m in c.iter_messages(bot, limit=6000):
        if m.date < SINCE_DT: break
        if m.document: msgs.append(m.id)
    msgs=[i for i in msgs if i not in set(st['done'])]
    msgs.sort()
    print('queue size', len(msgs), 'from', msgs[0] if msgs else '-', 'to', msgs[-1] if msgs else '-')
    if DRY or not msgs:
        await c.disconnect(); return
    before=files_count()
    sent=0
    for i in range(0,len(msgs),45):
        chunk=msgs[i:i+45]
        try:
            r=await c.forward_messages(bot, chunk, from_peer=bot)
            sent+=len(r); st['done']+=chunk
        except Exception as e:
            print('ERR', type(e).__name__, str(e)[:80]); break
        json.dump(st, open(STATE,'w'))
        await asyncio.sleep(1.5)
    await asyncio.sleep(15)
    after=files_count()
    print('refwd', sent, 'files_count', before, '->', after, 'delta', after-before)
    await c.disconnect()
asyncio.run(main())
