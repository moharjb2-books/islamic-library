#!/usr/bin/env python3
# بوابة ما بعد النشر: ٦ بنود لازم تعدي، وإلا rollback فورًا.
# كل بند بيطبع PASS/FAIL، والسكربت بيرجع 0 بس لو كله PASS.
import asyncio, json, os, re, subprocess, sys, time, urllib.request, urllib.error

B = 'https://islamic-library-bot.moharjb2.workers.dev'
TOK = open('/home/sandbox/.vault/islamic-books-librbot-token-717dfe/password').read().strip()
API_ID = 39009796
H = open('/home/sandbox/.vault/telegram-api-hash-my-telegram-org-263732/password').read().strip()
BOT = 'ISLAMIC_BOOKS_LIBRbot'
REPO = '/home/sandbox/islamic-library'
results = []

def rec(name, ok, note=''):
    results.append((name, bool(ok), note))
    print(('PASS' if ok else 'FAIL'), '|', name, '|', note, flush=True)

def http(url, timeout=25, headers=None):
    req = urllib.request.Request(url, headers=headers or {'user-agent': 'gate/1.0'})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, (r.headers.get('content-type') or ''), r.read()
    except urllib.error.HTTPError as e:
        return e.code, (e.headers.get('content-type') or ''), b''
    except Exception as e:
        return 0, '', str(e).encode()

def expected_version():
    src = open(os.path.join(REPO, 'worker/worker.js'), encoding='utf-8').read()
    m = re.search(r"const APP_VERSION = '([^']+)'", src)
    return m.group(1) if m else ''

async def telegram_checks():
    from telethon import TelegramClient
    sess = '/tmp/gate_%d.session' % os.getpid()
    import shutil
    shutil.copy('/home/sandbox/quraa/mohamed.session', sess)
    c = TelegramClient(sess, API_ID, H)
    await c.connect()
    sent = []
    try:
        # ٢) /start بيرد
        m = await c.send_message(BOT, '/start')
        sent.append(m.id)
        ok2 = False; note2 = 'no reply'
        for _ in range(12):
            await asyncio.sleep(1.5)
            msgs = await c.get_messages(BOT, limit=3)
            for x in msgs:
                if not x.out and x.id > m.id and (x.text or '').strip():
                    ok2 = True; note2 = 'reply id %s' % x.id
                    break
            if ok2: break
        rec('/start reply', ok2, note2)
        # ٣) البحث بيرجع كروت
        s = await c.send_message(BOT, 'تفسير سورة الفاتحة')
        sent.append(s.id)
        ok3 = False; note3 = 'no cards'
        for _ in range(12):
            await asyncio.sleep(1.5)
            msgs = await c.get_messages(BOT, limit=3)
            for x in msgs:
                rm = getattr(x, 'reply_markup', None)
                rows = len(getattr(rm, 'rows', []) or []) if rm else 0
                if not x.out and x.id > s.id and rows >= 3:
                    ok3 = True; note3 = '%d rows' % rows
                    break
            if ok3: break
        rec('search cards', ok3, note3)
        # ٤) لينك تحميل بيوصّل ملف
        d = await c.send_message(BOT, '/start dl_233882')
        sent.append(d.id)
        ok4 = False; note4 = 'no file'
        for _ in range(14):
            await asyncio.sleep(1.5)
            msgs = await c.get_messages(BOT, limit=4)
            for x in msgs:
                if not x.out and x.id > d.id and getattr(x, 'media', None) is not None:
                    ok4 = True; note4 = 'doc id %s' % x.id
                    break
            if ok4: break
        rec('download link', ok4, note4)
    finally:
        # نمسح رسايل الفحص نفسها (رسايل البوابة بس، مش أي حاجة تانية)
        try:
            for _ in range(3):
                msgs = await c.get_messages(BOT, limit=12)
                ids = [x.id for x in msgs if (x.out and x.id in sent) or (not x.out and any(x.id > i for i in sent))]
                if ids: await c.delete_messages(BOT, ids)
                await asyncio.sleep(0.5)
        except Exception as e:
            print('cleanup note:', str(e)[:80], flush=True)
        await c.disconnect()
        try: os.remove(sess)
        except Exception: pass

def main():
    v = expected_version()
    print('version:', v, flush=True)
    # ١) الويبهوك
    st, ct, body = http('https://api.telegram.org/bot%s/getWebhookInfo' % TOK)
    try: info = json.loads(body or b'{}').get('result') or {}
    except Exception: info = {}
    pending = info.get('pending_update_count')
    err = info.get('last_error_message')
    err_at = info.get('last_error_date') or 0
    fresh_err = bool(err) and err_at > time.time() - 600
    rec('webhook', pending == 0 and not fresh_err, 'pending=%s err=%s' % (pending, err))
    # ٥) الغلاف
    st, ct, body = http(B + '/cover/book/32711?gate=%d' % int(time.time()))
    cov_ok = st == 200 and 'image/jpeg' in ct and len(body) > 5000
    note = '%s %s %dB' % (st, ct, len(body))
    if not cov_ok:
        # فشل الغلاف لو نفس الفشل موجود على النسخة الحية قبل النشر يبقى عطل خارجي
        # (انقطاع DO) مش عيب في النسخة الجديدة: يتسجل وميعملش rollback.
        base = None
        try:
            import json as _j
            base = _j.load(open('/tmp/gate_baseline.json'))
        except Exception:
            base = None
        if base and not (base.get('status') == 200 and 'image/jpeg' in (base.get('ct') or '') and (base.get('len') or 0) > 5000):
            cov_ok = True
            note += ' | عطل خارجي: نفس الفشل قبل النشر (%s %s)' % (base.get('status'), base.get('ct'))
    rec('cover jpeg', cov_ok, note)
    # ٦) صفحة الميني آب — GitHub Pages بياخد دقيقة/دقيقتين، فبنستنى بدل ما نفشل بسرعة
    st = 0; has_v = False; waited = 0
    for i in range(13):
        st, ct, body = http('https://moharjb2-books.github.io/islamic-library/miniapp/?gate=%d-%d' % (int(time.time()), i))
        txt = body.decode('utf8', 'ignore')
        has_v = ("'v%s'" % v) in txt or ('"%s"' % v) in txt or (v and v in txt)
        if st == 200 and has_v: break
        waited += 15
        if i < 12: time.sleep(15)
    rec('miniapp page', st == 200 and has_v, '%s version_in_page=%s waited=%ds' % (st, has_v, waited))
    # ٢ ٣ ٤ عبر تليجرام
    try:
        asyncio.run(telegram_checks())
    except Exception as e:
        rec('/start reply', False, 'telethon: %s' % str(e)[:80])
    ok = all(r[1] for r in results)
    print('RESULT:', 'PASS' if ok else 'FAIL', flush=True)
    return 0 if ok else 1

if __name__ == '__main__':
    sys.exit(main())
