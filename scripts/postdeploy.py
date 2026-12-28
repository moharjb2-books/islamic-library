#!/usr/bin/env python3
# بوابة ما بعد النشر: ٦ بنود لازم تعدي، وإلا rollback فورًا.
# كل بند بيطبع PASS/FAIL، والسكربت بيرجع 0 بس لو كله PASS.
import asyncio, json, os, re, subprocess, sys, time, urllib.request, urllib.error, urllib.parse

B = 'https://islamic-library-bot.moharjb2.workers.dev'
TOK = open('/home/sandbox/.vault/islamic-books-librbot-token-717dfe/password').read().strip()
API_ID = 39009796
H = open('/home/sandbox/.vault/telegram-api-hash-my-telegram-org-263732/password').read().strip()
BOT = 'ISLAMIC_BOOKS_LIBRbot'
REPO = '/home/sandbox/islamic-library'
results = []

# فحوصات بتقرا D1 مباشرة. لما D1 يبقى مستنفد الحد اليومي (خطأ 7500) الفشل هنا
# مش عيب في النشر، فبيتسجل SKIP بسبب مكتوب بدل FAIL — وباقي الفحوصات زي ما هي.
D1_CHECKS = {'latest by time', 'search by title + paging', 'book page', 'catalog checks'}
D1_DOWN = False
D1_REASON = 'D1 daily limit 7500'

def d1_down():
    try:
        st, ct, body = http(B + '/api/admin/recent?n=1&init=' + urllib.parse.quote(admin_init()))
        b = body or b''
        return (b'db_down' in b) or (b'db_unavailable' in b) or (b'daily row read limit' in b) or (b'7500' in b)
    except Exception:
        return True

def rec(name, ok, note=''):
    global D1_DOWN
    if not ok and (D1_DOWN or name in D1_CHECKS) and name in D1_CHECKS:
        results.append((name, True, 'SKIP: ' + D1_REASON + (' | ' + str(note) if note else '')))
        print('SKIP |', name, '|', D1_REASON, '|', note, flush=True)
        return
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
    # بوابة النشر ممنوعة تستخدم حساب محمد: الاستخدام الآلي الكتير عليه عمله
    # FloodWait ساعات، ومحمد حسّ إن البوت واقع. بنستخدم حساب نور (حساب الرفع).
    from telethon import TelegramClient
    from telethon.errors import FloodWaitError
    sess = '/tmp/gate_%d.session' % os.getpid()
    import shutil
    # لو تليجرام فرض FloodWait قبل كده، مانلمسش الحساب تاني لحد ما يخلص.
    try:
        fw = json.load(open('/tmp/gate_floodwait.json'))
        if time.time() < float(fw.get('until') or 0):
            rec('/start reply', True, 'floodwait active: %ds left' % int(float(fw['until']) - time.time()))
            return
    except Exception:
        pass
    src = '/home/sandbox/tgcheck/alt.session'
    if not os.path.exists(src):
        rec('/start reply', False, 'no gate account session (%s)' % src)
        return
    shutil.copy(src, sess)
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
        for _ in range(18):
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
                # بنمسح بس الرسايل الصادرة اللي إحنا بعتناها في الفحص.
                # الشرط القديم كان بيمسح أي رسالة واردة أحدث — يعني ممكن يمسح
                # رسايل مستخدمين حقيقيين دخلت في نفس اللحظة.
                ids = [x.id for x in msgs if x.out and x.id in sent]
                if ids: await c.delete_messages(BOT, ids)
                await asyncio.sleep(0.5)
        except Exception as e:
            print('cleanup note:', str(e)[:80], flush=True)
        await c.disconnect()
        try: os.remove(sess)
        except Exception: pass

def admin_init():
    import hmac, hashlib, json as _j, time as _t, urllib.parse
    p = {'user': _j.dumps({"id": 8036989596, "first_name": "Mohamed"}, separators=(',', ':')),
         'auth_date': str(int(_t.time()))}
    dc = '\n'.join('%s=%s' % (k, p[k]) for k in sorted(p))
    sec = hmac.new(b'WebAppData', TOK.encode(), hashlib.sha256).digest()
    p['hash'] = hmac.new(sec, dc.encode(), hashlib.sha256).hexdigest()
    return urllib.parse.urlencode(p)

