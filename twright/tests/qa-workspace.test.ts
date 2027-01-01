import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { configSchema, service } from '../src/qa-server.js';
import { QaStore } from '../src/qa-store.js';

// The release build inserts static assets into this same router.
vi.mock('/src/qa-site.mjs', () => import('../recordings/site.mjs'));
const origin = 'https://blackbox.example';
const callback = 'runner.example';
const workspaceId = randomUUID();
const blackbox = { origin, workspaceId };
const user_id = randomUUID();
const repository = 'owner/test';
const video = 'a'.repeat(64);
const id = '7'.repeat(32);
const base = '/qa/workspace';
const workspace = { id: workspaceId, name: 'QA', role: 'member', status: 'active' };
const catalog = { user_id, workspaces: [workspace], selected_workspace_id: workspaceId };
const config = {
  data: '/private',
  profile: '/private/test.json',
  credentials: '/none',
  dispatchRepository: 'owner/worker',
  origin: 'https://' + callback,
  cursorApiKey: randomUUID(),
  webhookSecret: randomUUID(),
  goal: 'Review',
  blackbox,
};
const token = (aud = 'authenticated') =>
  'Bearer header.' + Buffer.from(JSON.stringify({ sub: user_id, aud })).toString('base64url') + '.signature';
const session = { Authorization: token(), 'X-Workspace-Id': workspaceId };
afterEach(() => vi.unstubAllGlobals());

async function serve(extensions: object = {}) {
  const data = await mkdtemp(join(tmpdir(), 'twright-workspace-'));
  const profile = join(data, 'test.json');
  await writeFile(
    profile,
    JSON.stringify({ repository, revision: 'head', roots: ['app'], source: ['app'], command: ['unused'], guide: '' }),
  );
  const store = new QaStore(join(data, 'qa.sqlite'));
  store.put('run:' + id, JSON.stringify({ id, repository, cases: [{ runs: [{ video }] }] }), {
    metadata: { repository, id },
    expirationTtl: 3600,
  });
  for (const key of [video, 'b'.repeat(64)])
    store.put(key, new Uint8Array([12, 34, 56, 78]).buffer, { expirationTtl: 3600 });
  store.db.close();
  const gateway = vi.fn(async (_url: string, _init: RequestInit) => Response.json(catalog));
  vi.stubGlobal('fetch', gateway);
  const listener = await service(
    configSchema.parse({ ...config, data, profile, blackbox: { ...blackbox, ...extensions } }),
  );
  const port = await new Promise<number>((resolve) =>
    listener.server.listen(0, '127.0.0.1', () => {
      const addr = listener.server.address();
      if (addr && typeof addr === 'object') resolve(addr.port);
    }),
  );
  const send = (
    path: string,
    headers: Record<string, string> = {},
    method = 'GET',
    host = 'blackbox.example',
    payload: object = {},
  ) =>
    new Promise<{ status: number; body: string; headers: import('node:http').IncomingHttpHeaders }>(
      (resolve, reject) => {
        const req = request({ hostname: '127.0.0.1', port, path, method, headers: { host, ...headers } }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (data) => chunks.push(data));
          res.on('end', () =>
            resolve({ status: res.statusCode!, body: Buffer.concat(chunks).toString(), headers: res.headers }),
          );
        });
        req.on('error', reject);
        req.end(method === 'POST' ? JSON.stringify(payload) : undefined);
      },
    );
  return {
    gateway,
    send,
    close: async () => {
      await listener.close();
      await rm(data, { recursive: true, force: true });
    },
  };
}

