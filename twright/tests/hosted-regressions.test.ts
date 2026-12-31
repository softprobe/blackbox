import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { createPlan } from '../src/agent-plan.js';
import { createRegressions } from '../src/hosted-regressions.js';
import type { InvestigationObservation } from '../src/investigation.js';
import { type Assessment, assess } from '../src/qa-assessment.js';
import type { ActionsJob } from '../src/qa-ci.js';
import { frozenVersion, prefix, type Query } from '../src/regression-manifest.js';
import { evaluate, type Proposal } from '../src/review-evidence.js';
import { loadWorkspace } from '../src/workspace.js';

type Request = Parameters<ReturnType<typeof createRegressions>['run']>[0];
const repository = 'test/widget',
  head = '1'.repeat(40),
  base = '2'.repeat(40),
  published = '3'.repeat(40);
const scope: Assessment['scope'] = {
  repository,
  head,
  base,
  pr: 7,
  binding: 'b',
  selection: 'targeted',
  headRef: 'feature',
  baseRef: 'main',
  requirements: 'r',
  suite: base,
  policy: 'p',
};
const config = {
  credentials: 'unused',
  dispatchRepository: 'owner/workers',
  origin: 'https://machine.invalid',
  hosted: { blackboxOrigin: 'https://viewer.invalid' },
  data: '.',
};

function plan(id: string) {
  return {
    title: 'Query the inventory',
    rule: 'Missing records return 404',
    method: 'http' as const,
    input: {
      revision: 'head',
      runtime: 'node',
      start: 'node server.js',
      port: 8010,
      requests: [{ method: 'GET', path: '/missing/' + id }],
    },
    check: { field: 'status' as const, op: 'equals' as const, value: 404 },
  };
}

function files(id: string, changes: object = {}) {
  return { [prefix(id) + 'check.json']: JSON.stringify({ ...plan(id), ...changes }, null, 2) + '\n' };
}

function observation(input: Record<string, unknown>, status = 404): InvestigationObservation {
  return {
    id: randomUUID(),
    sha: head,
    runId: 391,
    method: 'http',
    input,
    output: { responses: [{ status, body: '' }] },
  };
}

function fixture(inventory: Record<string, string> = {}) {
  const db = new DatabaseSync(':memory:');
  const blobs = new Map<string, string>();
  const writes: string[] = [];
  const created = { ...inventory };
  const query: Query = async (path, method, data) => {
    if (method) writes.push(path);
    if (path.startsWith('/git/trees/')) {
      const source = path.includes(published) ? created : inventory;
      return {
        truncated: false,
        tree: Object.entries(source).map(([path, content]) => {
          const sha = createHash('sha1')
            .update('blob ' + Buffer.byteLength(content) + '\0' + content)
            .digest('hex');
          blobs.set(sha, content);
          return { path, sha, type: 'blob', mode: '100644' };
        }),
      };
    }
    if (path.startsWith('/git/blobs/')) {
      const sha = path.split('/').at(-1)!;
      return { sha, content: Buffer.from(blobs.get(sha)!).toString('base64'), encoding: 'base64' };
    }
    if (path.startsWith('/pulls?') || path.startsWith('/git/matching-refs/')) return [];
    if (path === '/git/commits/' + head) return { tree: { sha: base } };
    if (path === '/git/trees') {
      for (const entry of (data as { tree: { path: string; content: string }[] }).tree)
        created[entry.path] = entry.content;
      return { sha: '9'.repeat(40) };
    }
    if (path === '/git/commits') return { sha: published };
    if (path === '/git/refs') return {};
    if (path === '/pulls') return { number: 12 };
    if (path === '/pulls/12')
      return {
        state: 'open',
        base: { sha: head, ref: 'feature' },
        head: { sha: published, repo: { full_name: repository } },
      };
    if (path === '/git/commits/' + published) return { parents: [{ sha: head }] };
    throw Error(path);
  };
  const github = vi.fn(async (_repo: string, _write: boolean) => ({ query }));
  const suite = createRegressions({ config, store: { db } }, github);
  const assessment: Assessment = {
    id: randomUUID(),
    scope,
    version: 1,
    created: 1,
    questions: [],
    findings: [],
    observations: [],
    conclusion: 'neutral',
  };
  const proposals: Proposal[] = [],
    observations: InvestigationObservation[] = [];
  const invoke = vi.fn<Request['invoke']>(async (_, input) => observation(input));
  const ctx: Request = {
    request: 'automatic',
    assessment,
    automaticTests: false,
    signal: new AbortController().signal,
    maintenance: 'No new checks needed.',
    authorize: async () => {},
    authorizeWrite: async () => {},
    ci: [],
    observations,
    proposals,
    invoke,
    changedPaths: ['server.js'],
  };
  function add(id: string, replacesVersion?: string) {
    const p = plan(id),
      record = observation(p.input);
    const proposal: Proposal = {
      title: 'Specific case ' + id,
      impact: '404 matters',
      next: 'Correct the status.',
      severity: 'medium',
      source: 'pr',
      rule: p.rule,
      check: { evidence: record.id, ...p.check },
      save: { id, replacesVersion, reason: 'Stable uncovered behavior', framework: 'twright' },
    };
    proposals.push(proposal);
    observations.push(record);
    assessment.observations.push(evaluate(record, proposal, 'contract'));
    return proposal;
  }
  return { ctx, add, invoke, suite, writes, created, db, github };
}

