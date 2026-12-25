#!/usr/bin/env python3
"""Build a full lesson series: streaming page, m3u, podcast RSS, optional offline HTML."""
import argparse, base64, json, os, re, subprocess, sys

def slug(s):
    s = re.sub(r"[^\w\u0600-\u06FF]+", "-", s).strip("-")
    return s[:60] or "lesson"

def probe(path):
    out = subprocess.run(["ffprobe","-v","error","-show_entries","format=duration","-of","csv=p=0",path],
                         capture_output=True, text=True).stdout.strip()
    try: return float(out)
    except ValueError: return 0.0

def fmt(sec):
    m, s = divmod(int(round(sec)), 60); h, m = divmod(m, 60)
    return "%d:%02d:%02d" % (h, m, s) if h else "%d:%02d" % (m, s)

def human(n):
    return "%.2f MB" % (n/1048576) if n >= 1048576 else "%d KB" % round(n/1024)

def encode(src, dst, bitrate):
    if dst.endswith(".m4a"):
        subprocess.run(["ffmpeg","-v","error","-y","-i",src,"-vn","-ac","1","-c:a","aac",
                        "-b:a",bitrate,"-movflags","+faststart","-map_metadata","-1","-f","mp4",dst], check=True)
        return
    if src.lower().endswith((".opus", ".ogg")):
        import shutil; shutil.copyfile(src, dst); return
    subprocess.run(["ffmpeg","-v","error","-y","-i",src,"-ac","1","-c:a","libopus",
                    "-b:a",bitrate,"-application","voip","-compression_level","0","-map_metadata","-1",dst], check=True)

PLAYER = """<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#101413"><meta name="robots" content="noindex, nofollow">
<title>__TITLE__</title><style>
:root{color-scheme:dark;--bg:#101413;--card:#182220;--line:#26332f;--ink:#f2f5f3;--ink2:#9db0a9;--accent:#5fd0a8}
*{box-sizing:border-box}html,body{margin:0;padding:0;background:var(--bg);color:var(--ink)}
body{font-family:-apple-system,"Segoe UI",Roboto,"Noto Naskh Arabic",Tahoma,sans-serif;-webkit-text-size-adjust:100%}
.wrap{max-width:720px;margin:0 auto;padding:16px 14px 34px}
h1{font-size:21px;margin:6px 0 4px;font-weight:700}p.lead{margin:0 0 12px;color:var(--ink2);font-size:13px;line-height:1.6}
audio{width:100%;display:block;margin:6px 0 10px}
.now{font-size:13px;color:var(--ink2);min-height:18px;margin:0 2px 8px}.now b{color:var(--ink)}
ul{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
button.item{display:flex;gap:10px;align-items:center;width:100%;text-align:right;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:9px 10px;color:inherit;font:inherit;cursor:pointer}
button.item[aria-current="true"]{border-color:var(--accent)}
.n{flex:0 0 34px;height:34px;border-radius:9px;display:flex;align-items:center;justify-content:center;color:var(--accent);font-size:13px;background:linear-gradient(135deg,#1b2a26,#22362f)}
.t{display:block;font-size:14.5px;font-weight:600;line-height:1.4}.s{display:block;margin-top:2px;font-size:11.5px;color:var(--ink2)}
footer{margin-top:20px;font-size:12px;color:var(--ink2);line-height:1.7}
</style></head><body><div class="wrap">
<h1>__TITLE__</h1><p class="lead">__LEAD__</p>
<audio id="a" controls preload="none"></audio><p class="now" id="now">اختار درس من القايمة.</p>
<ul id="list"></ul>
<footer>__FOOT__</footer></div><script>
var BASE="__BASE__";var LESSONS=__DATA__;
var a=document.getElementById("a"),list=document.getElementById("list"),now=document.getElementById("now");
function play(it,btn){a.src=BASE+it.file;a.load();var p=a.play();if(p&&p.catch)p.catch(function(){});
now.innerHTML="بتسمع: <b>"+it.title+"</b>";var b=list.querySelectorAll(".item");
for(var i=0;i<b.length;i++)b[i].setAttribute("aria-current",b[i]===btn?"true":"false");}
LESSONS.forEach(function(it){var li=document.createElement("li");var b=document.createElement("button");
b.className="item";b.type="button";b.setAttribute("aria-current","false");
b.innerHTML='<span class="n">'+it.n+'</span><span><span class="t">'+it.title+'</span><span class="s">'+it.sub+'</span></span>';
b.addEventListener("click",function(){play(it,b)});li.appendChild(b);list.appendChild(li);});
</script></body></html>"""

