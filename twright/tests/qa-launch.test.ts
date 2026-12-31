import { expect, it, vi } from 'vitest';
import site from '../recordings/site.mjs';
import { validateProbe } from '../src/github-qa.js';
import { digest } from '../src/qa-hosting.js';
import { QaController, targets } from '../src/qa-runner.js';
import { QaStore } from '../src/qa-store.js';
import { planSuite } from '../src/qa-suite.js';

const repository = 'owner/shop',
  head = 'a'.repeat(40),
  origin = 'https://dashboard.test',
  target = { kind: 'pr', ref: '8', head, label: '#8' };
const viewer = 'Basic ' + btoa('viewer:' + crypto.randomUUID());
const operator = 'Basic ' + btoa('operator:' + crypto.randomUUID());
const publisher = 'Bearer ' + crypto.randomUUID();
const task = { repository, kind: 'pr', ref: '8', head, goal: 'Test retry', strategy: 'extend' };
function setup() {
  const store = new QaStore(':memory:');
  const control = new QaController(store.db, {
    repository,
    goal: task.goal,
    webhookSecret: crypto.randomUUID(),
    current: async () => {
      throw Error();
    },
    catalog: async () => [target],
    recover: async () => {},
    async execute(_job, live) {
      live.update({ message: 'starting' });
      await new Promise((resolve) => live.signal.addEventListener('abort', resolve, { once: true }));
      live.signal.throwIfAborted();
    },
  });
  const env = {
    REPOSITORY: repository,
    VIEWER_HASHES: JSON.stringify([digest(operator), digest(viewer)]),
    OPERATOR_HASHES: JSON.stringify([digest(operator)]),
    PUBLISHER_HASH: digest(publisher),
    CONTROL: control,
    RECORDINGS: store,
  };
  const call = (path: string, authorization: string, data?: unknown, source = origin) => {
    const body = JSON.stringify(data);
    return site.fetch(
      new Request(origin + '/api/qa' + path, {
        method: body ? 'POST' : 'GET',
        headers: {
          Authorization: authorization,
          Origin: source,
          'Content-Type': 'application/json',
          'Content-Length': String(body?.length ?? 0),
        },
        body,
      }),
      env,
    );
  };
  return { call, control, store };
}
it('requires an online controller and same-origin operator, then binds one job to its selected revision', async () => {
  const { call, control, store } = setup();
  expect((await call('/start', operator, task)).status).toBe(503);
  await control.tick();
  for (const role of ['', viewer, publisher]) expect((await call('/start', role, task)).status).toBe(403);
  expect((await call('/runner', publisher, {})).status).toBe(404);
  expect((await call('/start', operator, task, 'https://other.test')).status).toBe(403);
  expect((await call('/start', operator, { ...task, head: 'b'.repeat(40) })).status).toBe(400);
  expect((await call('/start', operator, { ...task, repository: 'outside/demo' })).status).toBe(400);
  const { id } = await (await call('/start', operator, { ...task, command: 'never' })).json();
  expect(id).toBeTruthy();
  expect((await call('/start', operator, task)).status).toBe(409);
  const tick = control.tick();
  const { job } = await (await call('', operator)).json();
  expect(job).toMatchObject({ ...task, id, status: 'running' });
  expect(job.command).toBeUndefined();
  expect((await (await call('', operator)).json()).progress.message).toBe('starting');
  expect((await call('/stop', operator, { id: 'wrong' })).status).toBe(409);
  expect((await call('/stop', operator, { id })).status).toBe(200);
  await tick;
  expect((await (await call('', operator)).json()).job.status).toBe('stopped');
  store.db.close();
});
it('lists same-repository pull requests and branch SHAs only', async () => {
  const pr = { number: 8, draft: false, title: 'Retry', head: { sha: head, repo: { full_name: repository } } };
  const list = await targets(repository, async (path) =>
    path.includes('pulls')
      ? [pr, { ...pr, draft: true }, { ...pr, head: { sha: head, repo: null } }]
      : [{ name: 'feature/retry', commit: { sha: head } }],
  );
  expect(list.map((t) => t.ref)).toEqual(['8', 'feature/retry']);
});
it('keeps checked-in tests immutable and prevents invented reuse', async () => {
  const probe = validateProbe({
    markdown: '---\nname: Retry\n---\n\n## Steps\n1. Retry.\n\n## Expected Outcome\n- Receipt.',
    driver: 'native',
    injection: 'callback',
    handlers: ['retry'],
    deliveries: [{ operation: 'pay', outcome: 200 }],
    visible: 'Receipt',
  });
  const existing = [{ probe, path: 'known', markdown: probe.markdown }];
  const ask = vi.fn(async () => ({ reuse: ['known'], additions: ['Payment timeout'] }));
  expect((await planSuite(existing, 'saved', 'retry', [], {}, ask)).reuse[0]?.probe).toEqual(probe);
  expect(ask).not.toHaveBeenCalled();
  expect((await planSuite(existing, 'extend', 'retry', [], {}, ask)).additions).toEqual(['Payment timeout']);
  await expect(planSuite([], 'extend', 'retry', [], {}, ask)).rejects.toThrow('unknown regression');
});

