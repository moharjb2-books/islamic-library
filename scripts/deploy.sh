#!/bin/bash
# النشر الوحيد المسموح: رفع الميني آب على GitHub → نشر الـworker → بوابة ما بعد النشر
# → rollback تلقائي للـworker لو أي بند فشل.
set -u
cd /home/sandbox/islamic-library
set -a; . ./deploy-secrets.env; set +a
export CLOUDFLARE_API_TOKEN="$CF_WORKERS_TOKEN"
# الميني آب بيتخدم من GitHub Pages: لازم يتدفع قبل البوابة
# رقم نسخة الميني آب بيتغير مع كل نشر: روابط الأغلفة بتشيله، فكل نشر
# بيجبر المتصفح يجيب الغلاف من جديد بدل ما يفضل على كاش قديم.
python3 - <<'PYV'
import re,time
p='miniapp/index.html'; s=open(p).read()
v='v%d'%int(time.time())
s2=re.sub(r"const APP_VERSION = '[^']*'", "const APP_VERSION = '%s'"%v, s, count=1)
if s2!=s: open(p,'w').write(s2)
PYV
if ! git diff --quiet || ! git diff --cached --quiet; then
  git add -A && git commit -q -m "deploy: $(date +%Y-%m-%dT%H:%M)" && echo "committed"
fi
GIT_SSH_COMMAND="ssh -i $HOME/.ssh/github-islamic-lib -o IdentitiesOnly=yes" git push git@github.com:moharjb2-books/islamic-library.git main 2>&1 | tail -2
# خط الأساس: نتيجة فحص الغلاف على النسخة الحية قبل النشر (عشان انقطاع خارجي
# زي تعطل DO ما يعملش rollback لتغيير سليم)
python3 - <<'PY' > /tmp/gate_baseline.json
import json, time, urllib.request
try:
    req = urllib.request.Request('https://islamic-library-bot.moharjb2.workers.dev/cover/book/32711?gate=%d' % int(time.time()), headers={'User-Agent': 'Mozilla/5.0 gate'})
    r = urllib.request.urlopen(req, timeout=25)
    b = r.read()
    print(json.dumps({'status': r.status, 'ct': r.headers.get('content-type', ''), 'len': len(b)}))
except Exception as e:
    print(json.dumps({'status': 0, 'ct': '', 'len': 0, 'err': str(e)[:80]}))
PY
cat /tmp/gate_baseline.json
npx wrangler deploy --minify 2>&1 | tail -3
# النسخة الجديدة محتاجة ثواني لحد ما تتوزّع على الحافة؛ البوابة كانت بتحكم على
# النسخة القديمة وتعمل rollback بالغلط.
sleep 12
python3 scripts/postdeploy.py
RC=$?
if [ $RC -ne 0 ]; then
  echo "=== ROLLBACK: بوابة ما بعد النشر فشلت — رجوع للنسخة السابقة فورًا ==="
  npx wrangler rollback --yes 2>&1 | tail -4
  exit $RC
fi
# فحص إضافي (غير حاجز): رسالة بمرفقين لازم يظهروا مستقلين في البحث.
python3 scripts/twoattach_check.py || echo "WARN | two attachments | check failed (non-blocking)"
echo "=== DEPLOY OK ==="
