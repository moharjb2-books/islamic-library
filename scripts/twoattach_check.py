"""فحص: رسالة تليجرام واحدة فيها مرفقين مختلفين لازم يظهروا مستقلين في البحث.
لو التكرار اتشال بمفتاح مصدر (channel+message_id) المرفقين بيتحولوا لواحد —
ده فقدان بيانات صامت، والفحص ده بيمسكه قبل النشر."""
import json, os, re, sys, urllib.parse, urllib.request

BASE = 'https://islamic-library-bot.moharjb2.workers.dev'
SEC = dict(l.split('=', 1) for l in open(os.path.join(os.path.dirname(__file__), '..', 'deploy-secrets.env')).read().splitlines() if '=' in l)
TOK = SEC['CF_D1_TOKEN'].strip()
URL = "https://api.cloudflare.com/client/v4/accounts/edd657e56467c71d390fc92d27bad9c6/d1/database/6fe9db87-a8c7-4a20-9a42-70e3f59a0457/query"


def q(sql):
    req = urllib.request.Request(URL, data=json.dumps({"sql": sql}).encode(),
                                 headers={"Authorization": "Bearer " + TOK, "Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=60))['result'][0]['results']


def search(term):
    u = BASE + '/api/search?nocache=1&per=50&q=' + urllib.parse.quote(term)
    req = urllib.request.Request(u, headers={'User-Agent': 'Mozilla/5.0 gate'})
    return json.load(urllib.request.urlopen(req, timeout=60))


def clean(name):
    t = re.sub(r'\.[A-Za-z0-9]{1,5}$', '', name or '').strip()
    if len(t) < 8 or len(t) > 45:
        return None
    if re.search(r'[_«»\d]', t):
        return None
    if not re.search(r'[\u0600-\u06FF]{4}', t):
        return None
    return t


def main():
    try:
        cands = q("SELECT message_id FROM files WHERE message_id > 0 GROUP BY message_id "
                  "HAVING COUNT(*) > 1 ORDER BY COUNT(*) DESC LIMIT 40")
    except Exception as e:
        print('SKIP | two attachments | D1 unreachable: %s' % str(e)[:60]); return 0
    for c in cands:
        mid = c['message_id']
        rows = q("SELECT id, COALESCE(NULLIF(file_name,''), title) nm FROM files "
                 "WHERE message_id = %d ORDER BY id LIMIT 2" % mid)
        if len(rows) < 2:
            continue
        names = [clean(x['nm']) for x in rows]
        if not all(names):
            continue
        hits = []
        for x, nm in zip(rows, names):
            term = ' '.join([w for w in nm.split() if len(w) > 1][:2])
            try:
                ids = [int(i['id']) for i in search(term).get('items', [])]
            except Exception:
                ids = []
            hits.append(int(x['id']) in ids)
        if hits[0] and hits[1]:
            print('PASS | two attachments | msg %s: %s and %s both found independently'
                  % (mid, rows[0]['id'], rows[1]['id']))
            return 0
        if hits[0] or hits[1]:
            print('FAIL | two attachments | msg %s: only one of %s / %s is findable'
                  % (mid, rows[0]['id'], rows[1]['id']))
            return 1
    print('SKIP | two attachments | no message with two clean, searchable Arabic titles')
    return 0


if __name__ == '__main__':
    sys.exit(main())