it('routes previous report links into Explorer and keeps machine and browser hosts separate', async () => {
  const { gateway, send, close } = await serve();
  try {
    const redirect = await send('/runs/' + id, {}, 'GET', callback);
    expect(redirect.status).toBe(303);
    expect(redirect.headers.location).toBe(origin + '/explorer?twright=runs&run=' + id);
    for (const path of ['/', '/runs'])
      expect((await send(path, {}, 'GET', callback)).headers.location).toBe(origin + '/explorer?twright=runs');
    expect((await send('/healthz', {}, 'GET', 'pod.local')).status).toBe(200);
    expect((await send(base + '/available')).headers['x-twright']).toBe('available');
    expect((await send(base + '/available', {}, 'GET', 'wrong.example')).status).toBe(404);
    for (const path of ['/session', '/session/approve', '/session/request', '/session/logout'])
      expect((await send(path, {}, 'POST', callback)).status).toBe(404);
    for (const path of ['/api/runs', '/api/qa', '/watch/' + video + '.webm', base + '/api/runs', '/runs/evil'])
      expect((await send(path, session, 'GET', callback)).status).toBe(404);
    expect((await send('/api/github/webhook', {}, 'POST')).status).toBe(404);
    expect((await send('/api/github/webhook', {}, 'POST', callback)).status).toBe(403);
    expect(gateway).not.toHaveBeenCalled();
  } finally {
    await close();
  }
});

it('checks the signed-in Blackbox user and current workspace on every read, including range playback', async () => {
  const { gateway, send, close } = await serve();
  try {
    const list = base + '/api/runs';
    const detail = list + '/' + id;
    const media = base + '/watch/' + video + '.webm';
    for (const path of [list, detail, media, base + '/api/qa']) {
      const guest = await send(path, { Cookie: '__Host-twright=' + 'c'.repeat(64) });
      expect(guest.status).toBe(401);
      expect(guest.headers['www-authenticate']).toBeUndefined();
      expect(guest.headers['set-cookie']).toBeUndefined();
      expect(guest.headers['cache-control']).toContain('no-store');
    }
    for (const Authorization of ['Basic old', 'Bearer spk_opaque', token('mcp-oauth-access')])
      expect((await send(detail, { ...session, Authorization })).status).toBe(401);
    for (const headers of [{ Origin: 'https://wrong.example' }, { 'X-Workspace-Id': randomUUID() }])
      expect((await send(detail, { ...session, ...headers })).status).toBe(403);
    expect((await send(detail, { Authorization: token() })).status).toBe(403);
    expect((await send(detail, session, 'PUT')).status).toBe(404);
    expect(gateway).not.toHaveBeenCalled();
    const rows = await send(list, { ...session, Cookie: 'unrelated', 'X-User-Id': 'other' });
    expect(JSON.parse(rows.body)).toEqual([{ repository, id }]);
    expect(gateway.mock.calls[0]).toEqual([
      origin + '/api/workspaces',
      expect.objectContaining({
        headers: { Authorization: token(), Accept: 'application/json' },
        redirect: 'error',
      }),
    ]);
    expect(JSON.parse((await send(detail, session)).body)).toMatchObject({ id, repository });
    const part = await send(media, { ...session, Range: 'bytes=1-2' });
    expect(part.status).toBe(206);
    expect(part.headers['content-range']).toBe('bytes 1-2/4');
    expect(part.body).toBe(String.fromCharCode(34, 56));
    expect((await send(base + '/watch/' + 'b'.repeat(64) + '.webm', session)).status).toBe(404);
    for (const patch of [
      { workspaces: [] },
      { selected_workspace_id: randomUUID() },
      { workspaces: [{ ...workspace, role: 'viewer' }] },
      { selected_workspace_id: null, workspaces: [workspace, { ...workspace, id: randomUUID() }] },
    ]) {
      gateway.mockResolvedValueOnce(Response.json({ ...catalog, ...patch }));
      expect((await send(media, session)).status).toBe(403);
    }
    gateway.mockResolvedValueOnce(Response.json({ ...catalog, user_id: randomUUID() }));
    expect((await send(detail, session)).status).toBe(401);
    gateway.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect((await send(detail, session)).status).toBe(401);
    gateway.mockRejectedValueOnce(Error('Offline'));
    expect((await send(list, session)).status).toBe(503);
  } finally {
    await close();
  }
});

