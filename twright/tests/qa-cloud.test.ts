import { createHmac, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { CursorCloud } from '../src/cursor-cloud.js';
import { attempts, dispatchAttempt } from '../src/qa-dispatch.js';
import { QaController } from '../src/qa-runner.js';
import { configSchema } from '../src/qa-server.js';
import { QaStore } from '../src/qa-store.js';
import { type Live, planSuite } from '../src/qa-suite.js';

const repository = 'owner/shop',
  webhookSecret = randomUUID(),
  origin = 'https://qa.example';
const head = 'a'.repeat(40);
const pull = {
  number: 42,
  draft: false,
  state: 'open',
  title: 'Checkout',
  user: { type: 'User' },
  base: { ref: 'main', sha: 'd'.repeat(40), repo: { full_name: repository } },
  head: { sha: head, ref: 'feat/twright-cart', repo: { full_name: repository } },
};
const cfg = {
  repository,
  webhookSecret,
  webhookBranchPrefix: 'feat/twright-',
  goal: 'Review purchase',
  catalog: async () => [],
  current: async () => pull,
  recover: async () => {},
  execute: async () => {
    throw Error('Unexpected job');
  },
};
const send = (p = pull, action = 'opened', key = webhookSecret) => {
  const body = JSON.stringify({ action, repository: { full_name: repository }, pull_request: p });
  return new Request(origin + '/api/github/webhook', {
    method: 'POST',
    body,
    headers: {
      'x-github-event': 'pull_request',
      'x-hub-signature-256': 'sha256=' + createHmac('sha256', key).update(body).digest('hex'),
    },
  });
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('restricts automation to a signed event, configured prefix and the currently open same-repository head', async () => {
  const { db } = new QaStore(':memory:');
  const current = vi.fn(cfg.current);
  const control = new QaController(db, { ...cfg, current });
  expect((await control.webhook(send(pull, 'opened', 'wrong'))).status).toBe(403);
  for (const p of [
    { ...pull, user: { type: 'Bot' } },
    { ...pull, head: { ...pull.head, repo: { full_name: 'other/private' } } },
    { ...pull, head: { ...pull.head, ref: 'twright/regression-1' } },
    { ...pull, head: { ...pull.head, ref: 'feat/unrelated' } },
  ])
    expect(await (await control.webhook(send(p))).json()).toEqual({ ignored: true });
  expect(current).not.toHaveBeenCalled();
  current.mockResolvedValueOnce({ ...pull, draft: true });
  expect(await (await control.webhook(send())).json()).toEqual({ ignored: true });
  current.mockResolvedValueOnce({ ...pull, state: 'closed' });
  expect(await (await control.webhook(send())).json()).toEqual({ ignored: true });
  const disabled = new QaController(db, { ...cfg, webhookBranchPrefix: undefined });
  expect(await (await disabled.webhook(send())).json()).toEqual({ ignored: true });
  expect(db.prepare('SELECT * FROM jobs').all()).toEqual([]);
  db.close();
});

it('deduplicates concurrent and replayed deliveries, cancels a superseded head and blocks stale ownership after restart', async () => {
  const { db } = new QaStore(':memory:');
  const started = Promise.withResolvers<AbortSignal>();
  let actual = pull;
  const control = new QaController(db, {
    ...cfg,
    current: async () => actual,
    execute: async (_job, live) => {
      started.resolve(live.signal);
      await new Promise((resolve) => live.signal.addEventListener('abort', resolve, { once: true }));
    },
  });
  const results = await Promise.all([control.webhook(send()), control.webhook(send())]);
  expect(results.map((r) => r.status)).toEqual([202, 200]);
  const execution = control.tick();
  const signal = await started.promise;
  await control.tick();
  expect(signal.aborted).toBe(false);
  actual = { ...pull, head: { ...pull.head, sha: 'b'.repeat(40) } };
  expect((await control.webhook(send(actual, 'synchronize'))).status).toBe(202);
  expect(signal.aborted).toBe(true);
  await execution;
  expect(await (await control.webhook(send())).json()).toEqual({ ignored: true });
  expect(db.prepare('SELECT status FROM jobs ORDER BY rowid').all()).toEqual([
    { status: 'stopped' },
    { status: 'queued' },
  ]);
  db.exec("UPDATE jobs SET status='running' WHERE status='queued'");
  const restarted = new QaController(db, { ...cfg, current: async () => actual });
  expect(await (await restarted.webhook(send(actual))).json()).toEqual({ duplicate: true });
  expect(db.prepare('SELECT status FROM jobs WHERE head=?').get(actual.head.sha)).toEqual({ status: 'blocked' });
  db.close();
});

it('persists private recordings while expiring stale data and refuses a job past the deadline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'store-'));
  try {
    const file = join(dir, 'qa.sqlite');
    const store = new QaStore(file);
    store.put('run:1', 'signed-in', { expirationTtl: 100, metadata: { repository } });
    store.put('video', new Uint8Array([1, 2, 3]).buffer, { expirationTtl: 1 });
    const control = new QaController(store.db, cfg);
    await control.webhook(send());
    store.db.close();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000);
    const saved = new QaStore(file);
    expect(saved.get('run:1')).toEqual('signed-in');
    expect(saved.list({ prefix: 'run:' }).keys).toEqual([{ name: 'run:1', metadata: { repository } }]);
    expect(saved.get('video')).toBeNull();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60000);
    const launch = vi.fn();
    await new QaController(saved.db, { ...cfg, execute: launch }).tick();
    expect(launch).not.toHaveBeenCalled();
    saved.purge();
    expect(saved.list({ prefix: 'run:' }).keys).toEqual([]);
    saved.db.close();
  } finally {
    await rm(dir, { recursive: true });
  }
});

