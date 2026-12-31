import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { appInstallation } from '../src/github-app.js';
import { HostedAccess, type HostedConfig, type Viewer } from '../src/qa-access.js';
import { configSchema, service } from '../src/qa-server.js';

vi.mock('../src/github-app.js', () => ({ appInstallation: vi.fn() }));
const origin = 'https://review.example',
  repository = 'owner/catalog',
  workspace = randomUUID();
const settings: HostedConfig = {
  data: '/private',
  origin: 'https://callbacks.example',
  credentials: '/private/credentials',
  dispatchRepository: 'owner/worker',
  cursorApiKey: randomUUID(),
  webhookSecret: randomUUID(),
  hosted: { blackboxOrigin: origin, slug: 'twright', clientId: 'client', clientSecret: randomUUID(), funded: true },
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
function session() {
  const db = new DatabaseSync(':memory:'),
    disconnect = vi.fn();
  const config = structuredClone(settings),
    access = new HostedAccess(db, config, disconnect);
  const permissions = { pull: true, push: true, admin: true };
  const github = { id: 15, login: 'user' };
  const role = { role: 'owner', id: workspace, status: 'active', name: 'My <team>' };
  const identity = { user_id: randomUUID(), workspaces: [role], selected_workspace_id: workspace };
  vi.mocked(appInstallation).mockResolvedValue({
    id: 1,
    app_id: 4,
    suspended_at: null,
    permissions: { pull_requests: 'write', checks: 'write', contents: 'write' },
  });
  const calls = vi.fn(async (url: string, options: RequestInit) => {
    if (url === 'https://github.com/login/oauth/access_token') {
      expect(JSON.parse(String(options.body)).code_verifier).toBeTruthy();
      return Response.json({ access_token: 'private' });
    }
    const auth = new Headers(options.headers).get('Authorization');
    if (url === 'https://api.github.com/user' && auth === 'Bearer private') return Response.json(github);
    if (url === 'https://api.github.com/repos/' + repository && auth === 'Bearer private')
      return Response.json({ id: 7, full_name: repository, permissions });
    if (url === origin + '/api/workspaces' && auth === 'Bearer bb') return Response.json(identity);
    if (url === origin + '/api/workspaces/' + workspace + '/review-access' && auth === 'Bearer bb')
      return Response.json({ workspace });
    if (url === origin + '/api/workspaces/' + workspace + '/select' && auth === 'Bearer bb')
      return Response.json({ selected_workspace_id: workspace });
    throw Error('Unexpected call');
  });
  vi.stubGlobal('fetch', calls);
  let cookie = '',
    viewer: Viewer | undefined;
  const request = async (
    path: string,
    method = 'GET',
    headers: Record<string, string> = {},
    body?: URLSearchParams,
  ) => {
    const res = await access.handle(
      new Request(origin + path, { method, headers: { Origin: origin, Cookie: cookie, ...headers }, body }),
      async (_r, v) => {
        viewer = v;
        return new Response('ok');
      },
    );
    cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    return res;
  };
  const target = '/qa/reviews/opaque?run=7&step=1';
  const login = async () => {
    const page = await request(target);
    const html = await page.text();
    expect(html).not.toContain('opaque');
    const callback = '/qa/auth/github/callback?code=gh&state=' + /state=([\w-]+)/.exec(html)![1];
    expect((await request(callback, 'GET', { Cookie: '' })).status).toBe(403);
    expect((await request(callback)).headers.get('Location')).toBe('/explorer?twright=link');
    expect((await request(callback)).status).toBe(403);
  };
  const link = async () => {
    await login();
    const headers = { authorization: 'Bearer bb' };
    const first = await request('/qa/auth/link', 'POST', headers);
    expect(first.status).toBe(409);
    expect(await first.json()).toEqual(github);
    const linked = await request('/qa/auth/link', 'POST', { ...headers, 'x-twright-link': String(github.id) });
    expect(await linked.json()).toEqual({ location: target });
    await request(target);
    return viewer!;
  };
  const connect = async () =>
    request(
      '/qa/connect',
      'POST',
      {},
      new URLSearchParams({ workspace, repository, budgetMinutes: '10', consent: 'on' }),
    );
  return { config, request, access, permissions, github, identity, role, link, connect, calls, login, disconnect };
}
it('restores the original deep link, requires two proven identities and never links by email', async () => {
  const s = session();
  await s.link();
  expect(await (await s.request('/qa/connect')).text()).toContain('My &lt;team&gt;');
  await s.request('/qa/auth/logout', 'POST');
  await s.login();
  s.identity.user_id = randomUUID();
  expect(
    (await s.request('/qa/auth/link', 'POST', { authorization: 'Bearer bb', 'x-twright-link': '15' })).status,
  ).toBe(403);
});
it('allows a viewer to create a separate workspace and restores their Explorer selection', async () => {
  const s = session();
  await s.link();
  s.role.role = 'viewer';
  expect((await s.request('/qa/workspaces', 'POST', {}, new URLSearchParams({ name: 'QA' }))).status).toBe(303);
  const writes = s.calls.mock.calls.filter(([, init]) => init.method === 'POST').map(([url]) => url);
  expect(writes.slice(-2)).toEqual([origin + '/api/workspaces', origin + '/api/workspaces/' + workspace + '/select']);
});
it('checks the owner, funding, repository administration and explicit consent before enrollment', async () => {
  const s = session();
  await s.link();
  s.role.role = 'viewer';
  expect((await s.connect()).status).toBe(403);
  s.role.role = 'owner';
  s.permissions.admin = false;
  expect((await s.connect()).status).toBe(403);
  s.permissions.admin = true;
  s.config.hosted.funded = false;
  expect((await s.connect()).status).toBe(403);
  s.config.hosted.funded = true;
  expect((await s.request('/qa/connect', 'POST', { Origin: 'https://other.example' })).status).toBe(403);
  expect(
    (await s.request('/qa/connect', 'POST', {}, new URLSearchParams({ workspace, repository, budgetMinutes: '10' })))
      .status,
  ).toBe(403);
  expect(s.access.binding(repository)).toBeUndefined();
  expect((await s.connect()).status).toBe(303);
  expect((await s.connect()).status).toBe(409);
  expect(s.access.binding(repository)).toMatchObject({
    workspace,
    automaticTests: false,
    fullRegression: false,
    budgetMinutes: 10,
  });
  expect(s.calls.mock.calls.some(([url]) => url.includes('cursor.com'))).toBe(false);
});
it('requires a linked, signed-in workspace administrator with fresh repository push rights for commands', async () => {
  const s = session();
  await s.link();
  await s.connect();
  const b = s.access.binding(repository)!;
  const allowed = () => s.access.authorizeCommand(b, s.github.id, 'spend');
  expect(await allowed()).toBe(true);
  expect(await s.access.authorizeCommand(b, 99, 'publish')).toBe(false);
  s.role.role = 'admin';
  expect(await s.access.authorizeCommand(b, s.github.id, 'publish')).toBe(true);
  s.permissions.push = false;
  expect(await allowed()).toBe(false);
  s.permissions.push = true;
  s.role.role = 'member';
  expect(await allowed()).toBe(false);
  s.role.role = 'owner';
  s.calls.mockRejectedValueOnce(Error('Workspace unavailable'));
  expect(await allowed()).toBe(false);
  expect(await allowed()).toBe(true);
  await s.request('/qa/auth/logout', 'POST');
  expect(await allowed()).toBe(false);
});
it('rechecks membership, personal GitHub access, installation, capabilities and binding identity for every read', async () => {
  const s = session();
  const viewer = await s.link();
  await s.connect();
  const b = s.access.binding(repository)!;
  expect(await viewer.bindings()).toEqual([b]);
  expect(await viewer.authorize(b.id, repository, 'live')).toBe(true);
  s.role.role = 'viewer';
  for (const p of ['source', 'video', 'live', 'trace', 'spend', 'stop', 'publish'] as const)
    expect(await viewer.authorize(b.id, repository, p)).toBe(false);
  expect(await viewer.authorize(b.id, repository, 'report')).toBe(true);
  s.identity.workspaces = [];
  expect(await viewer.authorize(b.id, repository, 'report')).toBe(false);
  s.identity.workspaces = [s.role];
  s.permissions.pull = false;
  expect(await viewer.authorize(b.id, repository, 'report')).toBe(false);
  s.permissions.pull = true;
  vi.mocked(appInstallation).mockRejectedValueOnce(Error('Suspended'));
  expect(await viewer.authorize(b.id, repository, 'report')).toBe(false);
  s.role.role = 'owner';
  expect(
    (await s.request('/qa/disconnect', 'POST', {}, new URLSearchParams({ repository, binding: b.id }))).status,
  ).toBe(303);
  expect(s.disconnect).toHaveBeenCalledWith(b.id);
  await s.connect();
  await expect(s.access.assertActive(b)).rejects.toThrow();
  expect(await viewer.authorize(b.id, repository, 'report')).toBe(false);
});
it('keeps machine routes separate and does not expose the legacy dashboard or recordings on the hosted listener', async () => {
  expect(configSchema.safeParse({ ...settings, viewerHashes: ['a'.repeat(64)] }).success).toBe(false);
  expect(configSchema.safeParse({ ...settings, hosted: { ...settings.hosted, clientSecret: undefined } }).success).toBe(
    false,
  );
  const data = await mkdtemp(join(tmpdir(), 'twright-access-'));
  const machine = vi.fn(async () => new Response('worker'));
  const listener = await service({ ...settings, data }, async () => ({
    handle: async () => new Response('private'),
    machine,
    disconnect() {},
    async close() {},
  }));
  try {
    const port = await new Promise<number>((resolve) =>
      listener.server.listen(0, '127.0.0.1', () => {
        const addr = listener.server.address();
        if (addr && typeof addr === 'object') resolve(addr.port);
      }),
    );
    const send = (path: string, host = 'review.example', method = 'GET') =>
      new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          { hostname: '127.0.0.1', port, path, method, headers: { host, Authorization: 'Basic old' } },
          (res) => {
            res.resume();
            resolve(res.statusCode!);
          },
        );
        req.on('error', reject);
        req.end();
      });
    expect(await send('/qa/api/reviews')).toBe(401);
    expect(await send('/qa/available')).toBe(204);
    for (const path of ['/watch/abc.webm', '/api/runs', '/api/qa', '/runs', '/qa/api/reviews'])
      expect(await send(path, 'callbacks.example')).toBe(404);
    expect(await send('/api/attempts/abc', 'callbacks.example', 'POST')).toBe(200);
    expect(await send('/api/investigations/abc', 'callbacks.example', 'POST')).toBe(200);
    expect(await send('/api/investigations/abc?test=123', 'callbacks.example', 'POST')).toBe(413);
    expect(await send('/api/investigations/abc', 'review.example', 'POST')).toBe(403);
    expect(machine).toHaveBeenCalledTimes(2);
  } finally {
    await listener.close();
    await rm(data, { recursive: true, force: true });
  }
});