it('executes all 88 frozen cases including a replacement plus two additions once and records genuine omissions', async () => {
  const inventory = Object.assign({}, ...Array.from({ length: 88 }, (_, i) => files('case' + i)));
  const { ctx, suite, add, invoke, writes } = fixture(inventory);
  expect(await suite.catalog(repository, base)).toHaveLength(88);
  ctx.request = 'full';
  add('case2', frozenVersion(files('case2')));
  add('extra1');
  add('extra2');
  invoke.mockImplementationOnce(async (_, input) => observation(input, 500)).mockRejectedValueOnce(Error('no runner'));
  const [result, other] = await Promise.all([suite.run(ctx), suite.run(ctx)]);
  expect(result).toEqual(other);
  expect(await suite.run(ctx)).toEqual(result);
  expect(invoke).toHaveBeenCalledTimes(90);
  expect(result.evidence.observations).toHaveLength(89);
  expect(assess(scope, result.evidence)).toBe('failure');
  expect(result.evidence.findings[0]?.observations).toEqual([result.evidence.observations[0]?.id]);
  expect(result.evidence.questions.filter((q) => q.gap)).toHaveLength(1);
  expect(writes).toEqual([]);
  const view = suite.store.view(ctx.assessment.id, true)!;
  expect(view.cases).toHaveLength(90);
  expect(view.cases.filter((c) => c.change === 'new')).toHaveLength(2);
  expect(view.cases.find((c) => c.id === 'case2')).toMatchObject({
    change: 'updated',
    replaces: frozenVersion(files('case2')),
    status: 'passed',
  });
  expect(view.cases.filter((c) => c.status === 'blocked')).toHaveLength(1);
  expect(view.cases.filter((c) => c.status === 'failed')).toHaveLength(1);
  expect(suite.store.view(ctx.assessment.id, false)?.cases[0]).not.toHaveProperty('files');
});

it('keeps the full inventory visible when targeting only one case and never invents coverage', async () => {
  const { ctx, suite, invoke } = fixture({ ...files('a'), ...files('b'), 'twright/flows/review.flow.md': '# Review' });
  ctx.selectedCases = ['a'];
  await suite.run(ctx);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(suite.store.view(ctx.assessment.id, true)?.cases.map((c) => c.status)).toEqual(['passed', 'unrun', 'unrun']);
  const empty = fixture();
  const result = await empty.suite.run(empty.ctx);
  expect(assess(scope, result.evidence)).toBe('neutral');
  expect(empty.invoke).not.toHaveBeenCalled();
});

