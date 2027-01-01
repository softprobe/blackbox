const limit = 24 * 1024 * 1024;
const headers = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'",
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

// The build embeds Watch styles and the customer application. Data is always fetched after sign-in.
const assets = /* dashboard assets */ null;
const encoder = new TextEncoder();
const ttl = 7 * 86400;
const cookieName = '__Host-twright';
const cookie = (value, seconds) =>
  cookieName + '=' + value + '; Max-Age=' + seconds + '; Path=/; Secure; HttpOnly; SameSite=Lax';
const hashText = (text) => digest(encoder.encode(text));
const json = (value, status = 200, extra = {}) =>
  reply(status, { 'Content-Type': 'application/json; charset=utf-8', ...extra }, JSON.stringify(value));
const random = () => crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');

async function sessionKey(request) {
  const raw = request.headers
    .get('Cookie')
    ?.split(/;\s*/)
    .find((s) => s.startsWith(cookieName + '='))
    ?.slice(cookieName.length + 1);
  return /^[a-f0-9]{64}$/.test(raw || '') ? 'session:' + (await hashText(raw)) : null;
}
async function viewer(request, env, auth, hash, operator = false) {
  if (env.WORKSPACE_ROLE) {
    const role = env.WORKSPACE_ROLE;
    return role === 'owner' || role === 'admin' || (!operator && role === 'member');
  }
  const allowed = JSON.parse(env.VIEWER_HASHES).filter(
    (value) => !operator || JSON.parse(env.OPERATOR_HASHES ?? '[]').includes(value),
  );
  if (auth.startsWith('Basic ') && allowed.includes(hash)) return true;
  const key = await sessionKey(request);
  if (!key) return false;
  const session = await env.RECORDINGS.get(key, 'json');
  const active = typeof session === 'string' ? JSON.parse(session) : session;
  return !!active && active.until > Date.now() && allowed.includes(active.viewer);
}
async function session(request, env, url, auth, hash) {
  if (request.method !== 'POST' || (request.headers.has('Origin') && request.headers.get('Origin') !== url.origin))
    return reply(403);
  const direct = auth.startsWith('Basic ') && JSON.parse(env.VIEWER_HASHES).includes(hash);
  const records = env.RECORDINGS;
  if (url.pathname === '/session/logout') {
    const key = await sessionKey(request);
    if (key) await records.delete(key);
    return reply(204, { 'Set-Cookie': cookie('', 0) });
  }
  const approve = async (code) =>
    records.put('session:' + code, JSON.stringify({ viewer: hash, until: Date.now() + 14400000 }), { expirationTtl: 14400 });
  if (url.pathname === '/session/approve') {
    if (!direct) return reply(403);
    const { code } = await request.json().catch(() => ({}));
    if (!/^[0-9a-f]{64}$/.test(code) || !(await records.get('pending:' + code))) return reply(400);
    await approve(code);
    await records.delete('pending:' + code);
    return reply(204);
  }
  if (!request.headers.has('Origin')) return reply(403);
  const secret = random(),
    code = await hashText(secret);
  if (url.pathname === '/session/request') {
    await records.put('pending:' + code, '1', { expirationTtl: 180 });
    return json({ code }, 200, { 'Set-Cookie': cookie(secret, 14400) });
  }
  if (url.pathname !== '/session' || !direct) return reply(401);
  await approve(code);
  return reply(204, { 'Set-Cookie': cookie(secret, 14400) });
}
async function runs(request, env, id, auth, hash) {
  const records = env.RECORDINGS;
  if (request.method === 'PUT' && id) {
    if (!auth.startsWith('Bearer ') || hash !== env.PUBLISHER_HASH) return reply(403);
    if (Number(request.headers.get('Content-Length')) > 1500000) return reply(413);
    const raw = await request.text();
    if (raw.length > 1500000) return reply(413);
    let run;
    try {
      run = JSON.parse(raw);
    } catch {
      return reply(400);
    }
    if (
      !env.REPOSITORY ||
      !env.REPOSITORY.split(',').includes(run?.repository) ||
      run.id !== id ||
      !/^[a-f0-9]{40}$/.test(run.head) ||
      !Array.isArray(run.cases) ||
      !run.cases.length ||
      !Number.isSafeInteger(run.started)
    )
      return reply(400);
    const { repository, head, started, pr } = run;
    const metadata = {
      id,
      repository,
      head,
      started,
      pr,
      title: String((run.cases.find((c) => c.failed) ?? run.cases[0]).title).slice(0, 120),
      count: run.cases.length,
      failed: run.cases.filter((c) => c.failed).length,
    };
    await records.put('run:' + id, raw, { expirationTtl: ttl, metadata });
    return reply(201);
  }
  if (request.method !== 'GET') return reply(405);
  if (!(await viewer(request, env, auth, hash))) return reply(401);
  if (id) {
    const body = await records.get('run:' + id);
    if (!body || !env.REPOSITORY.split(',').includes(JSON.parse(body).repository)) return reply(404);
    return reply(200, { 'Content-Type': 'application/json; charset=utf-8' }, body);
  }
  const { keys } = await env.RECORDINGS.list({ prefix: 'run:' });
  const list = keys.map(item => item.metadata).filter(item => env.REPOSITORY.split(',').includes(item?.repository));
  return json(list.sort((a, b) => b.started - a.started));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.protocol !== 'https:' || url.search) return reply(404);
    const auth = request.headers.get('Authorization') ?? '';
    const hash = await hashText(auth);
    if (/^\/session(?:\/|$)/.test(url.pathname)) return session(request, env, url, auth, hash);
    if (env.CONTROL && /^\/api\/qa(?:\/(?:start|stop))?$/.test(url.pathname)) {
      const read = url.pathname === '/api/qa';
      if (request.method !== (read ? 'GET' : 'POST')) return reply(405);
      if (!read && request.headers.get('Origin') !== url.origin) return reply(403);
      if (!(await viewer(request, env, auth, hash, true))) return reply(403);
      if (!read && !/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) return reply(415);
      if (!read && Number(request.headers.get('Content-Length')) > 14000) return reply(413);
      return env.CONTROL.fetch(request);
    }
    const api = /^\/api\/runs(?:\/([a-f0-9]{32}))?$/.exec(url.pathname);
    if (api) return runs(request, env, api[1], auth, hash);
    if (request.method === 'GET' && assets) {
      if (url.pathname === '/dashboard.js')
        return reply(200, { 'Content-Type': 'text/javascript; charset=utf-8' }, assets.script);
      if (url.pathname === '/' || /^\/runs(?:\/[a-f0-9]{32})?$/.test(url.pathname)) {
        const html = { 'Content-Type': 'text/html; charset=utf-8' };
        if (!env.WORKSPACE_ROLE) return reply(200, html, assets.html);
        const shell = assets.html
          .replace('src="/dashboard.js"', 'src="/qa/workspace/dashboard.js"')
          .replace(/<section id="auth"[^>]*>[\s\S]*?<\/section>/, '')
          .replace(/<button [^>]*id="logout"[^>]*><\/button>/, '');
        return reply(200, {
          ...html,
          'Content-Security-Policy': headers['Content-Security-Policy']
            .replace("media-src 'self'", "media-src 'self' blob:")
            .replace("frame-ancestors 'none'", "frame-ancestors 'self'"),
        }, shell);
      }
    }
    const path = /^\/watch\/([a-f0-9]{64})(\.webm)?$/.exec(url.pathname);
    if (!path) return reply(404);
    const key = path[1];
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
    if (!(await viewer(request, env, auth, hash)))
      return reply(401, { 'WWW-Authenticate': 'Basic realm="Twright recordings"' });
    if (env.WORKSPACE_ROLE && !env.RECORDINGS.hasRecording(env.REPOSITORY, key)) return reply(404);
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
