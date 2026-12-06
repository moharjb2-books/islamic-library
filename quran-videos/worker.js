// quran-videos — private page: latest recitations from the two YouTube channels.
// Everything lives behind /v/<token>; any other path is a 404.
const TOKEN = "7a36cc6d4698e20e1cfecb66b9c425a0";
const CHANNELS = [
  { id: "UCFH42lJRu6-9cLCCv81WVkA", label: "المنشاوي" },
  { id: "UCk1_9SeUBtIuuG1XkE3t0PA", label: "الحصري" },
];
const MAX_ITEMS = 20;
const TTL = 600; // seconds; the video list is refreshed at most every 10 minutes
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const ROBOTS = { "x-robots-tag": "noindex, nofollow" };

const PAGE = "<!doctype html>\n<html lang=\"ar\" dir=\"rtl\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">\n<meta name=\"robots\" content=\"noindex, nofollow\">\n<meta name=\"theme-color\" content=\"#101413\">\n<title>تلاوات</title>\n<style>\n  :root { color-scheme: dark; --bg:#101413; --card:#182220; --line:#26332f; --ink:#f2f5f3; --ink2:#9db0a9; --accent:#5fd0a8; }\n  * { box-sizing: border-box; }\n  html, body { margin:0; padding:0; background:var(--bg); color:var(--ink); }\n  body { font-family: -apple-system, \"Segoe UI\", Roboto, \"Noto Naskh Arabic\", \"Noto Sans Arabic\", Tahoma, sans-serif; -webkit-text-size-adjust:100%; }\n  .wrap { max-width:720px; margin:0 auto; padding:18px 16px 40px; }\n  header h1 { font-size:22px; margin:6px 0 4px; font-weight:700; letter-spacing:0; }\n  header p { margin:0 0 16px; color:var(--ink2); font-size:14px; line-height:1.6; }\n  .frame { position:relative; width:100%; aspect-ratio:16/9; background:#000; border-radius:14px; overflow:hidden; box-shadow:0 10px 30px rgba(0,0,0,.35); }\n  .frame iframe { position:absolute; inset:0; width:100%; height:100%; border:0; }\n  .now { margin:10px 2px 0; font-size:13px; color:var(--ink2); }\n  .now b { color:var(--ink); font-weight:600; }\n  .hint { margin:12px 0 22px; font-size:12.5px; color:var(--ink2); line-height:1.7; border-right:3px solid var(--line); padding-right:10px; }\n  .list { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:10px; }\n  .item { display:flex; gap:12px; align-items:center; width:100%; text-align:right; background:var(--card); border:1px solid var(--line); border-radius:12px; padding:8px; color:inherit; font:inherit; cursor:pointer; }\n  .item:active { transform:scale(.995); }\n  .item[aria-current=\"true\"] { border-color:var(--accent); }\n  .thumb { width:96px; height:54px; border-radius:8px; object-fit:cover; flex:0 0 auto; background:#0b0f0e; display:block; }\n  .meta { min-width:0; }\n  .t { display:block; font-size:15px; font-weight:600; line-height:1.4; }\n  .s { display:block; margin-top:3px; font-size:12px; color:var(--ink2); }\n  footer { margin-top:26px; font-size:12px; color:var(--ink2); line-height:1.7; }\n  a { color:var(--accent); }\n  @media (min-width:768px) {\n    .wrap { padding:26px 24px 48px; }\n    header h1 { font-size:26px; }\n    .thumb { width:150px; height:84px; }\n    .t { font-size:16.5px; }\n  }\n</style>\n</head>\n<body>\n<div class=\"wrap\">\n  <header>\n    <h1>تلاوات</h1>\n    <p>دوس على أي تلاوة تشتغل هنا على طول، من غير تحميل على تليفونك.</p>\n  </header>\n\n  <div class=\"frame\"><iframe id=\"player\" src=\"\" title=\"المشغّل\" allow=\"encrypted-media; picture-in-picture; fullscreen\" allowfullscreen loading=\"lazy\"></iframe></div>\n  <p class=\"now\" id=\"now\"></p>\n  <p class=\"hint\">لو عايز توفر الباقة: من إعدادات المشغّل اختار الجودة 144p. الفيديو اللي ٣ دقايق يبقى ٣-٥ ميجا بدل ٢٥-٣٥ ميجا على 480p.</p>\n\n  <ul class=\"list\" id=\"list\"></ul>\n\n  <footer>التلاوات على قناتي يوتيوب. الصفحة دي فهرس ومشغّل بس.</footer>\n</div>\n\n<script>\n  // لإضافة فيديو جديد: ضيف سطر واحد هنا (id و title و channel و date) وأعد النشر.\n  var VIDEOS = __VIDEOS__;\n\n  var SHOW_THUMBS = true; // خلّيها false لو مش عايز صور من يوتيوب\n  var player = document.getElementById(\"player\");\n  var list = document.getElementById(\"list\");\n  var now = document.getElementById(\"now\");\n  var fmt = new Intl.DateTimeFormat(\"ar-EG\", { day: \"numeric\", month: \"long\" });\n\n  function play(id, scroll) {\n    player.src = \"https://www.youtube-nocookie.com/embed/\" + id + \"?autoplay=1&playsinline=1&rel=0&modestbranding=1\";\n    var v = VIDEOS.filter(function (x) { return x.id === id; })[0];\n    now.innerHTML = v ? \"بتتفرج على: <b>\" + v.title + \"</b> · \" + v.channel : \"\";\n    var items = list.querySelectorAll(\".item\");\n    for (var i = 0; i < items.length; i++) items[i].setAttribute(\"aria-current\", items[i].dataset.id === id ? \"true\" : \"false\");\n    try { history.replaceState(null, \"\", \"#\" + id); } catch (e) {}\n    if (scroll) window.scrollTo({ top: 0, behavior: \"smooth\" });\n  }\n\n  VIDEOS.forEach(function (v) {\n    var li = document.createElement(\"li\");\n    var b = document.createElement(\"button\");\n    b.className = \"item\"; b.type = \"button\"; b.dataset.id = v.id;\n    b.setAttribute(\"aria-current\", \"false\");\n    var html = \"\";\n    if (SHOW_THUMBS) html += '<img class=\"thumb\" alt=\"\" loading=\"lazy\" src=\"https://i.ytimg.com/vi/' + v.id + '/mqdefault.jpg\" onerror=\"this.style.display=\\'none\\'\">';\n    html += '<span class=\"meta\"><span class=\"t\">' + v.title + '</span><span class=\"s\">' + v.channel + \" · \" + fmt.format(new Date(v.date)) + \"</span></span>\";\n    b.innerHTML = html;\n    b.addEventListener(\"click\", function () { play(v.id, true); });\n    li.appendChild(b); list.appendChild(li);\n  });\n\n  var start = (location.hash || \"\").replace(\"#\", \"\");\n  if (!VIDEOS.some(function (v) { return v.id === start; })) start = VIDEOS[0].id;\n  play(start, false);\n</script>\n</body>\n</html>\n";