it('rejects weakened assertions and colliding replacements without dropping approved cases', async () => {
  for (const error of ['weaken', 'collide', 'version']) {
    const { ctx, suite, invoke, add, writes } = fixture(files('a'));
    ctx.request = 'full';
    ctx.automaticTests = true;
    const original = frozenVersion(files('a'));
    const proposal = add('a', error === 'version' ? '0'.repeat(64) : original);
    if (error === 'weaken') proposal.check.value = 500;
    if (error === 'collide') add('a', original).title = 'A different test';
    const result = await suite.run(ctx);
    expect(assess(scope, result.evidence)).toBe('action_required');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(writes).toEqual([]);
    expect(suite.store.view(ctx.assessment.id, true)?.cases[0]?.version).toBe(original);
  }
});

it('keeps replay independent of branches, the model and write permission', async () => {
  const { ctx, add, suite, db, invoke, writes, github } = fixture();
  add('contract');
  await suite.run(ctx);
  expect(writes).toEqual([]);
  const id = ctx.assessment.id;
  github.mockRejectedValue(Error('no branch'));
  const restarted = createRegressions({ config, store: { db } }, github);
  const replay = {
    ...ctx,
    automaticTests: true,
    assessment: { ...ctx.assessment, id: randomUUID() },
    replayOf: id,
    observations: [],
    proposals: [],
  };
  const result = await restarted.run(replay);
  expect(assess(scope, result.evidence)).toBe('success');
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(github).toHaveBeenCalledTimes(1);
  expect(invoke.mock.calls[0]).toEqual(invoke.mock.calls[1]);
  expect(suite.store.view(id, true)?.cases[0]?.version).toEqual(
    restarted.store.view(replay.assessment.id, true)?.cases[0]?.version,
  );
  expect(suite.store.view(id, true)?.cases[0]?.run?.id).not.toEqual(
    restarted.store.view(replay.assessment.id, true)?.cases[0]?.run?.id,
  );
  const other = await restarted.run({
    ...replay,
    assessment: { ...ctx.assessment, id: randomUUID(), scope: { ...scope, pr: 11 } },
  });
  expect(assess(scope, other.evidence)).toBe('action_required');
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('opens a separate regression PR only with fresh consent on each write and verifies its exact content', async () => {
  const { ctx, suite, add, writes, created } = fixture();
  add('verified');
  ctx.request = 'propose';
  const approval = vi.fn(async () => {});
  ctx.authorizeWrite = approval;
  const result = await suite.run(ctx);
  expect(result.proposal).toBe('https://github.com/test/widget/pull/12');
  expect(writes).toEqual(['/git/trees', '/git/commits', '/git/refs', '/pulls']);
  expect(approval).toHaveBeenCalledTimes(5);
  expect(created).toEqual(suite.store.view(ctx.assessment.id, true)?.cases[0]?.files);
  const revoked = fixture();
  revoked.ctx.automaticTests = true;
  revoked.add('revoked');
  revoked.ctx.authorizeWrite = async () => {
    throw Error('revoked');
  };
  const denied = await revoked.suite.run(revoked.ctx);
  expect(denied.proposal).toBeUndefined();
  expect(revoked.writes).toEqual([]);
  expect(assess(scope, denied.evidence)).toBe('success');
});

it('uses an equivalent trusted CI result once, waits for running jobs, never cites unrelated builds', async () => {
  const ci = {
    job: 'contracts',
    step: 'check',
    workflowBlob: base,
    command: 'node test',
    environment: 'ubuntu',
    inputs: 'abi',
  };
  const job: ActionsJob = {
    repository,
    head,
    job: 1,
    run: 1,
    event: 'push',
    attempt: 1,
    name: ci.job,
    workflow: 'ci.yml',
    checkout: 'head',
    url: 'https://github.com/test/widget/actions/runs/1/job/1',
    workflowBlob: ci.workflowBlob,
    environment: ci.environment,
    status: 'completed',
    conclusion: 'success',
    steps: [
      { name: 'check', number: 2, command: ci.command, inputs: ci.inputs, status: 'completed', conclusion: 'success' },
    ],
  };
  for (const mode of ['reuse', 'follow', 'wrong head', 'changed check']) {
    const { ctx, suite, invoke } = fixture(files('a', { ci }));
    ctx.ci = [structuredClone(job)];
    ctx.request = 'full';
    if (mode === 'follow') {
      ctx.ci[0]!.status = 'in_progress';
      Object.assign(ctx.ci[0]!.steps[0]!, { status: 'in_progress', conclusion: null });
    }
    if (mode === 'reuse') {
      ctx.ci = [];
      ctx.refreshCI = async () => [job];
    }
    if (mode === 'wrong head') ctx.ci[0]!.head = base;
    if (mode === 'changed check') ctx.changedPaths = [prefix('a') + 'check.json'];
    const result = await suite.run(ctx);
    expect(invoke).toHaveBeenCalledTimes(['reuse', 'follow'].includes(mode) ? 0 : 1);
    expect(assess(scope, result.evidence)).toBe(mode === 'follow' ? 'action_required' : 'success');
    if (mode === 'reuse') expect(result.evidence.observations[0]?.method).toBe('ci');
  }
});

it('loads a current approved Twright plan without importing the driver and checks independent visible labels', async () => {
  const root = await mkdtemp(join(tmpdir(), 'reviewed-test-'));
  const flow = 'twright/flows/status.flow.md',
    out = 'twright/plans/status/playwright.plan.json';
  const review = 'twright/reviews/status.json';
  const source: Record<string, string> = {
    'twright/config.yaml': 'target: {baseUrl: http://localhost:8001}',
    'package.json': JSON.stringify({ scripts: { start: 'node server.js' } }),
    [flow]:
      '---\nname: Status\n---\n## Steps\n1. Open status.\n## Expected Outcome\n- Show the status. `{"visible":"Ready","selector":"h1"}`',
    'status.mjs':
      "throw Error('controller must not import this module'); export function open(){} export function check(){}",
  };
  try {
    await mkdir(join(root, 'twright/flows'), { recursive: true });
    await mkdir(join(root, 'twright/plans/status'), { recursive: true });
    for (const [name, data] of Object.entries(source)) await writeFile(join(root, name), data);
    const { plan } = await createPlan(await loadWorkspace(root), {
      flow,
      out,
      driver: 'playwright',
      module: 'status.mjs',
      bindings: [{ use: 'open' }, { use: 'check' }],
    });
    for (const path of [out, review]) source[path] = await readFile(join(root, path), 'utf8');
    for (const mode of ['pass', 'fail', 'unreviewed', 'stale', 'wrong version', 'no labels']) {
      const files = { ...source };
      if (mode === 'stale') files['status.mjs'] += ' ';
      if (mode === 'unreviewed') delete files[review];
      const { ctx, suite, invoke } = fixture(files);
      ctx.request = 'full';
      invoke.mockImplementation(async (method, input) => ({
        id: randomUUID(),
        sha: head,
        method,
        input,
        runId: 1234,
        output: {
          version: mode === 'wrong version' ? '0'.repeat(64) : frozenVersion(source),
          items: plan.items.map((i) => ({
            id: i.id,
            evidence: 'Ready',
            labels: i.kind === 'check' && mode !== 'no labels' ? [mode === 'fail' ? 'Offline' : 'Ready'] : undefined,
          })),
        },
      }));
      const result = await suite.run(ctx);
      const expected = mode === 'pass' ? 'success' : mode === 'fail' ? 'failure' : 'action_required';
      expect(assess(scope, result.evidence), mode).toBe(expected);
      expect(invoke, mode).toHaveBeenCalledTimes(['unreviewed', 'stale'].includes(mode) ? 0 : 1);
      if (mode === 'fail') {
        expect(result.evidence.observations[0]).toMatchObject({ actual: 'Offline', method: 'test' });
        expect(suite.store.view(ctx.assessment.id, true)?.cases[0]).toMatchObject({
          id: 'flow:status',
          title: 'Status',
          status: 'failed',
          steps: [{ line: 5, status: 'passed' }],
        });
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('publishes already executed test bytes on explicit approval without launching another run', async () => {
  const { ctx, suite, add, invoke, created } = fixture();
  add('approved');
  const first = await suite.run(ctx);
  const id = ctx.assessment.id;
  const next = await suite.run({
    ...ctx,
    request: 'propose',
    previousId: id,
    assessment: { ...ctx.assessment, id: randomUUID() },
    observations: [],
    proposals: [],
  });
  expect(next.proposal).toContain('/pull/12');
  expect(created).toEqual(suite.store.view(id, true)?.cases[0]?.files);
  expect(next.evidence).toEqual(first.evidence);
  expect(invoke).toHaveBeenCalledTimes(1);
  const stale = await suite.run({
    ...ctx,
    request: 'propose',
    previousId: id,
    assessment: { ...ctx.assessment, id: randomUUID(), scope: { ...scope, head: base } },
  });
  expect(stale.proposal).toBeUndefined();
  expect(assess(scope, stale.evidence)).toBe('action_required');
  expect(invoke).toHaveBeenCalledTimes(1);
});

it('leaves empty native suites and forged source results blocked', async () => {
  const { ctx, suite, add, invoke } = fixture();
  const proposed = add('empty');
  proposed.save!.framework = 'native';
  proposed.save!.native = { runtime: 'python', source: 'import unittest' };
  invoke.mockImplementation(async (method, input) => ({
    method,
    input,
    id: randomUUID(),
    sha: head,
    runId: 3,
    output: { exit: 0, text: 'Ran 0 tests in 0.001s\nOK' },
  }));
  const result = await suite.run(ctx);
  expect(assess(scope, result.evidence)).toBe('action_required');
  expect(suite.store.view(ctx.assessment.id, true)?.cases[0]?.status).toBe('blocked');
});

it('shares the CI refresh across cases, follows exact job identities and blocks a replacement attempt', async () => {
  const inventory: Record<string, string> = {};
  const jobs: ActionsJob[] = [];
  for (let n = 0; n < 25; n++) {
    const ci = {
      job: 'tests',
      step: 'Check ' + n,
      workflowBlob: base,
      command: 'test ' + n,
      environment: 'linux',
      inputs: 'fixture',
    };
    Object.assign(inventory, files('id' + n, { ci }));
    jobs.push({
      repository,
      head,
      job: n + 1,
      run: 1,
      event: 'push',
      attempt: 1,
      name: ci.job,
      workflow: 'test.yml',
      checkout: 'head',
      url: 'https://github.com/' + repository + '/actions/runs/1/job/' + (n + 1),
      workflowBlob: base,
      environment: 'linux',
      status: 'in_progress',
      conclusion: null,
      steps: [
        { name: ci.step, number: 3, command: ci.command, inputs: ci.inputs, status: 'in_progress', conclusion: null },
      ],
    });
  }
  const { ctx, suite, invoke } = fixture(inventory);
  const refresh = vi.fn(async () => jobs);
  ctx.request = 'full';
  ctx.refreshCI = refresh;
  ctx.waitForCI = async (pending, update) => {
    expect(pending.questions.every((q) => q.gap)).toBe(true);
    expect(update(jobs)).toBe(true);
    const finished = structuredClone(jobs);
    finished[0]!.attempt++;
    for (const job of finished) {
      const result = { status: 'completed', conclusion: 'success' };
      Object.assign(job, result);
      Object.assign(job.steps[0]!, result);
    }
    expect(update(finished)).toBe(true);
  };
  const result = await suite.run(ctx);
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(invoke).not.toHaveBeenCalled();
  expect(result.evidence.observations).toHaveLength(24);
  expect(result.evidence.questions.filter((q) => q.gap)).toHaveLength(1);
  expect(suite.store.view(ctx.assessment.id, true)?.cases[0]?.status).toBe('blocked');
});