it('uses a single clean Cursor v1 workspace, bounds follow-ups and deletes it on completion', async () => {
  const { db } = new QaStore(':memory:');
  const cloud = new CursorCloud(db, 'cursor-test');
  const calls: string[] = [];
  let id = '';
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe('error');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer cursor-test' });
    if (init.method === 'DELETE') {
      expect(url).toBe('https://api.cursor.com/v1/agents/' + id);
      calls.push('DELETE');
      return Response.json({ id });
    }
    const body = JSON.parse(String(init.body));
    if (!id) {
      id = body.agentId;
      expect(db.prepare('SELECT id FROM agents').get()).toEqual({ id });
      expect(id).toMatch(/^bc-[a-f0-9-]{36}$/);
      expect(Object.keys(body).sort()).toEqual(['agentId', 'autoCreatePR', 'name', 'prompt']);
      expect(body.autoCreatePR).toBe(false);
      expect(url).toBe('https://api.cursor.com/v1/agents');
    } else {
      expect(Object.keys(body)).toEqual(['prompt']);
      expect(url).toBe('https://api.cursor.com/v1/agents/' + id + '/runs');
    }
    calls.push(url);
    return Response.json({
      agent: { id, env: { type: 'cloud' } },
      run: { agentId: id, id: 'run-' + calls.length, status: 'FINISHED', result: '{"ok":true}' },
    });
  });
  const w = cloud.workspace('test', new AbortController().signal, () => {});
  for (let i = 0; i < 10; i++) expect(await w.ask('scope', '{}')).toEqual({ ok: true });
  await expect(w.ask('too many', '{}')).rejects.toThrow('limit');
  await w.close();
  await w.close();
  expect(calls).toHaveLength(11);
  expect(calls.at(-1)).toBe('DELETE');
  expect(db.prepare('SELECT id FROM agents').all()).toEqual([]);
  db.close();
});

it.each([
  'ERROR',
  'CANCELLED',
  'EXPIRED',
  'RUNNING',
])('cleans up %s and retries failed cleanup from a new controller', async (status) => {
  const { db } = new QaStore(':memory:');
  const cloud = new CursorCloud(db, 'cursor-test');
  const cancel = new AbortController();
  let id = '',
    deletes = 0;
  const canceled = vi.fn();
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'DELETE') return ++deletes === 1 ? new Response(null, { status: 503 }) : Response.json({ id });
    if (url.endsWith('/cancel')) {
      canceled();
      return new Response(null, { status: 409 });
    }
    id = JSON.parse(String(init.body)).agentId;
    return Response.json({ agent: { id, env: { type: 'cloud' } }, run: { agentId: id, id: 'run-1', status } });
  });
  const w = cloud.workspace('test', cancel.signal, () => {
    if (status === 'RUNNING') cancel.abort();
  });
  await expect(w.ask('scope', '{}')).rejects.toThrow();
  await expect(w.close()).rejects.toThrow('503');
  expect(db.prepare('SELECT id FROM agents').get()).toEqual({ id });
  await new CursorCloud(db, 'cursor-test').recover();
  expect(db.prepare('SELECT id FROM agents').all()).toEqual([]);
  expect(canceled).toHaveBeenCalledTimes(status === 'RUNNING' ? 2 : 0);
  db.close();
});

