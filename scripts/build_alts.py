# Build-time typo-correction table (zero runtime edit-distance work).
# For every Arabic index token w (count >= MINN, len >= 4) generate its likely
# single typos: deletions, adjacent transpositions, vowel-letter drops/inserts/
# swaps and sound-alike substitutions. typo -> best real words by count.
# Output snapshot/alt/<key>.json = {typo: [[word, count], ...]}; key = first 3
# chars of the typo (5 for words starting with "ال"). The worker looks the
# query word up directly. Typos that are real index tokens themselves are only
# kept when the target is >= 20x more frequent.
import json, glob, os, re, collections, sys
OUT = 'snapshot'
MINN = 3
INSN = 30
cnt = {}
for f in glob.glob(f'{OUT}/idx/*.json'):
    for t, p in json.load(open(f)).items():
        cnt[t] = cnt.get(t, 0) + len(p)
ar = {t: n for t, n in cnt.items() if re.fullmatch(r'[\u0621-\u064a]{3,20}', t)}
SUB = {'ض':'ظ','ظ':'ض','س':'صث','ص':'س','ث':'س','ت':'ط','ط':'ت','د':'ذ','ذ':'دز','ز':'ذ','ك':'ق','ق':'ك','ا':'أإ','أ':'ا','إ':'ا','ي':'ى','ى':'ي','ه':'ة','ة':'ه','ح':'هخ','خ':'ح','ع':'غ','غ':'ع','و':'ؤ','ؤ':'و'}
VOW = 'اويه'
def variants(w, n):
    s = set()
    L = len(w)
    for i in range(L):
        s.add(w[:i] + w[i+1:])                       # deletion
        for c in SUB.get(w[i], ''):
            s.add(w[:i] + c + w[i+1:])               # sound-alike
        for c in VOW:
            if c != w[i]: s.add(w[:i] + c + w[i+1:])  # vowel swap
    for i in range(L - 1):
        if w[i] != w[i+1]:
            s.add(w[:i] + w[i+1] + w[i] + w[i+2:])    # transposition
    if n >= INSN:
        for i in range(1, L + 1):
            for c in VOW:
                s.add(w[:i] + c + w[i:])             # extra vowel letter
            if i < L: s.add(w[:i] + w[i-1] + w[i:])  # doubled letter
    s.discard(w)
    return {v for v in s if len(v) >= 3}
tab = collections.defaultdict(list)
for w, n in ar.items():
    if len(w) < 4 or n < MINN: continue
    for v in variants(w, n):
        tab[v].append((n, w))
out = {}
for v, lst in tab.items():
    lst.sort(reverse=True)
    top = lst[0][0]
    if v in ar and ar[v] * 1.5 > top: continue
    out[v] = [[w, n] for n, w in lst[:3]]
print('tokens', len(ar), 'typos', len(out))
def base(t): return 4 if t.startswith('ال') else 3
SPLIT = set()
LIM = 40000
def put(group, n):
    # group: {typo: val}; split any prefix whose file would exceed LIM
    buckets = collections.defaultdict(dict)
    for t, v in group.items(): buckets[t[:n]][t] = v
    for k, d in buckets.items():
        s_ = json.dumps(d, ensure_ascii=False, separators=(',', ':'))
        if len(s_.encode()) > LIM and n < 9 and any(len(t) > n for t in d):
            SPLIT.add(k)
            short = {t: v for t, v in d.items() if len(t) <= n}
            if short:
                open(f'{OUT}/alt/{k}.json', 'w').write(json.dumps(short, ensure_ascii=False, separators=(',', ':')))
                sizes.append(1)
            put({t: v for t, v in d.items() if len(t) > n}, n + 1)
        else:
            open(f'{OUT}/alt/{k}.json', 'w').write(s_)
            sizes.append(len(s_.encode()))
os.makedirs(f'{OUT}/alt', exist_ok=True)
for f in glob.glob(f'{OUT}/alt/*.json'): os.remove(f)
sizes = []
g3 = {t: v for t, v in out.items() if not t.startswith('ال')}
g5 = {t: v for t, v in out.items() if t.startswith('ال')}
put(g3, 3); put(g5, 4)
sizes.sort()
print('files', len(sizes), 'total MB', sum(sizes)/1e6, 'p50', sizes[len(sizes)//2], 'p95', sizes[int(len(sizes)*.95)], 'max', sizes[-1], 'split', len(SPLIT))
json.dump(sorted(SPLIT), open(f'{OUT}/alt_split.json', 'w'), ensure_ascii=False, separators=(',', ':'))
