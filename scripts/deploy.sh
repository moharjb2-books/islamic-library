#!/bin/bash
# النشر الوحيد المسموح: رفع الميني آب على GitHub → نشر الـworker → بوابة ما بعد النشر
# → rollback تلقائي للـworker لو أي بند فشل.
set -u
cd /home/sandbox/islamic-library
set -a; . ./deploy-secrets.env; set +a
export CLOUDFLARE_API_TOKEN="$CF_WORKERS_TOKEN"
# الميني آب بيتخدم من GitHub Pages: لازم يتدفع قبل البوابة
if ! git diff --quiet || ! git diff --cached --quiet; then
  git add -A && git commit -q -m "deploy: $(date +%Y-%m-%dT%H:%M)" && echo "committed"
fi
GIT_SSH_COMMAND="ssh -i $HOME/.ssh/github-islamic-lib -o IdentitiesOnly=yes" git push git@github.com:moharjb2-books/islamic-library.git main 2>&1 | tail -2
npx wrangler deploy --minify 2>&1 | tail -3
python3 scripts/postdeploy.py
RC=$?
if [ $RC -ne 0 ]; then
  echo "=== ROLLBACK: بوابة ما بعد النشر فشلت — رجوع للنسخة السابقة فورًا ==="
  npx wrangler rollback --yes 2>&1 | tail -4
  exit $RC
fi
echo "=== DEPLOY OK ==="
