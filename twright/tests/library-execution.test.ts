import { createHash, randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { connect, download } from '../src/github-app.js';
import { type ExecutionContext, libraryExecution } from '../src/library-execution.js';
import { QaStore } from '../src/qa-store.js';

vi.mock('../src/github-app.js', () => ({ connect: vi.fn(), download: vi.fn() }));

const worker = { repo: 'org/runner', ref: 'approved', sha: '2'.repeat(40) };
const tree = {
  repo: 'org/flows',
  root: 'twright/flows',
  sha: '1'.repeat(40),
  ref: 'main',
  target: 'Classic',
  driver: 'Playwright',
  treeSha: '3'.repeat(40),
  files: ['book/seat.flow.md', 'book/changes/move.flow.md', 'booking/late.flow.md'].map((path) => ({
    path,
    markdown: 'private scenario ' + path,
  })),
};
const selection = { repo: tree.repo, ref: tree.ref, sha: tree.sha, path: 'book', scope: 'suite' };
const stores: QaStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.db.close();
  vi.resetAllMocks();
});

function setup() {
  const store = new QaStore(':memory:');
  stores.push(store);
  const ctx: Omit<ExecutionContext, 'input'> = {
    tree,
    store,
    workspace: randomUUID(),
    credentials: '/private',
    runner: worker,
  };
  const call = (action: string, patch: object = {}, override: Partial<ExecutionContext> = {}) =>
    libraryExecution({ ...ctx, ...override, input: { action, ...selection, ...patch } });
  const job = {
    id: 421,
    head_sha: worker.sha,
    head_branch: worker.ref,
    run_attempt: 1,
    repository: { full_name: worker.repo },
    head_repository: { full_name: worker.repo },
    display_title: '',
    event: 'workflow_dispatch',
    path: '.github/workflows/twright-attempt.yml',
    status: 'in_progress',
    conclusion: null as string | null,
  };
  const launches: unknown[] = [];
  const query = vi.fn(async (path: string, method?: string, body?: any) => {
    if (path === '/git/ref/heads/approved') return { ref: 'refs/heads/approved', object: { sha: worker.sha } };
    if (path === '/actions/runs/421') return job;
    if (method === 'POST' && path === '/actions/workflows/twright-attempt.yml/dispatches') {
      launches.push(body);
      job.display_title = 'Twright attempt ' + body.inputs.attempt;
      return { workflow_run_id: job.id };
    }
    throw Error('Unexpected API ' + path);
  });
  vi.mocked(connect).mockResolvedValue({ query } as unknown as Awaited<ReturnType<typeof connect>>);
  return { call, job, launches };
}

it('pins an exact file, a subtree or the repository and never dispatches a preview', async () => {
  const { call } = setup();
  const plan = await call('preview');
  expect(plan).toMatchObject({
    ...selection,
    files: [{ path: 'book/changes/move.flow.md' }, { path: 'book/seat.flow.md' }],
  });
  const hash = createHash('sha256');
  for (const f of [tree.files[1]!, tree.files[0]!]) {
    hash.update(f.path + '\0' + createHash('sha256').update(f.markdown).digest('hex') + '\n');
  }
  expect(plan).toMatchObject({ digest: hash.digest('hex') });
  expect(await call('preview', { scope: 'case', path: 'book/seat.flow.md' })).toMatchObject({
    files: [{ path: 'book/seat.flow.md' }],
  });
  expect(await call('preview', { scope: 'all', path: '' })).toHaveProperty('files.length', 3);
  await expect(call('run', { scope: 'all' })).rejects.toThrow(/Refresh/);
  await expect(call('run', { sha: worker.sha })).rejects.toThrow(/Refresh/);
  await expect(call('run', { path: '../book' })).rejects.toThrow(/selection/);
  await expect(call('run', { repo: 'org/other' })).rejects.toThrow(/authorized/);
  await expect(call('run', {}, { runner: undefined })).rejects.toThrow(/worker/);
  await expect(call('run', {}, { runner: { ...worker, sha: tree.sha } })).rejects.toThrow(/revision/);
  expect(download).not.toHaveBeenCalled();
});

