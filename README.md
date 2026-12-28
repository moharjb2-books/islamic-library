# المكتبة الإسلامية الشاملة

Telegram book-search bot: @ISLAMIC_BOOKS_LIBRbot

- `worker/` — Cloudflare Worker: webhook, Mini App API, crawler ingest (D1 storage)
- `miniapp/` — Telegram Mini App (served via GitHub Pages at /miniapp/)
- `crawler/` — Python crawler of public channel pages, runs on GitHub Actions every 6h

Secrets live in Cloudflare (BOT_TOKEN, INGEST_SECRET, WEBHOOK_SECRET,
ADMIN_SETUP_CODE) and GitHub Actions secrets (INGEST_URL, INGEST_SECRET).

## تنظيف العناوين (مؤجل)
- العرض في الواجهة والأغلفة بينضّف العنوان بدالة واحدة (`cleanDisplayTitle` في الوركر)، فالمستخدم مش شايف بادئات زي `olmaa01098` ولا شرطات سفلية ولا نجوم.
- **التنظيف الفعلي في جدول `files` مؤجل لبكرة**: فيه 67,363 صف فيهم بادئة/شرطة سفلية/نجمة/سطر جديد، و2,672 عنوانهم فيه امتداد، و7,419 عنوانهم = اسم الملف. كتابة كلهم في D1 = 67 ألف كتابة، فمش هتتعمل في ليلة.
- الخطة: بناء السنابشوت الجاي بيولّد `title_norm` المنضّف تلقائيًا (`clean_display_title` في `scripts/build_snapshot.py`) من غير أي كتابة في D1، والباقي في القاعدة يتنضف على دفعات ~1000 صف في الليلة عبر `/api/admin/retitle`.