it('retains an unconfirmed create response for late reconciliation with no second launch', async () => {
  const { db } = new QaStore(':memory:');
  const cloud = new CursorCloud(db, 'cursor-test');
  let id = '';
  const launches = vi.fn();
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (init.method === 'DELETE') {
      expect(url.endsWith(id)).toBe(true);
      return new Response(null, { status: 404 });
    }
    launches();
    id = JSON.parse(String(init.body)).agentId;
    throw Error('connection lost');
  });
  const w = cloud.workspace('test', new AbortController().signal, () => {});
  await expect(w.ask('scope', '{}')).rejects.toThrow('connection lost');
  await expect(w.close()).rejects.toThrow('reconciliation');
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
  await cloud.recover();
  expect(launches).toHaveBeenCalledOnce();
  expect(db.prepare('SELECT id FROM agents').all()).toEqual([]);
  db.close();
});

it('allows existing coverage without generating tests and validates server scope', async () => {
  const plan = (additions: string[]) =>
    planSuite([], 'extend', 'Review', [], {}, async () => ({ reuse: [], additions }), true);
  expect((await plan([])).additions).toEqual([]);
  expect((await plan(['one'])).additions).toEqual(['one']);
  await expect(plan(['one', 'one'])).rejects.toThrow();
  expect((await plan(['one', 'two'])).additions).toHaveLength(2);
  const h = 'd'.repeat(64);
  const input = {
    data: '/data',
    credentials: '/private/app.json',
    profile: '/private/travel.json',
    origin,
    webhookSecret,
    dispatchRepository: 'owner/runner',
    webhookBranchPrefix: cfg.webhookBranchPrefix,
    goal: cfg.goal,
    viewerHashes: [h],
    operatorHashes: [h],
    cursorApiKey: randomUUID(),
  };
  expect(configSchema.parse(input)).toEqual(input);
  for (const patch of [
    { origin: 'http://other.test' },
    { webhookBranchPrefix: '' },
    { operatorHashes: ['a'.repeat(64)] },
    { command: ['something'] },
  ]) {
    expect(configSchema.safeParse({ ...input, ...patch }).success).toBe(false);
  }
});

it('forwards only the active attempt to the trusted process, closes the route and aborts the child on Stop', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'attempt-'));
  const controller = new AbortController();
  const adapter = attempts('/none', 'owner/runner', origin);
  const bound = Promise.withResolvers<void>();
  const attempt = randomUUID();
  const live: Live = {
    strategy: 'saved',
    expectedHead: head,
    signal: controller.signal,
    update: () => {},
    cloud: {
      trackCheck: vi.fn(),
      workspace: {
        ask: async () => {
          throw Error('unexpected');
        },
        close: async () => {},
      },
      dispatch: async () => ({ origin, token: 'scoped-actions', attempt }),
      bind: (id, port) => {
        adapter.bind(id, port);
        if (port) bound.resolve();
      },
      publish: async () => {
        throw Error('unexpected');
      },
    },
  };
  const command = [
    process.execPath,
    '-e',
    `const http=require('node:http');
  const req=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
  if(req.token!=='scoped-actions'||process.env.CURSOR_API_KEY||process.env.GITHUB_TOKEN) process.exit(1);
  const server=http.createServer((r,s)=>s.end(JSON.stringify({url:r.url,auth:r.headers.authorization,cookie:r.headers.cookie})));
  server.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({port:server.address().port})))`,
  ];
  const invoke = (id: string) =>
    adapter.forward(
      new Request(origin + '/api/attempts/' + id + '/preview', {
        method: 'POST',
        headers: { Authorization: 'Bearer one-run', Cookie: 'sensitive' },
      }),
    );
  const result = dispatchAttempt(command, dir, dir, { head }, live);
  try {
    await bound.promise;
    expect((await invoke(randomUUID())).status).toBe(404);
    expect(await (await invoke(attempt)).json()).toEqual({
      auth: 'Bearer one-run',
      url: '/api/attempts/' + attempt + '/preview',
    });
  } finally {
    controller.abort();
    await expect(result).rejects.toThrow();
    await rm(dir, { recursive: true });
  }
  expect((await invoke(attempt)).status).toBe(404);
});