it('selects only one verified server span and drops a link on ambiguity, workspace change, or access revocation', async () => {
  const s = session();
  const viewer = await s.link();
  await s.connect();
  const b = s.access.binding(repository)!;
  const trace = 'a'.repeat(32),
    span = 'b'.repeat(16);
  const capture = { trace_id: trace, session_id: 'session+qa' };
  const server = { ...capture, span_id: span, span_kind: 'SERVER' };
  const detail = { trace: { ...capture, span_count: 1 }, spans: [server] };
  const read = () => viewer.traceSpan!(b.id, repository, capture.session_id, trace);
  const requestTrace = vi.fn(() => Response.json(detail));
  const base = s.calls.getMockImplementation()!;
  s.calls.mockImplementation(async (url, opts) => {
    if (url.startsWith(origin + '/v1/traces/')) {
      expect(url).toBe(origin + '/v1/traces/' + trace + '?session_id=session%2Bqa');
      expect(new Headers(opts.headers).get('authorization')).toBe('Bearer bb');
      return requestTrace();
    }
    return base(url, opts);
  });
  expect(await read()).toBe(span);
  const client = { ...server, span_kind: 'CLIENT', span_id: '1'.repeat(16) };
  const two = { trace: { ...capture, span_count: 2 }, spans: [client, server] };
  requestTrace.mockImplementationOnce(() => Response.json(two));
  expect(await read()).toBe(span);
  for (const bad of [
    { ...detail, spans: [] },
    { ...detail, spans: [client] },
    { ...detail, spans: [{ ...server, session_id: 'other' }] },
    { ...detail, spans: [{ ...server, trace_id: 'c'.repeat(32) }] },
    { ...detail, trace: { ...detail.trace, session_id: 'other' } },
    { ...detail, next_span_cursor: 'more' },
    { ...two, spans: [server, { ...server, span_id: 'c'.repeat(16) }] },
    { ...two, spans: [server, { ...client, span_id: server.span_id }] },
  ]) {
    requestTrace.mockImplementationOnce(() => Response.json(bad));
    expect(await read()).toBeUndefined();
  }
  requestTrace.mockImplementationOnce(() => new Response(null, { status: 404 }));
  expect(await read()).toBeUndefined();
  requestTrace.mockImplementationOnce(() => {
    s.identity.selected_workspace_id = randomUUID();
    return Response.json(detail);
  });
  expect(await read()).toBeUndefined();
  requestTrace.mockClear();
  expect(await read()).toBeUndefined();
  s.identity.selected_workspace_id = workspace;
  s.role.role = 'viewer';
  expect(await read()).toBeUndefined();
  s.role.role = 'owner';
  s.permissions.pull = false;
  expect(await read()).toBeUndefined();
  expect(requestTrace).not.toHaveBeenCalled();
});
