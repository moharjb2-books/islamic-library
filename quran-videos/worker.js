// quran-videos — private recitations player served from Workers static assets.
// Everything lives behind /v/<token>/ ; any other path is a 404.
const TOKEN = "7a36cc6d4698e20e1cfecb66b9c425a0";
const BASE = "/v/" + TOKEN;
const ROBOTS = { "x-robots-tag": "noindex, nofollow" };

// Temporary one-file-at-a-time tunnel: the Telegram Web page posts bytes here,
// the build box pulls them back with curl. Token-gated, and cleared after each pull.
const INGEST = "dc7c53d4bafb71a9bb31783b52c0cb5d";
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
};

async function asset(env, origin, target) {
  return env.ASSETS.fetch(new Request(new URL(target, origin).toString()));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/u/" + INGEST) || url.pathname.startsWith("/d/" + INGEST)) {
      const H = { ...CORS, ...ROBOTS, "cache-control": "no-store" };
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: H });
      const key = url.searchParams.get("k");
      if (!key) return new Response("no key", { status: 400, headers: H });
      if (url.pathname.startsWith("/u/" + INGEST)) {
        if (request.method !== "POST") return new Response("method", { status: 405, headers: H });
        const i = url.searchParams.get("i") || "0";
        const body = await request.arrayBuffer();
        if (!body.byteLength) return new Response("empty", { status: 400, headers: H });
        await env.INBOX.put("f:" + key + ":" + i, body);
        return new Response(JSON.stringify({ ok: true, key, i: Number(i), bytes: body.byteLength }),
          { status: 200, headers: { ...H, "content-type": "application/json" } });
      }
      if (request.method === "DELETE") {
        const n = Number(url.searchParams.get("n") || "1");
        for (let i = 0; i < n; i++) await env.INBOX.delete("f:" + key + ":" + i);
        return new Response(JSON.stringify({ ok: true, deleted: n }), { status: 200, headers: { ...H, "content-type": "application/json" } });
      }
      const i = url.searchParams.get("i") || "0";
      const v = await env.INBOX.get("f:" + key + ":" + i, "arrayBuffer");
      if (!v) return new Response("gone", { status: 404, headers: H });
      return new Response(v, { status: 200, headers: { ...H, "content-type": "application/octet-stream", "content-length": String(v.byteLength) } });
    }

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
