# Live typo battery: python3 scripts/battery/live.py [N] [offset] [threads]
# Runs N fixed cases (scripts/battery/cases.json) against the live /api/search,
# top-3 title match. Prints pass rate, errors (HTTP/timeouts) and misses.
import json, re, sys, time, urllib.request, urllib.parse, concurrent.futures as cf, collections
N = int(sys.argv[1]) if len(sys.argv) > 1 else 100
OFF = int(sys.argv[2]) if len(sys.argv) > 2 else 0
TH = int(sys.argv[3]) if len(sys.argv) > 3 else 6
cases = json.load(open('scripts/battery/cases.json'))[OFF:OFF + N]
nz = lambda x: re.sub(r'[^\u0621-\u064A]', '', re.sub(r'[أإآ]', 'ا', x)).replace('ة', 'ه').replace('ى', 'ي')
def run(c):
    q, t, k = c
    u = 'https://islamic-library-bot.moharjb2.workers.dev/api/search?q=' + urllib.parse.quote(q)
    s0 = time.time()
    try:
        d = json.load(urllib.request.urlopen(urllib.request.Request(u, headers={'User-Agent': 'Mozilla/5.0'}), timeout=25))
    except Exception as e:
        return (q, t, k, 'ERR ' + str(e)[:40], time.time() - s0)
    t0 = nz(t)
    ok = any(t0[:20] in nz(i['title']) or (len(nz(i['title'])) > 8 and nz(i['title'])[:20] in t0) for i in d['items'][:3])
    return (q, t, k, ok, time.time() - s0)
with cf.ThreadPoolExecutor(TH) as ex: res = list(ex.map(run, cases))
ok = sum(1 for r in res if r[3] is True); err = [r for r in res if isinstance(r[3], str)]
lat = sorted(r[4] for r in res)
print('N', len(res), 'top3', ok, '%.1f%%' % (100 * ok / len(res)), 'ERR', len(err), 'p50 %.2f p95 %.2f' % (lat[len(lat)//2], lat[int(len(lat)*.95)-1]))
bk = collections.defaultdict(lambda: [0, 0])
for r in res: bk[r[2]][0] += 1; bk[r[2]][1] += r[3] is True
print({k: '%d/%d' % (v[1], v[0]) for k, v in bk.items()})
for r in res:
    if r[3] is not True: print(r[2], '|', r[0], '|', r[1], '|', r[3])