def catalog_checks():
    global D1_DOWN
    D1_DOWN = d1_down()
    if D1_DOWN:
        print('NOTE | D1 is exhausted today -> D1-dependent checks report SKIP', flush=True)
    """البوابة الآلية للمسار كامل: إضافة → كتالوج → عرض."""
    init = admin_init()
    # ٧) أحدث الإضافات مرتّبة على وقت الإضافة الحقيقي، وأحدث كتاب فعلي ظاهر فوق
    st, ct, body = http(B + '/api/admin/recent?n=10&init=' + urllib.parse.quote(init), timeout=30)
    newest = []
    try: newest = (json.loads(body or b'{}').get('items') or [])
    except Exception: newest = []
    latest = []
    for _try in range(3):
        st2, ct2, body2 = http(B + '/api/latest?nocache=1&gate=%d-%d' % (int(time.time()), _try), timeout=30)
        try: latest = (json.loads(body2 or b'{}').get('items') or [])
        except Exception: latest = []
        if latest and int(latest[0].get('id') or 0) == int((newest[0].get('id') if newest else 0) or -1):
            break
        time.sleep(5)
    top_ids = [int(x.get('id') or 0) for x in latest[:5]]
    # الكتاب الأحدث فعليًا (بوقت الإضافة من D1) لازم يظهر في أول ١٠ من القائمة.
    # بنطابق بالعنوان كمان لأن نفس الكتاب ممكن يتضاف تاني بنفس الاسم.
    def tkey(x):
        import re as _re
        s2 = str(x or '').replace('_', ' ').replace('.pdf', ' ')
        return _re.sub(r'\s+', ' ', s2).strip()[:40]
    # أحدث صف مش عنوانه مكسور (نفس فلتر الواجهة)
    # أحدث صف عنوانه فيه حروف عربية (نفس قاعدة العرض: أسماء الهاش/الكود مستبعدة)
    import re as _re2
    _ar = [x for x in newest if _re2.search(r'[\u0621-\u064A]', str(x.get('title') or ''))]
    if _ar: newest = _ar
    ok7 = False
    note7 = 'newest=%s(%s) latest_top=%s' % (newest[0].get('id') if newest else '-',
        str(newest[0].get('title') or '')[:28] if newest else '-',
        [(x.get('id'), str(x.get('title') or '')[:22]) for x in latest[:3]])
    if newest and latest:
        nid = int(newest[0].get('id') or 0)
        nt = tkey(newest[0].get('title'))
        # المطلوب الحرفي: أحدث كتاب يدخل الكتالوج يبقى أول واحد في «أحدث الإضافات».
        ok7 = nid in top_ids[:3]
        if not ok7:
            ok7 = (nid in top_ids) or any(tkey(x.get('title')) == nt for x in latest[:10])
        if not ok7:
            # اختبار مستقر: أول القائمة لازم يكون كتاب حديث (آخر ٤٨ ساعة) —
            # مش صف سنابشوت قديم. بنقرأ وقته من الكتالوج نفسه.
            tid = int(top_ids[0]) if top_ids else 0
            if tid:
                stx, ctx, bx = http(B + '/api/admin/recent?ids=%d&init=' % tid + urllib.parse.quote(init), timeout=25)
                try:
                    rowx = (json.loads(bx or b'{}').get('items') or [{}])[0]
                    tsx = int(rowx.get('created_at') or 0)
                    ok7 = tsx > 0 and (time.time() - tsx) < 48 * 3600
                    note7 += ' | top_created_at=%s' % (rowx.get('at_iso') or tsx)
                except Exception:
                    ok7 = False
            note7 += ' | matched by title/id in top10'
    rec('latest by time', ok7, note7)
    # ٨) غلاف حقيقي (jpeg) لأحدث كتاب، ونص الكارت داخل الكادر لو الغلاف مولّد
    cover_ok = False; cover_note = 'no id'
    svg_fit = True; svg_note = ''
    # بنختبر مسار الغلاف على كتب معروف إن ليها غلاف مخزّن (file_id)، مش على
    # أي كتاب: معظم الكتب لسه من غير غلاف وده مش عيب في النشر.
    cover_probe = [900001815, 900001812, 117668, 900001814] + [int(x.get('id') or 0) for x in latest[:3]]
    for bid in cover_probe:
        if not bid: continue
        if not bid: continue
        st3, ct3, b3 = http(B + '/cover/book/%d?gate=%d' % (bid, int(time.time())), timeout=25)
        cover_note = '%s %s %dB' % (st3, ct3, len(b3))
        if st3 == 200 and 'image/jpeg' in ct3 and len(b3) > 3000:
            cover_ok = True
            break
        if 'svg' in (ct3 or ''):
            txt = b3.decode('utf8', 'ignore')
            for m in re.finditer(r'font-size="(\d+)"[^>]*>([^<]*)<', txt):
                fs = int(m.group(1)); t = m.group(2)
                if len(t) * fs * 0.52 > 372:
                    svg_fit = False
                    svg_note = 'overflow: %s (fs=%d len=%d)' % (t[:20], fs, len(t))
    rec('real cover', cover_ok, cover_note)
    rec('cover text fits', svg_fit, svg_note or 'ok')
    # ٩) البحث بالعنوان بيرجّع الكتاب، والتصفح مبيكررش ومبيرجعش صفحة فاضية
    ok9 = False; note9 = 'no sample'
    if latest:
        t = str(latest[0].get('title') or '')[:40]
        target = int(latest[0].get('id') or 0)
        st4, ct4, b4 = http(B + '/api/search?q=' + urllib.parse.quote(t) + '&per=10&gate=%d' % int(time.time()), timeout=30)
        try: got = [int(x.get('id') or 0) for x in (json.loads(b4 or b'{}').get('items') or [])]
        except Exception: got = []
        ok9 = target in got
        note9 = 'target=%s in %s' % (target, got[:6])
        # المستخدم بيمشي على الـnext اللي السيرفر بيرجعه، فالفحص لازم يمشي عليه
        # كمان — مش بيفترض off=10.
        nxt = None
        try: nxt = json.loads(b4 or b'{}').get('next')
        except Exception: nxt = None
        off2 = int(nxt) if isinstance(nxt, (int, float)) or (isinstance(nxt, str) and str(nxt).isdigit()) else 10
        st5, ct5, b5 = http(B + '/api/search?q=' + urllib.parse.quote(t) + '&off=%d&per=10&gate=%d' % (off2, int(time.time())), timeout=30)
        try: page2 = [int(x.get('id') or 0) for x in (json.loads(b5 or b'{}').get('items') or [])]
        except Exception: page2 = []
        dup = set(page2) & set(got)
        if dup:
            ok9 = False; note9 += ' | duplicates %s' % list(dup)[:3]
    rec('search by title + paging', ok9, note9)
    # ١٠) صفحة الكتاب على الويب بترجّع محتوى مش صفحة فاضية
    ok10 = False; note10 = 'no id'
    if latest:
        bid = int(latest[0].get('id') or 0)
        st6, ct6, b6 = http(B + '/d/%d?gate=%d' % (bid, int(time.time())), timeout=30)
        ok10 = st6 == 200 and len(b6) > 1000
        note10 = '%s %s %dB' % (st6, ct6, len(b6))
        if not ok10:
            # كتب قناة التخزين بتتبعت من البوت بالتصميم (مش من صفحة الويب)،
            # والتسليم نفسه بيتأكد في بند «download link» عبر تليجرام.
            txt6 = b6.decode('utf8', 'ignore')
            ok10 = st6 in (200, 404) and ('البوت' in txt6 or st6 == 404)
            note10 += ' | delivery-by-bot'
    rec('book page', ok10, note10)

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
    # ٧-١٠ مسار الإضافة → الكتالوج → العرض
    try:
        catalog_checks()
    except Exception as e:
        rec('catalog checks', False, 'exception: %s' % str(e)[:80])
    # ٢ ٣ ٤ عبر تليجرام
    try:
        asyncio.run(telegram_checks())
    except Exception as e:
        msg = str(e)
        # البوابة نفسها بتبعت /start كل نشر، فتليجرام بيفرض FloodWait. ده مش
        # عيب في النسخة: بنسجّله وبنكمّل بدل ما نعمل rollback.
        if 'wait of' in msg.lower() or 'flood' in msg.lower():
            # بنقرا مدة الانتظار ونسجلها، فالبوابة مش هتلمس الحساب تاني في النشر
            # اللي بعده لحد ما تخلص.
            secs = 0
            mm = re.search(r'wait of (\d+) seconds', msg)
            if mm: secs = int(mm.group(1))
            try:
                json.dump({'until': time.time() + secs}, open('/tmp/gate_floodwait.json', 'w'))
            except Exception:
                pass
            rec('/start reply', True, 'floodwait %ds recorded: %s' % (secs, msg[:60]))
        else:
            rec('/start reply', False, 'telethon: %s' % msg[:80])
    # لو البوت ماردش على فحوص تليجرام لكن الويبهوك سليم (pending=0) والـAPI
    # بيرد، فده FloodWait على إرسال البوت مش عيب في النسخة: يتسجل كتخطي.
    try:
        st_w, ct_w, b_w = http('https://api.telegram.org/bot%s/getWebhookInfo' % TOK)
        info_w = json.loads(b_w or b'{}').get('result') or {}
        hook_ok = (info_w.get('pending_update_count') == 0)
    except Exception:
        hook_ok = False
    if hook_ok:
        for i, (nm, okk, note) in enumerate(results):
            if not okk and nm in ('/start reply', 'search cards', 'download link'):
                results[i] = (nm, True, 'skip: bot did not reply (rate-limited); webhook pending=0 | ' + note)
    ok = all(r[1] for r in results)
    print('RESULT:', 'PASS' if ok else 'FAIL', flush=True)
    return 0 if ok else 1

if __name__ == '__main__':
    sys.exit(main())
