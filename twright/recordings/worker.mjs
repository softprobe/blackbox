const limit = 24 * 1024 * 1024;
const headers = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'",
};
const reply = (status, extra = {}, body = null) => new Response(body, { status, headers: { ...headers, ...extra } });
async function digest(bytes) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, '0')).join('');
}

function media(bytes, range, head) {
  const size = bytes.byteLength;
  const meta = { 'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes' };
  if (!range) return reply(200, { ...meta, 'Content-Length': String(size) }, head ? null : bytes);
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  const start = match?.[1] ? Number(match[1]) : Math.max(0, size - Number(match?.[2]));
  const end = match?.[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (!match || start > end) return reply(416, { 'Content-Range': 'bytes */' + size });
  return reply(
    206,
    { ...meta, 'Content-Range': 'bytes ' + start + '-' + end + '/' + size, 'Content-Length': String(end - start + 1) },
    head ? null : bytes.slice(start, end + 1),
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = /^\/watch\/([a-f0-9]{64})(\.webm)?$/.exec(url.pathname);
    if (url.protocol !== 'https:' || !path || url.search) return reply(404);
    const key = path[1];
    const auth = request.headers.get('Authorization') ?? '';
    const hash = await digest(new TextEncoder().encode(auth));
    if (request.method === 'PUT' && path[2]) {
      if (!auth.startsWith('Bearer ') || hash !== env.PUBLISHER_HASH) return reply(403);
      const size = Number(request.headers.get('Content-Length'));
      if (!size || size > limit || request.headers.get('Content-Type') !== 'video/webm') return reply(413);
      const data = await request.arrayBuffer();
      if (
        size !== data.byteLength ||
        size < 256 ||
        new DataView(data).getUint32(0) !== 0x1a45dfa3 ||
        (await digest(data)) !== key
      )
        return reply(400);
      await env.RECORDINGS.put(key, data, { expirationTtl: 7 * 86400 });
      return reply(201);
    }
    if (!['GET', 'HEAD'].includes(request.method)) return reply(405);
    if (!auth.startsWith('Basic ') || !JSON.parse(env.VIEWER_HASHES).includes(hash))
      return reply(401, { 'WWW-Authenticate': 'Basic realm="Twright recordings"' });
    const data = await env.RECORDINGS.get(key, 'arrayBuffer');
    if (!data) return reply(404);
    if (path[2]) return media(data, request.headers.get('Range'), request.method === 'HEAD');
    return reply(
      200,
      { 'Content-Type': 'text/html; charset=utf-8' },
      request.method === 'HEAD'
        ? null
        : `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Twright · Browser recording</title><style>body{background:#101820;color:#f4f6fa;font:16px system-ui;margin:4vh auto;width:min(92vw,1200px)}header{display:flex;gap:12px;align-items:center;margin-bottom:20px}strong{color:#81e9cf}video{display:block;width:100%;max-height:82vh;background:#090d15;border-radius:10px}</style>
      <header><strong>Twright</strong> Browser recording</header><video controls playsinline preload="metadata" src="/watch/${key}.webm"></video></html>`,
    );
  },
};