function decode(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

function parseFeed(xml, label) {
  const out = [];
  const re = /<entry>([\s\S]*?)<\/entry>/g;
  let m;
  while ((m = re.exec(xml))) {
    const e = m[1];
    const id = (e.match(/<yt:videoId>([^<]+)<\/yt:videoId>/) || [])[1];
    const raw = decode((e.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "");
    const pub = (e.match(/<published>([^<]+)<\/published>/) || [])[1] || "";
    if (!id) continue;
    if (/shorts/i.test(raw)) continue;                       // Shorts stay out
    const title = raw.split("|")[0].replace(/#\s*shorts?/ig, "").trim();
    if (!title) continue;
    out.push({ id: id.trim(), title: title, channel: label, date: pub.trim() });
  }
  return out;
}

async function getVideos(ctx) {
  const cache = caches.default;
  const key = new Request("https://quran-videos.internal/videos.json");
  const hit = await cache.match(key);
  if (hit) {
    try { return await hit.json(); } catch (e) {}
  }
  const all = [];
  await Promise.all(CHANNELS.map(async (c) => {
    try {
      const r = await fetch("https://www.youtube.com/feeds/videos.xml?channel_id=" + c.id, {
        headers: { "user-agent": UA, accept: "application/xml,text/xml,*/*" },
        cf: { cacheTtl: TTL },
      });
      if (!r.ok) return;
      all.push(...parseFeed(await r.text(), c.label));
    } catch (e) {}
  }));
  const list = all
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
    .slice(0, MAX_ITEMS);
  if (list.length) {
    const res = new Response(JSON.stringify(list), {
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "max-age=" + TTL },
    });
    ctx.waitUntil(cache.put(key, res.clone()));
  }
  return list;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "");
    if (path !== "/v/" + TOKEN) {
      return new Response("404 — الرابط غير صحيح", {
        status: 404,
        headers: { ...ROBOTS, "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    }
    let videos = [];
    try { videos = await getVideos(ctx); } catch (e) {}
    const data = JSON.stringify(videos).replace(/</g, "\\u003c");
    const html = PAGE.replace("__VIDEOS__", data);
    return new Response(html, {
      headers: {
        ...ROBOTS,
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=60",
        "referrer-policy": "strict-origin-when-cross-origin",
        "x-content-type-options": "nosniff",
      },
    });
  },
};