it('reads committed regression bundles and Markdown at the chosen SHA, without loading arbitrary modules', async () => {
  const { discoverSuite } = await import('../src/qa-suite.js');
  const path = 'twright/regressions/' + 'b'.repeat(16);
  const flow = '---\nname: Retry\n---\n\n## Steps\n1. Retry.\n\n## Expected Outcome\n- Receipt.';
  const values: Record<string, string> = {
    'scenario.flow.md': flow,
    'driver.mjs': 'throw Error("must not run on the host")',
    'case.injection.ts': 'throw Error("untrusted code")',
    'case.json': JSON.stringify({
      handlers: ['retry'],
      visible: 'Receipt',
      deliveries: [{ operation: 'pay', outcome: 200 }],
    }),
  };
  const tree = [path + '/case.json', 'twright/flows/checkout/pay.flow.md', 'other/secret.md'].map((name) => ({
    path: name,
    sha: head,
  }));
  const calls: string[] = [];
  const found = await discoverSuite(
    async (url) => {
      calls.push(url);
      if (url === '/git/blobs/' + head) return { sha: head, encoding: 'base64', content: btoa(flow) };
      expect(url).toContain('/contents/' + path + '/');
      expect(url).toMatch(new RegExp('ref=' + head + '$'));
      const file = url.split('?')[0]!.split('/').pop()!;
      return { type: 'file', encoding: 'base64', content: btoa(values[file]!) };
    },
    head,
    tree,
  );
  expect(calls).toHaveLength(5);
  expect(found.map((t) => [t.path, !!t.probe])).toEqual([
    [path, true],
    ['twright/flows/checkout/pay.flow.md', false],
  ]);
  expect(found[0]?.probe?.driver).toEqual(values['driver.mjs']);
});

it('discovers and selects a full inventory regardless of the authoring budget', async () => {
  const { discoverSuite } = await import('../src/qa-suite.js');
  const values: Record<string, string> = {
    'scenario.flow.md': '---\nname: Same name\n---\n\n## Steps\n1. Retry.\n\n## Expected Outcome\n- Receipt.',
    'driver.mjs': 'driver',
    'case.injection.ts': 'callback',
    'case.json': JSON.stringify({
      handlers: ['retry'],
      visible: 'Receipt',
      deliveries: [{ operation: 'pay', outcome: 200 }],
    }),
  };
  const tree = Array.from({ length: 88 }, (_, index) => ({
    path: 'twright/regressions/' + index.toString(16).padStart(16, '0') + '/case.json',
    sha: head,
  }));
  const found = await discoverSuite(
    async (url) => ({ type: 'file', encoding: 'base64', content: btoa(values[url.split('?')[0]!.split('/').pop()!]!) }),
    head,
    tree,
  );
  const ask = vi.fn();
  expect((await planSuite(found, 'saved', 'full', [], {}, ask)).reuse).toHaveLength(88);
  expect(ask).not.toHaveBeenCalled();
});
