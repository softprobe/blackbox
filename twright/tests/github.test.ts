import { expect, it } from 'vitest';
import { bindSteps, githubRequest, verifySelection } from '../src/github.js';

const repo = 'example/shop';
const sha = 'a'.repeat(40);
const env = {
  GITHUB_EVENT_NAME: 'pull_request',
  GITHUB_REPOSITORY: repo,
  GITHUB_SHA: 'b'.repeat(40),
  GITHUB_RUN_ID: '13',
  GITHUB_RUN_ATTEMPT: '1',
};
const event = {
  repository: { full_name: repo },
  number: 9,
  pull_request: { base: { sha: env.GITHUB_SHA }, head: { sha, repo: { full_name: repo } } },
};

it('pins the PR head, rejects cross-repository events and refuses untrusted forks', () => {
  expect(githubRequest(env, event)).toMatchObject({ sha, pr: 9, repository: repo, suiteSha: env.GITHUB_SHA });
  expect(() => githubRequest({ ...env, GITHUB_REPOSITORY: 'else/where' }, event)).toThrow();
  expect(() =>
    githubRequest(env, {
      ...event,
      pull_request: { base: { sha: env.GITHUB_SHA }, head: { sha, repo: { full_name: 'fork/shop' } } },
    }),
  ).toThrow();
  expect(() => githubRequest({ ...env, GITHUB_EVENT_NAME: 'push' }, event)).toThrow();
});
it('pins the manual revision and keeps scope inside the suite', () => {
  const manual = { ...env, GITHUB_EVENT_NAME: 'workflow_dispatch' };
  const dispatch = (scope: string) => githubRequest(manual, { repository: event.repository, inputs: { scope } });
  expect(dispatch('twright/flows/payments')).toMatchObject({ sha: env.GITHUB_SHA, scope: 'twright/flows/payments' });
  for (const bad of ['../x', '/tmp/a', 'bad\n::warning::test', 'x/../y']) expect(() => dispatch(bad)).toThrow();
});
it('binds actions by step id and rejects omitted or extra actions and stale plans', () => {
  const seen = [{ flow: 'case', revision: sha, steps: ['open', 'close'] }];
  expect(bindSteps(seen, { s1: 'go', s2: 'stop' })[0]?.actions).toEqual(['go', 'stop']);
  for (const bad of [{ s1: 'go' }, { s1: 'go', s2: 'stop', s3: 'x' }, { s1: '', s2: 'stop' }])
    expect(() => bindSteps(seen, bad)).toThrow();
  const request = githubRequest(env, event);
  const selection = { request, cases: bindSteps(seen, { s1: 'go', s2: 'stop' }) };
  expect(() => verifySelection(selection, selection)).not.toThrow();
  expect(() => verifySelection(selection, { ...selection, request: { ...request, attempt: '2' } })).toThrow();
  expect(() => verifySelection(selection, { ...selection, cases: [] })).toThrow();
});

it('generates a pinned workflow without overwriting an existing file', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { parse } = await import('yaml');
  const { installWorkflow } = await import('../src/github.js');
  const root = await mkdtemp(join(tmpdir(), 'twright-workflow-'));
  try {
    await expect(installWorkflow(root, 'main')).rejects.toThrow();
    await installWorkflow(root, sha);
    await expect(installWorkflow(root, sha)).rejects.toThrow(/EEXIST/);
    const workflow = parse(await readFile(join(root, '.github/workflows/twright.yml'), 'utf8'));
    expect(Object.keys(workflow.on)).toEqual(['pull_request', 'workflow_dispatch']);
    expect(workflow.permissions).toEqual({ contents: 'read' });
    const steps = workflow.jobs.plan.steps;
    expect(workflow.jobs.check.needs).toBe('plan');
    expect(workflow.jobs.check.environment).toBeUndefined();
    expect(JSON.stringify(workflow.jobs.check)).not.toContain('CURSOR_API_KEY');
    expect(steps.find((s: any) => s.with?.repository === 'softprobe/blackbox').with.ref).toBe(sha);
    expect(steps.findIndex((s: any) => s.run?.includes('install-cursor.sh'))).toBeGreaterThan(0);
    expect(steps.filter((s: any) => s.env?.CURSOR_API_KEY)).toHaveLength(1);
    expect(steps.find((s: any) => s.env?.CURSOR_API_KEY).run).toContain('github plan');
    expect(workflow.jobs.check.steps.find((s: any) => s.run?.includes('github run')).env).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('blocks a green verdict if any approved observation was skipped, changed or removed', async () => {
  const { checkEvidence } = await import('../src/github.js');
  const item = { id: 'case#paid', kind: 'check', assertion: { visible: 'Paid' } };
  const observed = { ...item, status: 'passed', outcome: { status: 'passed', expected: item.assertion } };
  expect(checkEvidence([item], [observed], true)).toEqual([{ id: item.id, status: 'passed' }]);
  for (const bad of [
    [],
    [observed, observed],
    [{ ...observed, status: 'skipped' }],
    [{ ...observed, outcome: { status: 'passed', expected: { visible: 'Declined' } } }],
    [{ ...observed, id: 'other' }],
  ]) {
    expect(() => checkEvidence([item], bad, true)).toThrow();
  }
});
