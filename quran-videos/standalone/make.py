#!/usr/bin/env python3
"""Build self-contained offline pages for recitations.

Each video becomes its own single .html file with the video embedded as a
base64 data URI, plus an index.html that links them. No network, no CDN.

Usage:
  python3 make.py --out /downloads/tilawat \
      --video "/path/a.mp4|سورة البقرة (285)|المنشاوي"
"""
import argparse, base64, os, re, subprocess, tempfile

PAGE = """<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#101413">
<title>__TITLE__</title>
<style>
  :root { color-scheme: dark; --bg:#101413; --card:#182220; --line:#26332f; --ink:#f2f5f3; --ink2:#9db0a9; --accent:#5fd0a8; }
  * { box-sizing: border-box; }
  html, body { margin:0; padding:0; background:var(--bg); color:var(--ink); }
  body { font-family: -apple-system, "Segoe UI", Roboto, "Noto Naskh Arabic", "Noto Sans Arabic", Tahoma, sans-serif; -webkit-text-size-adjust:100%; }
  .wrap { max-width:640px; margin:0 auto; padding:16px 14px 28px; }
  h1 { font-size:21px; margin:4px 0 2px; font-weight:700; }
  .sub { margin:0 0 14px; font-size:13.5px; color:var(--ink2); }
  .frame { position:relative; background:#000; border-radius:14px; overflow:hidden; box-shadow:0 10px 30px rgba(0,0,0,.35); }
  video { display:block; width:100%; height:auto; background:#000; }
  .play { position:absolute; inset:0; margin:auto; width:74px; height:74px; border-radius:50%; border:0; cursor:pointer;
          background:rgba(95,208,168,.92); color:#08110e; font-size:30px; display:flex; align-items:center; justify-content:center;
          box-shadow:0 8px 24px rgba(0,0,0,.45); transition:opacity .15s ease; }
  .play.hide { opacity:0; pointer-events:none; }
  .note { margin:14px 2px 0; font-size:12.5px; color:var(--ink2); line-height:1.7; border-right:3px solid var(--line); padding-right:10px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>__TITLE__</h1>
  <p class="sub">__SUB__</p>
  <div class="frame">
    <video id="v" playsinline webkit-playsinline preload="auto" controls>
      <source src="data:video/mp4;base64,__B64__" type="video/mp4">
    </video>
    <button id="play" class="play" type="button" aria-label="تشغيل">▶</button>
  </div>
  <p class="note">الفيديو جوه الملف نفسه، فبيشتغل من غير نت.</p>
</div>
<script>
  var v = document.getElementById('v'), b = document.getElementById('play');
  b.addEventListener('click', function () { var p = v.play(); if (p && p.catch) p.catch(function(){}); });
  v.addEventListener('play', function () { b.classList.add('hide'); });
  v.addEventListener('ended', function () { b.classList.remove('hide'); });
</script>
</body>
</html>
"""

INDEX = """<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#101413">
<title>تلاوات — ملفات مستقلة</title>
<style>
  :root { color-scheme: dark; --bg:#101413; --card:#182220; --line:#26332f; --ink:#f2f5f3; --ink2:#9db0a9; --accent:#5fd0a8; }
  * { box-sizing: border-box; }
  html, body { margin:0; padding:0; background:var(--bg); color:var(--ink); }
  body { font-family: -apple-system, "Segoe UI", Roboto, "Noto Naskh Arabic", Tahoma, sans-serif; -webkit-text-size-adjust:100%; }
  .wrap { max-width:640px; margin:0 auto; padding:16px 14px 28px; }
  h1 { font-size:21px; margin:4px 0 6px; font-weight:700; }
  p.lead { margin:0 0 16px; font-size:13px; color:var(--ink2); line-height:1.7; }
  ul { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:10px; }
  a.item { display:flex; gap:12px; align-items:center; text-decoration:none; color:inherit;
           background:var(--card); border:1px solid var(--line); border-radius:12px; padding:8px; }
  .thumb { width:96px; height:54px; border-radius:8px; flex:0 0 auto; display:flex; align-items:center; justify-content:center;
           color:var(--accent); font-size:15px; background:linear-gradient(135deg,#1b2a26,#22362f); }
  .t { display:block; font-size:15px; font-weight:600; line-height:1.4; }
  .s { display:block; margin-top:3px; font-size:12px; color:var(--ink2); }
</style>
</head>
<body>
<div class="wrap">
  <h1>تلاوات — ملفات مستقلة</h1>
  <p class="lead">كل تلاوة في ملف لوحدها، والفيديو جوه الملف. بتشتغل من غير نت.</p>
  <ul>__ITEMS__</ul>
</div>
</body>
</html>
"""

