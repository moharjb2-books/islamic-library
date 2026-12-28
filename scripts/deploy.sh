#!/bin/bash
# النشر الوحيد المسموح: deploy + بوابة ما بعد النشر + rollback تلقائي لو فشل أي بند.
set -u
cd /home/sandbox/islamic-library
set -a; . ./deploy-secrets.env; set +a
export CLOUDFLARE_API_TOKEN="$CF_WORKERS_TOKEN"
npx wrangler deploy --minify 2>&1 | tail -3
python3 scripts/postdeploy.py
RC=$?
if [ $RC -ne 0 ]; then
  echo "=== ROLLBACK: بوابة ما بعد النشر فشلت — رجوع للنسخة السابقة فورًا ==="
  npx wrangler rollback --yes 2>&1 | tail -4
  exit $RC
fi
echo "=== DEPLOY OK ==="