async function running(provisional = false) {
  const { call, job, launches } = setup();
  const [a, b] = await Promise.all([call('run'), call('run')]);
  expect(a).toEqual(b);
  const { id } = a as { id: string };
  if (provisional) {
    const initial = { ...job };
    for (const status of ['requested', 'queued', 'waiting', 'pending', 'in_progress']) {
      Object.assign(job, { status, display_title: 'Twright cloud attempt', head_repository: null, head_sha: null });
      const result = await call('result', { id });
      expect(result).toMatchObject({ run: { id, status: status === 'in_progress' ? 'running' : 'queued' } });
      expect(download).not.toHaveBeenCalled();
    }
    Object.assign(job, initial);
  }
  expect(await call('run')).toEqual(a);
  expect(launches).toHaveLength(1);
  expect(JSON.stringify(launches)).not.toContain('private scenario');
  expect(await call('result', { id })).toMatchObject({ run: { id, status: 'running' } });
  const plan = (await call('preview')) as { digest: string; files: Array<{ path: string; flowHash: string }> };
  const report = {
    id,
    digest: plan.digest,
    sha: tree.sha,
    runId: String(job.id),
    worker: worker.sha,
    application: 'demo:classic@sha256:' + 'c'.repeat(64),
    files: plan.files.map((file, i) => ({
      ...file,
      status: i ? 'failed' : 'passed',
      traceHash: (i ? 'a' : 'b').repeat(64),
      evidenceHash: 'b'.repeat(64),
      reviewRevision: 'c'.repeat(64),
      planHash: 'd'.repeat(64),
      receipts: 1,
      owners: 1,
      providerCalls: 0,
      items: 3,
      browserPosts: 1,
      pageErrorCount: i,
      httpStatuses: [200],
      deliveries: [
        { operation: 'get', attempt: 1, outcome: 200, traceId: '0'.repeat(16), deliveredDigest: 'f'.repeat(64) },
      ],
      checks: [{ check: 'entry', status: i ? 'failed' : 'passed' }],
    })),
  };
  job.status = 'completed';
  job.conclusion = 'failure';
  vi.mocked(download).mockResolvedValue(report);
  return { call, job, id, report };
}

it('retains red results independently of repository, workspace and later Git changes', async () => {
  const { call, id, report } = await running();
  await expect(call('result', { id }, { workspace: randomUUID() })).rejects.toThrow(/unavailable/);
  await expect(call('result', { id, repo: 'org/other' }, { tree: { repo: 'org/other' } })).rejects.toThrow(
    /unavailable/,
  );
  expect(await call('runs', {}, { workspace: randomUUID() })).toEqual({ runs: [] });
  expect(await call('result', { id })).toMatchObject({ run: { status: 'failed', files: report.files } });
  const changed = { ...tree, sha: '4'.repeat(40), files: [] };
  expect(await call('result', { id }, { tree: changed })).toMatchObject({
    run: { sha: tree.sha, files: report.files },
  });
  expect(await call('runs')).toMatchObject({
    runs: [{ id, status: 'failed', files: [{ status: 'passed' }, { status: 'failed' }] }],
  });
  expect(download).toHaveBeenCalledTimes(1);
});

it.each([
  'sha',
  'attempt',
  'empty',
  'duplicate',
  'trace',
  'wrong content',
  'report',
  'checks',
  'receipts',
  'conclusion',
  'raw key',
])('fails closed on invalid %s', async (reason) => {
  const { call, id, report, job } = await running();
  const first = report.files[0]!;
  if (reason === 'sha') job.head_sha = tree.sha;
  if (reason === 'attempt') job.run_attempt = 2;
  if (reason === 'empty') report.files = [];
  if (reason === 'duplicate') first.path = report.files[1]!.path;
  if (reason === 'trace') first.traceHash = report.files[1]!.traceHash;
  if (reason === 'wrong content') first.flowHash = 'f'.repeat(64);
  if (reason === 'report') report.id = randomUUID();
  if (reason === 'checks') first.checks[0]!.status = 'failed';
  if (reason === 'receipts') first.receipts = 2;
  if (reason === 'conclusion') job.conclusion = 'success';
  if (reason === 'raw key') Object.assign(first, { secret: 'unredacted' });
  const result = await call('result', { id });
  expect(result).toMatchObject({
    run: { status: 'error', files: [{ status: 'unverified' }, { status: 'unverified' }] },
  });
  expect(JSON.stringify(result)).not.toContain('unredacted');
});

it.each(['success', 'failure'])('waits out provisional GitHub metadata before accepting %s', async (conclusion) => {
  const { call, id, report, job } = await running(true);
  if (conclusion === 'success') {
    job.conclusion = 'success';
    for (const file of report.files) {
      file.status = 'passed';
      file.checks[0]!.status = 'passed';
    }
  }
  expect(await call('result', { id })).toMatchObject({
    run: { status: conclusion === 'success' ? 'passed' : 'failed', files: report.files },
  });
  expect(download).toHaveBeenCalledTimes(1);
});

it.each(['title', 'head_repository'])('rejects a completed job if %s is still provisional', async (field) => {
  const { call, id, job } = await running(true);
  if (field === 'title') job.display_title = 'Twright cloud attempt';
  else Object.assign(job, { head_repository: null });
  expect(await call('result', { id })).toMatchObject({ run: { status: 'error' } });
  expect(download).not.toHaveBeenCalled();
});

it.each([{ id: 422 }, { run_attempt: 2 }])('never follows a different queued job or attempt %o', async (change) => {
  const { call, job } = setup();
  const { id } = (await call('run')) as { id: string };
  Object.assign(job, { ...change, status: 'queued', display_title: '', head_repository: null });
  expect(await call('result', { id })).toMatchObject({ run: { status: 'error' } });
  expect(download).not.toHaveBeenCalled();
});