def slug(s):
    s = re.sub(r"[^\w\u0600-\u06FF]+", "-", s).strip("-")
    return s or "video"

def probe(path):
    out = subprocess.run(["ffprobe","-v","error","-show_entries","format=duration","-of","csv=p=0",path],
                         capture_output=True, text=True).stdout.strip()
    return float(out) if out else 0.0

def encode(src, dst, height=240, crf=28, abr="96k"):
    subprocess.run(["ffmpeg","-v","error","-y","-i",src,
                    "-vf", "scale=-2:%d:flags=lanczos" % height,
                    "-c:v","libx264","-profile:v","main","-level","3.0","-pix_fmt","yuv420p",
                    "-crf",str(crf),"-preset","slow","-maxrate","240k","-bufsize","480k",
                    "-c:a","aac","-b:a",abr,"-ac","2","-movflags","+faststart", dst], check=True)

def human(n):
    return ("%.2f ميجا" % (n/1048576)) if n >= 1048576 else ("%d كيلو" % round(n/1024))

def fmt_dur(sec):
    m, s = divmod(int(round(sec)), 60)
    return "%d:%02d" % (m, s)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--video", action="append", default=[], help="path|title|reciter")
    ap.add_argument("--keep-mp4", action="store_true")
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    items, rows = [], []
    for spec in a.video:
        parts = spec.split("|")
        src, title = parts[0], parts[1] if len(parts) > 1 else os.path.basename(parts[0])
        reciter = parts[2] if len(parts) > 2 else ""
        with tempfile.TemporaryDirectory() as td:
            mp4 = os.path.join(td, "v.mp4")
            encode(src, mp4)
            dur = probe(mp4); size = os.path.getsize(mp4)
            b64 = base64.b64encode(open(mp4, "rb").read()).decode()
            name = slug(title) + ".html"
            sub = " · ".join(x for x in (reciter, fmt_dur(dur), human(size)) if x)
            html = PAGE.replace("__TITLE__", title).replace("__SUB__", sub).replace("__B64__", b64)
            open(os.path.join(a.out, name), "w", encoding="utf-8").write(html)
            if a.keep_mp4:
                subprocess.run(["cp", mp4, os.path.join(a.out, slug(title) + ".mp4")], check=True)
            total = os.path.getsize(os.path.join(a.out, name))
            items.append({"file": name, "title": title, "reciter": reciter, "dur": fmt_dur(dur), "size": human(total)})
            print("%s\t%d bytes\t%s" % (name, total, human(total)))
    for it in items:
        rows.append(
            '<li><a class="item" href="%s"><span class="thumb" aria-hidden="true">▶</span>'
            '<span><span class="t">%s</span>'
            '<span class="s">%s</span></span></a></li>' % (
                it["file"], it["title"], " · ".join(x for x in (it["reciter"], it["dur"], it["size"]) if x)))
    idx = os.path.join(a.out, "index.html")
    open(idx, "w", encoding="utf-8").write(INDEX.replace("__ITEMS__", "\n    ".join(rows)))
    print("index.html\t%d bytes" % os.path.getsize(idx))

if __name__ == "__main__":
    main()