it('requires a current owner or admin and same-origin JSON for live commands', async () => {
  const { gateway, send, close } = await serve();
  try {
    const path = base + '/api/qa';
    const headers = { ...session, Origin: origin, 'Content-Type': 'application/json' };
    expect((await send(path, session)).status).toBe(403);
    for (const op of ['/start', '/stop']) {
      expect((await send(path + op, headers, 'POST')).status).toBe(403);
      expect((await send(path + op, session, 'POST')).status).toBe(403);
      expect((await send(path + op, { ...headers, Origin: 'https://wrong.example' }, 'POST')).status).toBe(403);
    }
    for (const role of ['admin', 'owner']) {
      gateway.mockImplementation(() =>
        Promise.resolve(Response.json({ ...catalog, workspaces: [{ ...workspace, role }] })),
      );
      expect((await send(path, session)).status).toBe(200);
      expect((await send(path + '/stop', { ...session, Origin: origin }, 'POST')).status).toBe(415);
      expect((await send(path + '/stop', { ...headers, 'Content-Type': 'application/jsonp' }, 'POST')).status).toBe(
        415,
      );
      expect((await send(path + '/stop', headers, 'POST')).status).toBe(409);
    }
  } finally {
    await close();
  }
});

it('keeps existing storage private when the workspace, origin, repository or sign-in method changes', async () => {
  expect(
    configSchema.safeParse({ ...config, viewerHashes: ['a'.repeat(64)], operatorHashes: ['a'.repeat(64)] }).success,
  ).toBe(false);
  for (const patch of [{ origin: config.origin }, { origin: 'http://blackbox.example' }, { workspaceId: 'invalid' }])
    expect(configSchema.safeParse({ ...config, blackbox: { ...blackbox, ...patch } }).success).toBe(false);
  const data = await mkdtemp(join(tmpdir(), 'twright-pin-'));
  const path = join(data, 'qa.sqlite');
  const scope = { ...blackbox, repository };
  try {
    const store = new QaStore(path);
    store.put('run:' + id, JSON.stringify({ id, repository }), { expirationTtl: 3600 });
    store.db.close();
    expect(() => new QaStore(path, { ...scope, repository: 'other/test' })).toThrow();
    new QaStore(path, scope).db.close();
    expect(() => new QaStore(path)).toThrow();
    for (const patch of [
      { workspaceId: randomUUID() },
      { origin: 'https://wrong.example' },
      { repository: 'other/test' },
    ])
      expect(() => new QaStore(path, { ...scope, ...patch })).toThrow();
    const reopened = new QaStore(path, scope);
    expect(reopened.get('run:' + id)).toBe(JSON.stringify({ id, repository }));
    reopened.db.close();
  } finally {
    await rm(data, { recursive: true, force: true });
  }
});

it('keeps the recording scope and authorizes the repository library separately on every request', async () => {
  const repos = [repository, 'owner/more'].map((repo) => ({
    repo,
    root: 'twright/flows',
    driver: 'Playwright',
    target: 'Preview',
  }));
  const { gateway, send, close } = await serve({ repositories: repos });
  const path = base + '/api/library';
  const headers = { ...session, Origin: origin, 'Content-Type': 'application/json' };
  const query = { action: 'repositories' };
  try {
    expect((await send(path, headers, 'GET')).status).toBe(405);
    expect((await send(path, session, 'POST')).status).toBe(403);
    expect((await send(path, { ...session, Origin: origin }, 'POST')).status).toBe(415);
    expect((await send(path, { ...headers, 'X-Workspace-Id': randomUUID() }, 'POST')).status).toBe(403);
    expect((await send(path, headers, 'POST', callback, query)).status).toBe(404);
    expect(gateway).not.toHaveBeenCalled();
    const response = await send(path, headers, 'POST', undefined, query);
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toContain('no-store');
    // With no GitHub credentials, both configured connections must be unavailable.
    expect(JSON.parse(response.body)).toMatchObject({
      admin: false,
      repositories: repos.map(({ repo }) => ({ repo, write: false, run: false, error: expect.any(String) })),
    });
    expect(response.body).not.toContain(config.credentials);
    expect(JSON.parse((await send(base + '/api/runs', session)).body)).toEqual([{ id, repository }]);
    for (const action of ['run', 'save', 'propose', 'policy']) {
      expect((await send(path, headers, 'POST', undefined, { action, repo: repository })).status).toBe(403);
    }
    gateway.mockResolvedValueOnce(Response.json({ ...catalog, workspaces: [] }));
    expect((await send(path, headers, 'POST', undefined, query)).status).toBe(403);
  } finally {
    await close();
  }
});
