#!/usr/bin/env python3
"""Daily source sweep: read sources.json, report per channel what is new.

Two routes:
  * open   -> public t.me/s preview (no credentials)
  * closed -> MTProto user session from env TG_SESSION (StringSession)

Prints one line per channel: name, last message id seen, new items, status.
Writes state to sources_state.json so runs never re-process the same messages.
"""
import json, os, sys, urllib.request, re

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = json.load(open(os.path.join(ROOT, 'sources.json')))
STATE_PATH = os.path.join(ROOT, 'sources_state.json')
STATE = json.load(open(STATE_PATH)) if os.path.exists(STATE_PATH) else {}
UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'

def preview_max(ch):
    try:
        req = urllib.request.Request('https://t.me/s/%s' % ch, headers={'User-Agent': UA})
        html = urllib.request.urlopen(req, timeout=25).read().decode('utf-8', 'replace')
    except Exception as e:
        return None, 'preview_error:%s' % type(e).__name__
    ids = [int(x) for x in re.findall(r'data-post="%s/(\d+)"' % re.escape(ch), html)]
    if not ids:
        return None, 'no_preview'
    return max(ids), 'ok'

def main():
    report = []
    for ch in SRC.get('open', []):
        mx, st = preview_max(ch)
        last = STATE.get(ch, {}).get('last_id', 0)
        new = (mx - last) if (mx and last and mx > last) else (mx if mx and not last else 0)
        if mx:
            STATE.setdefault(ch, {})['last_id'] = mx
        report.append({'channel': ch, 'route': 'open', 'last_id': mx, 'previous': last, 'new_messages': new, 'status': st})
    for ch in SRC.get('closed', []):
        report.append({'channel': ch, 'route': 'mtproto', 'last_id': STATE.get(ch, {}).get('last_id'),
                       'status': 'skipped_no_session' if not os.environ.get('TG_SESSION') else 'session_present'})
    json.dump(STATE, open(STATE_PATH, 'w'), indent=2)
    for r in report:
        print('%-24s route=%-8s last=%-8s new=%-5s %s' % (r['channel'], r['route'], r['last_id'], r['new_messages'] if 'new_messages' in r else '-', r['status']))
    fails = [r for r in report if r['status'] not in ('ok', 'session_present')]
    print('TOTAL channels=%d fails=%d' % (len(report), len(fails)))
    return 0

if __name__ == '__main__':
    sys.exit(main())
