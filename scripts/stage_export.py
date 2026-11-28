#!/usr/bin/env python3
"""Stage a Telegram Desktop export: stage_export.py <result.json> <channel_username>
Writes scripts/staged/staged_<channel>.f.json (non-Sunni titles dropped)."""
import json,re,sys,os,subprocess
src,ch=sys.argv[1],sys.argv[2]
d=json.load(open(src))
def flat(t):
    if isinstance(t,str): return t
    return ''.join(x if isinstance(x,str) else x.get('text','') for x in (t or []))
w=open(os.path.join(os.path.dirname(os.path.abspath(__file__)),'..','worker','worker.js')).read()
R=re.compile(re.search(r'^const NON_SUNNI_RE = /(.*)/[a-z]*;',w,re.M).group(1))
items=[];drop=0
for m in d['messages']:
    fn=m.get('file_name')
    if not fn or not re.search(r'\.(pdf|docx?|epub|rar|zip|txt|mp3|m4a|wav|ogg|mobi|djvu)$',fn,re.I): continue
    cap=flat(m.get('text')).strip()
    t=re.search(r'كتاب\s*:\s*([^\n]+)',cap)
    if t: title=t.group(1).strip()
    elif cap and len(cap)<200 and '\n' not in cap: title=cap
    else: title=re.sub(r'\.[A-Za-z0-9]{1,5}$','',fn).replace('_',' ').strip()
    if re.match(r'\s*رابط\s*:',title) or re.fullmatch(r'[A-Za-z]*_?\d{3,}',title) or re.fullmatch(r'[A-Za-z]+\d+',title):
        t2=re.sub(r'\.[A-Za-z0-9]{1,5}$','',fn)
        t2=re.sub(r'^(?:\d+_)*[A-Za-z]+\d+_','',t2)
        t2=re.sub(r'_?PDF$','',t2,flags=re.I).replace('_',' ').strip()
        if len(t2)>=3: title=t2
    title=re.sub(r'^[A-Za-z]{2,}\d{3,}\s+','',title)
    title=re.sub(r'\s+(PDF|WORD|DOCX?)$','',title,flags=re.I).strip() or title
    title=title[:300]
    if R.search(title+' '+fn) or re.search(r'هاردسك|Telegram\s*$',title): drop+=1; continue
    items.append({'message_id':m['id'],'title':title,'file_name':fn,'ext':fn.rsplit('.',1)[-1].lower(),'size_bytes':m.get('file_size') or 0})
out=os.path.join(os.path.dirname(os.path.abspath(__file__)),'staged',f'staged_{ch}.f.json')
json.dump({'channel':ch,'bot_member':False,'items':items},open(out,'w'),ensure_ascii=False)
print(len(items),'kept',drop,'dropped',out)
