# Text twin of every idx shard: one line per token "token<TAB>count<TAB>id,id,..."
# The Worker reads lines and parses only the posting lists a query needs.
import json, glob, os
n = tot = 0
for f in glob.glob('snapshot/idx/*.json'):
    d = json.load(open(f))
    s = '\n'.join(f'{t}\t{len(p)}\t' + ','.join(map(str, p)) for t, p in d.items() if '\t' not in t and '\n' not in t)
    open(f[:-5] + '.txt', 'w').write(s); n += 1; tot += len(s.encode())
print('idx txt files', n, 'MB', tot / 1e6)