it.each([
  [400, { error: { code: 'usage_limit_exceeded', message: 'private billing details' } }, 'usage limit'],
  [429, { code: 'usage_limit_exceeded', message: 'private billing details' }, 'usage limit'],
  [401, 'private authentication details', 'API key'],
  [403, { error: { code: 'private', message: 'private access details' } }, 'permissions'],
  [429, 'private rate limit', 'rate limit'],
  [400, { error: { code: 'private', message: 'usage_limit_exceeded' } }, 'rejected the request'],
] as const)('shows a safe operator action for Cursor HTTP %i without relaunching', async (status, body, guidance) => {
  const { db } = new QaStore(':memory:');
  const cloud = new CursorCloud(db, 'private-key');
  const request = vi.fn(async () =>
    typeof body === 'string' ? new Response(body, { status }) : Response.json(body, { status }),
  );
  vi.stubGlobal('fetch', request);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const control = new QaController(db, {
    ...cfg,
    recover: () => cloud.recover(),
    async execute(job, live) {
      const workspace = cloud.workspace(job.id, live.signal, () => {});
      try {
        await workspace.ask('private prompt', '{}');
      } finally {
        await workspace.close();
      }
    },
  });
  expect((await control.webhook(send())).status).toBe(202);
  await control.tick();
  await control.tick();
  const state = await (await control.fetch(new Request(origin + '/api/qa'))).json();
  expect(state.job).toMatchObject({ status: 'blocked', message: expect.stringContaining(guidance) });
  expect(JSON.stringify([state, log.mock.calls])).not.toContain('private');
  expect(log).toHaveBeenCalledWith(
    'Twright',
    state.job.id,
    'blocked',
    state.job.message,
    'Cursor Cloud API returned ' + status,
  );
  expect(request).toHaveBeenCalledOnce();
  expect(db.prepare('SELECT id FROM agents').all()).toEqual([]);
  db.close();
});

it('never cancels an existing workspace if Cursor rejects the new id', async () => {
  const { db } = new QaStore(':memory:');
  const cloud = new CursorCloud(db, 'cursor-test');
  const request = vi.fn(async () => new Response(null, { status: 409 }));
  vi.stubGlobal('fetch', request);
  const w = cloud.workspace('test', new AbortController().signal, () => {});
  await expect(w.ask('scope', '{}')).rejects.toThrow('409');
  await w.close();
  await cloud.recover();
  expect(request).toHaveBeenCalledOnce();
  expect(db.prepare('SELECT id FROM agents').all()).toEqual([]);
  db.close();
});

it('does not start paid reviews after a repository or automation policy is paused', async () => {
  const { db } = new QaStore(':memory:');
  const current = vi.fn(cfg.current);
  const execute = vi.fn(cfg.execute);
  let connected = false;
  let automatic = true;
  const controller = new QaController(db, {
    ...cfg,
    current,
    execute,
    connected: () => connected,
    automatic: () => automatic,
  });
  try {
    expect(await (await controller.webhook(send())).json()).toEqual({ ignored: true });
    expect(current).not.toHaveBeenCalled();
    connected = true;
    automatic = false;
    expect(await (await controller.webhook(send())).json()).toEqual({ ignored: true });
    automatic = true;
    expect((await controller.webhook(send())).status).toBe(202);
    automatic = false;
    await controller.tick();
    expect(execute).not.toHaveBeenCalled();
    expect(db.prepare('SELECT status FROM jobs').get()).toEqual({ status: 'stopped' });
  } finally {
    db.close();
  }
});
