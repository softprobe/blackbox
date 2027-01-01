import { createHmac, randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import site from '../recordings/site.mjs';
import { type Job, QaController, targets } from '../src/qa-runner.js';
import { QaStore } from '../src/qa-store.js';
import type { Live } from '../src/qa-suite.js';
import { workspaceDashboard } from '../src/qa-workspace.js';

const origin = 'https://qa.example';
const repository = 'org/app';
const repo = { full_name: repository };
const user = { type: 'User', login: 'reviewer' };
const bot = { type: 'Bot', login: 'test-app[bot]' };
const secret = randomUUID();
const app = {
  number: 17,
  title: 'Orders',
  state: 'open',
  draft: false,
  user,
  base: { ref: 'main', repo, sha: 'a'.repeat(40) },
  head: { ref: 'feature/orders', repo, sha: 'b'.repeat(40) },
};
const saved = {
  ...app,
  number: 18,
  user: bot,
  base: app.head,
  head: { ref: 'twright/regression-17-generated', repo, sha: 'c'.repeat(40) },
  changed_files: 4,
};
const files = ['driver.mjs', 'case.json', 'case.injection.ts', 'scenario.flow.md'].map((name) => ({
  filename: 'twright/regressions/1234567812345678/' + name,
  status: 'added',
}));
const events = (p: typeof app) => {
  const body = JSON.stringify({ action: 'opened', repository: repo, pull_request: p });
  return new Request(origin + '/api/github/webhook', {
    method: 'POST',
    body,
    headers: {
      'x-github-event': 'pull_request',
      'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex'),
    },
  });
};

const stores: QaStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.db.close();
  vi.unstubAllGlobals();
});

function harness(
  options: { parent?: typeof app; child?: typeof saved; changes?: typeof files; automatic?: boolean } = {},
) {
  const parent = options.parent ?? app,
    child = options.child ?? saved;
  const store = new QaStore(':memory:');
  stores.push(store);
  const execute = vi.fn(async (_job: Job, live: Live) => live.update({ result: '/runs/' + 'e'.repeat(32) }));
  const current = vi.fn(async (id: number) => (id === parent.number ? parent : child));
  const savedFiles = vi.fn(async () => options.changes ?? files);
  const control = new QaController(store.db, {
    repository,
    webhookSecret: secret,
    webhookBranchPrefix: 'feature/',
    goal: 'Inspect new risks',
    current,
    savedFiles,
    savedBot: async () => bot.login,
    automatic: () => options.automatic ?? true,
    catalog: () =>
      targets(repository, async (path) =>
        path.startsWith('/pulls') ? [parent, child] : [{ name: child.head.ref, commit: { sha: child.head.sha } }],
      ),
    recover: async () => {},
    execute,
  });
  const job = () => store.db.prepare('SELECT status,details FROM jobs ORDER BY rowid DESC LIMIT 1').get();
  return { control, current, execute, job, savedFiles };
}

it.each([
  bot,
  user,
])('pins the approved application and test revisions and only replays saved tests for $type', async (author) => {
  const child = { ...saved, user: author };
  const { control, execute, savedFiles } = harness({ child });
  const results = await Promise.all([control.webhook(events(child)), control.webhook(events(child))]);
  expect(results.map((r) => r.status)).toEqual([202, 200]);
  expect(savedFiles).toHaveBeenCalledWith(child.number, app.head.sha, child.head.sha);
  await control.tick();
  await control.tick();
  expect(execute).toHaveBeenCalledOnce();
  expect(execute.mock.calls[0]?.[0]).toMatchObject({
    automatic: true,
    strategy: 'saved',
    expectedBase: child.base.sha,
    head: child.head.sha,
  });
});

it('rejects unapproved parents, bot identities, forks, draft and incomplete or mixed test diffs', async () => {
  for (const options of [
    { parent: { ...app, state: 'closed' } },
    { parent: { ...app, head: { ...app.head, sha: 'd'.repeat(40) } } },
    { parent: { ...app, head: { ...app.head, ref: 'feature/other' } } },
    { parent: { ...app, head: { ...app.head, repo: { full_name: 'other/repo' } } } },
    { child: { ...saved, head: { ...saved.head, repo: { full_name: 'other/repo' } } } },
    { child: { ...saved, user: { ...bot, login: 'other[bot]' } } },
    { child: { ...saved, base: { ...saved.base, ref: 'main' } } },
    { child: { ...saved, changed_files: 5 } },
    { child: { ...saved, draft: true } },
    { changes: [...files.slice(1), files[2]!] },
    { changes: [...files.slice(1), { filename: 'app.ts', status: 'added' }] },
    { changes: [...files.slice(1), { ...files[0]!, status: 'renamed' }] },
    { automatic: false },
  ]) {
    const { control, job } = harness(options);
    expect(await (await control.webhook(events(options.child ?? saved))).json()).toEqual({ ignored: true });
    expect(job()).toBeUndefined();
  }
});

