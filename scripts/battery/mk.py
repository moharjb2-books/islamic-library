# Fixed typo battery built from real catalog titles (seed 7). Writes
# scripts/battery/raw.json = [[query, title, kind], ...]
import json, random, re, glob
random.seed(7)
rows = []
for f in sorted(glob.glob('snapshot/rows/c*.json')):
    for r in json.load(open(f)):
        t = r[1]
        if t and 3 <= len(t.split()) <= 6 and re.fullmatch(r'[\u0621-\u064A ]+', t) and r[4] in ('pdf', 'docx', 'epub', 'doc'):
            rows.append(t)
rows = sorted(set(rows)); random.shuffle(rows)
SUBS = {'ض':'ظ','ظ':'ض','س':'ص','ص':'س','ث':'س','ت':'ط','ط':'ت','د':'ذ','ذ':'د','ك':'ق','ق':'ك','ح':'خ','خ':'ح','ع':'غ','غ':'ع','ز':'ذ'}
def typo(w, k):
    L = len(w)
    if k == 'miss' and L > 3: j = random.randrange(1, L); return w[:j] + w[j+1:]
    if k == 'swap' and L > 3: j = random.randrange(L-1); return w[:j] + w[j+1] + w[j] + w[j+2:]
    if k == 'extra': j = random.randrange(1, L); return w[:j] + w[j-1] + w[j:]
    if k == 'vow':
        idx = [m.start() for m in re.finditer('[اويى]', w[1:])]
        if idx:
            j = random.choice(idx) + 1; return w[:j] + random.choice([c for c in 'اوي' if c != w[j]]) + w[j+1:]
        return w[:L//2] + 'و' + w[L//2:]
    if k == 'sound':
        idx = [i for i, c in enumerate(w) if c in SUBS]
        if idx: j = random.choice(idx); return w[:j] + SUBS[w[j]] + w[j+1:]
    if k == 'hamza': return w.replace('أ','ا').replace('إ','ا').replace('ى','ي').replace('ة','ه')
    return w
kinds = ['miss']*4 + ['swap']*3 + ['extra']*2 + ['vow']*4 + ['sound']*3 + ['hamza']*2 + ['two']*3 + ['order']*2
cases = []
for t in rows[:420]:
    k = random.choice(kinds); ws = t.split()
    cand = [i for i, w in enumerate(ws) if len(w) >= 4] or list(range(len(ws)))
    if k == 'order':
        w2 = ws[::-1]; q = ' '.join(w2)
    elif k == 'two':
        q_ws = ws[:]
        for i in random.sample(cand, min(2, len(cand))): q_ws[i] = typo(q_ws[i], random.choice(['miss','swap','vow','sound']))
        q = ' '.join(q_ws)
    else:
        i = random.choice(cand); ws[i] = typo(ws[i], k); q = ' '.join(ws)
    if q != t or k == 'order': cases.append([q, t, k])
json.dump(cases, open('scripts/battery/raw.json', 'w'), ensure_ascii=False)
print(len(cases))
