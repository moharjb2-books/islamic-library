// quran-videos — private recitations player served from Workers static assets.
// Everything lives behind /v/<token>/ ; any other path is a 404.
const TOKEN = "7a36cc6d4698e20e1cfecb66b9c425a0";
const BASE = "/v/" + TOKEN;
const ROBOTS = { "x-robots-tag": "noindex, nofollow" };

async function asset(env, origin, target) {
  return env.ASSETS.fetch(new Request(new URL(target, origin).toString()));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === BASE) {
      return new Response(null, { status: 302, headers: { ...ROBOTS, location: BASE + "/", "cache-control": "no-store" } });
    }

    if (!url.pathname.startsWith(BASE + "/")) {
      return new Response("404 — الرابط غير صحيح", {
        status: 404,
        headers: { ...ROBOTS, "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    }

    const rel = url.pathname.slice(BASE.length);
    const target = (rel === "/" || rel === "") ? "/" : rel;
    const res = await asset(env, url.origin, target);
    if (!res.ok) {
      return new Response(res.body, { status: res.status, headers: new Headers(res.headers) });
    }

    const headers = new Headers(res.headers);
    for (const k of Object.keys(ROBOTS)) headers.set(k, ROBOTS[k]);

    // Media must stream inline in mobile browsers and in-app webviews, never download.
    if (/\.(m4a|mp4|opus|ogg|mp3|m4b)$/i.test(target)) {
      headers.set("content-disposition", "inline");
      headers.set("accept-ranges", "bytes");
      if (/\.m4a$/i.test(target)) headers.set("content-type", "audio/mp4");
      else if (/\.(opus|ogg)$/i.test(target)) headers.set("content-type", "audio/ogg");
      else if (/\.mp3$/i.test(target)) headers.set("content-type", "audio/mpeg");
    }

    // Range support for media, so seeking and streaming work in every player.
    const range = request.headers.get("Range");
    if (range && (request.method === "GET" || request.method === "HEAD")) {
      const buf = await res.arrayBuffer();
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (m) {
        const size = buf.byteLength;
        let start = m[1] === "" ? size - Number(m[2]) : Number(m[1]);
        let end = m[1] === "" || m[2] === "" ? size - 1 : Number(m[2]);
        start = Math.max(0, Math.min(start, size - 1));
        end = Math.max(start, Math.min(end, size - 1));
        const chunk = buf.slice(start, end + 1);
        headers.set("content-range", `bytes ${start}-${end}/${size}`);
        headers.set("content-length", String(chunk.byteLength));
        headers.set("accept-ranges", "bytes");
        return new Response(request.method === "HEAD" ? null : chunk, { status: 206, headers });
      }
    }
    if (target.endsWith(".mp4") || target.endsWith(".jpg")) headers.set("accept-ranges", "bytes");
    return new Response(request.method === "HEAD" ? null : res.body, { status: res.status, headers });
  },
};