const payload = (pr: typeof app) => ({
  kind: 'pr',
  repository,
  ref: String(pr.number),
  head: pr.head.sha,
  base: pr.base.sha,
  draft: pr.draft,
  goal: 'Review',
  strategy: 'extend',
  publish: true,
});
async function start(control: QaController, input: object, role = 'admin') {
  const workspaceId = randomUUID();
  const user_id = randomUUID();
  vi.stubGlobal('fetch', async () =>
    Response.json({
      user_id,
      selected_workspace_id: workspaceId,
      workspaces: [{ id: workspaceId, name: 'QA', role, status: 'active' }],
    }),
  );
  const session =
    'Bearer header.' +
    Buffer.from(JSON.stringify({ sub: user_id, aud: 'authenticated' })).toString('base64url') +
    '.jwt';
  const request = new Request(origin + '/qa/workspace/api/qa/start', {
    method: 'POST',
    body: JSON.stringify(input),
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
      Authorization: session,
      'X-Workspace-Id': workspaceId,
    },
  });
  return workspaceDashboard(request, { origin, workspaceId }, (req, access) =>
    site.fetch(req, { WORKSPACE_ROLE: access, CONTROL: control }),
  );
}

it.each([
  app,
  saved,
])('allows explicit operator publication on draft PR $number without enabling draft webhooks', async (pr) => {
  const child = { ...saved, draft: true },
    parent = { ...app, draft: true };
  const selected = { ...pr, draft: true };
  const { control, execute } = harness({ child, parent, automatic: false });
  await control.tick();
  expect((await start(control, payload(selected), 'member')).status).toBe(403);
  expect((await start(control, payload(selected))).status).toBe(201);
  expect((await start(control, payload(selected))).status).toBe(409);
  expect(await (await control.webhook(events(selected))).json()).toEqual({ ignored: true });
  await control.tick();
  expect(execute).toHaveBeenCalledOnce();
  expect(execute.mock.calls[0]?.[0]).toMatchObject({
    publish: true,
    publishDraft: true,
    automatic: false,
    strategy: pr === app ? 'extend' : 'saved',
  });
  expect(execute.mock.calls[0]?.[1]).toMatchObject({
    publishDraft: true,
    expectedBase: selected.base.sha,
    expectedHead: selected.head.sha,
  });
});

it('rejects branch publication, foreign repositories and selection drift before enqueue', async () => {
  const { control, job } = harness();
  await control.tick();
  for (const patch of [
    { kind: 'branch' },
    { repository: 'other/repo' },
    { ref: '17junk' },
    { base: app.base.sha },
    { head: app.head.sha },
    { draft: true },
    { draft: undefined },
    { publish: 'true' },
  ]) {
    expect([400, 409]).toContain((await start(control, { ...payload(saved), ...patch })).status);
    expect(job()).toBeUndefined();
  }
});

it('rechecks draft state and base and head before any paid work', async () => {
  for (const changed of [
    { ...app, draft: true },
    { ...app, base: { ...app.base, sha: 'e'.repeat(40) } },
    { ...app, head: { ...app.head, sha: 'e'.repeat(40) } },
  ]) {
    const { control, current, execute, job } = harness();
    await control.tick();
    expect((await start(control, payload(app))).status).toBe(201);
    current.mockResolvedValueOnce(changed);
    await control.tick();
    expect(execute).not.toHaveBeenCalled();
    expect(job()?.status).toBe('blocked');
  }
});

it('keeps ordinary launches private and protects both test PRs and branches from authoring', async () => {
  const { control, execute } = harness();
  await control.tick();
  for (const target of [payload(app), payload(saved), { ...payload(saved), kind: 'branch', ref: saved.head.ref }]) {
    expect((await start(control, { ...target, publish: undefined })).status).toBe(201);
    await control.tick();
  }
  expect(execute.mock.calls.map(([job]) => [job.strategy, job.automatic, job.publish])).toEqual([
    ['extend', false, undefined],
    ['saved', false, undefined],
    ['saved', false, undefined],
  ]);
});

it('accepts a pinned update to an existing package without allowing partial new packages', async () => {
  const single = { ...saved, changed_files: 1 };
  for (const status of ['modified', 'added']) {
    const { control } = harness({ child: single, changes: [{ ...files[0]!, status }] });
    expect((await control.webhook(events(single))).status).toBe(status === 'modified' ? 202 : 200);
  }
});