EMBED_JS = """
document.querySelectorAll(".item").forEach(function(b){b.addEventListener("click",function(){
a.src="data:__MIME__;base64,"+b.dataset.b64;a.load();var p=a.play();if(p&&p.catch)p.catch(function(){});
now.innerHTML="بتسمع: <b>"+b.dataset.title+"</b>";});});
</script></body>"""

MIME = ["audio/ogg"]

def embedded_page(template, title, lessons, out_dir):
    rows = []
    for l in lessons:
        b64 = base64.b64encode(open(os.path.join(out_dir, l["file"]), "rb").read()).decode()
        rows.append('<li><button class="item" data-b64="%s" data-title="%s"><span class="n">%s</span>'
                    '<span><span class="t">%s</span><span class="s">%s</span></span></button></li>'
                    % (b64, l["title"], l["n"], l["title"], l["sub"]))
    page = template.replace("__MIME__", MIME[0]).replace("__TITLE__", title).replace("__BASE__", "").replace("__DATA__", "[]")
    page = page.replace('<ul id="list"></ul>', '<ul id="list">' + "".join(rows) + "</ul>")
    page = page.replace("</script></body>", EMBED_JS)
    return page.replace("__MIME__", MIME[0])

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--title", default="سلسلة دروس")
    ap.add_argument("--author", default="")
    ap.add_argument("--base", default="")
    ap.add_argument("--bitrate", default="16k")
    ap.add_argument("--single")
    ap.add_argument("--split", type=int, default=0)
    ap.add_argument("--zip", dest="zip_out")
    ap.add_argument("--map")
    ap.add_argument("--fmt", default="opus", choices=["opus","m4a"])
    ap.add_argument("--limit", type=int, default=0)
    a = ap.parse_args()

    files = sorted(f for f in os.listdir(a.src) if f.lower().endswith((".mp3",".m4a",".aac",".wav",".ogg",".opus",".mp4")))
    if a.limit: files = files[:a.limit]
    if not files: sys.exit("no source files in " + a.src)

    idmap = {}
    if a.map:
        for line in open(a.map, encoding="utf-8"):
            c = line.rstrip("\n").split("\t")
            if len(c) >= 3 and c[2].strip():
                idmap[c[2].strip()] = (c[0].strip(), c[1].strip())

    audio_dir = os.path.join(a.out, "audio"); os.makedirs(audio_dir, exist_ok=True)
    lessons, total, total_src = [], 0, 0
    for i, f in enumerate(files, 1):
        src = os.path.join(a.src, f)
        stem = os.path.splitext(f)[0]
        hit = next((v for k, v in idmap.items() if k and k in f), None)
        if hit:
            num, title = hit
        else:
            m = re.match(r"(\d+)[-_ ]?(.*)$", stem)
            num, rest = (m.group(1), m.group(2)) if m else (str(i), stem)
            title = rest.replace("-", " ").strip() or ("الدرس " + num)
        ext = ".m4a" if a.fmt == "m4a" else ".opus"
        dst = os.path.join(audio_dir, "%03d%s" % (int(num), ext))
        if not os.path.exists(dst):
            encode(src, dst, a.bitrate)
        dur = probe(dst); size = os.path.getsize(dst); total += size; total_src += os.path.getsize(src)
        lessons.append({"n": num, "title": title, "file": "audio/" + os.path.basename(dst),
                        "sub": " · ".join(x for x in (a.author, fmt(dur)) if x), "dur": dur, "size": size})
    print("lessons: %d  audio total: %s  (source %s)" % (len(lessons), human(total), human(total_src)))
    print("average per lesson: %s" % human(total/len(lessons)))

    data = json.dumps([{k: l[k] for k in ("n","title","file","sub")} for l in lessons], ensure_ascii=False)
    html = (PLAYER.replace("__TITLE__", a.title).replace("__BASE__", a.base).replace("__DATA__", data)
            .replace("__LEAD__", "%d درس · اضغط على أي درس يشتغل على طول، من غير تحميل." % len(lessons))
            .replace("__FOOT__", ((a.author + " · ") if a.author else "") + "الصفحة مشغّل بس."))
    open(os.path.join(a.out, "index.html"), "w", encoding="utf-8").write(html)
    print("index.html %s" % human(os.path.getsize(os.path.join(a.out, "index.html"))))

    with open(os.path.join(a.out, "playlist.m3u"), "w", encoding="utf-8") as fh:
        fh.write("#EXTM3U\n")
        for l in lessons:
            fh.write("#EXTINF:%d,%s\n%s%s\n" % (int(l["dur"]), l["title"], a.base, l["file"]))

    items = "".join(
        '<item><title>%s</title><guid isPermaLink="false">%s</guid>'
        '<enclosure url="%s%s" type="audio/ogg" length="%d"/>'
        '<itunes:duration>%d</itunes:duration></item>'
        % (l["title"], l["file"], a.base, l["file"], l["size"], int(l["dur"])) for l in lessons)
    feed = ('<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" '
            'xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>'
            '<title>%s</title><link>%s</link><description>%s</description>'
            '<itunes:author>%s</itunes:author>%s</channel></rss>' % (a.title, a.base, a.title, a.author, items))
    open(os.path.join(a.out, "feed.xml"), "w", encoding="utf-8").write(feed)
    print("playlist.m3u + feed.xml written")

    MIME[0] = "audio/mp4" if a.fmt == "m4a" else "audio/ogg"
    if a.single:
        open(a.single, "w", encoding="utf-8").write(embedded_page(PLAYER, a.title, lessons, a.out))
        print("single %s %s" % (a.single, human(os.path.getsize(a.single))))

    if a.zip_out:
        import zipfile
        with zipfile.ZipFile(a.zip_out, "w", zipfile.ZIP_STORED) as z:
            for l in lessons:
                z.write(os.path.join(a.out, l["file"]), l["file"])
            z.writestr("playlist.m3u", open(os.path.join(a.out, "playlist.m3u"), encoding="utf-8").read())
        print("zip %s %s" % (a.zip_out, human(os.path.getsize(a.zip_out))))

    if a.split:
        n = a.split
        for start in range(0, len(lessons), n):
            part = os.path.join(a.out, "part-%02d.html" % (start//n + 1))
            open(part, "w", encoding="utf-8").write(embedded_page(PLAYER, a.title, lessons[start:start+n], a.out))
            print("part %s %s" % (os.path.basename(part), human(os.path.getsize(part))))
        parts = sorted(f for f in os.listdir(a.out) if re.match(r"part-\d+\.html$", f))
        rows = []
        for i, part in enumerate(parts):
            chunk = lessons[i*n:(i+1)*n]
            rng = "%s – %s" % (chunk[0]["n"], chunk[-1]["n"]) if chunk else ""
            rows.append('<li><a class="item" href="%s"><span class="n">%d</span><span><span class="t">'
                        'الدروس %s</span><span class="s">%d درس · %s</span></span></a></li>'
                        % (part, i+1, rng, len(chunk), human(os.path.getsize(os.path.join(a.out, part)))))
        idx = ("<!doctype html><html lang=\"ar\" dir=\"rtl\"><head><meta charset=\"utf-8\">"
               "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">"
               "<meta name=\"theme-color\" content=\"#101413\"><title>" + a.title + "</title><style>"
               ":root{color-scheme:dark;--bg:#101413;--card:#182220;--line:#26332f;--ink:#f2f5f3;--ink2:#9db0a9;--accent:#5fd0a8}"
               "*{box-sizing:border-box}html,body{margin:0;background:var(--bg);color:var(--ink)}"
               "body{font-family:-apple-system,\"Segoe UI\",Roboto,\"Noto Naskh Arabic\",Tahoma,sans-serif}"
               ".wrap{max-width:720px;margin:0 auto;padding:16px 14px 34px}h1{font-size:21px;margin:6px 0 8px}"
               "p.lead{margin:0 0 14px;color:var(--ink2);font-size:13px;line-height:1.6}"
               "ul{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}"
               "a.item{display:flex;gap:10px;align-items:center;text-decoration:none;color:inherit;background:var(--card);"
               "border:1px solid var(--line);border-radius:12px;padding:10px}"
               ".n{flex:0 0 34px;height:34px;border-radius:9px;display:flex;align-items:center;justify-content:center;"
               "color:var(--accent);font-size:13px;background:linear-gradient(135deg,#1b2a26,#22362f)}"
               ".t{display:block;font-size:14.5px;font-weight:600}.s{display:block;margin-top:2px;font-size:11.5px;color:var(--ink2)}"
               "</style></head><body><div class=\"wrap\"><h1>" + a.title + "</h1>"
               "<p class=\"lead\">نسخة أوفلاين: " + str(len(parts)) + " ملف، كل ملف " + str(n) +
               " دروس. افتح أي ملف — الصوت جواه وبيشتغل من غير نت.</p><ul>" + "".join(rows) + "</ul></div></body></html>")
        open(os.path.join(a.out, "offline-index.html"), "w", encoding="utf-8").write(idx)
        print("offline-index.html %s" % human(os.path.getsize(os.path.join(a.out, "offline-index.html"))))

if __name__ == "__main__":
    main()
