import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { type ActionsJob, matchCI, readActionsCI } from '../src/qa-ci.js';

const repository = 'owner/repo';
const head = '1'.repeat(40),
  base = '2'.repeat(40),
  pr = 12;
const path = '.github/workflows/ci.yml';
const body = `jobs:
  ui:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v6
        with:
          ref: \${{ github.event.pull_request.head.sha }}
      - name: Check Enter
        run: node check-enter.mjs
      - name: Check Escape
        run: node check-escape.mjs
`;
const run = {
  event: 'pull_request',
  id: 5,
  path,
  run_attempt: 2,
  head_sha: head,
  repository: { full_name: repository },
  head_repository: { full_name: repository },
  pull_requests: [{ number: pr, head: { sha: head }, base: { sha: base } }],
  status: 'completed',
  conclusion: 'success',
};
const job = {
  id: 11,
  run_id: 5,
  head_sha: head,
  run_attempt: 2,
  name: 'ui',
  status: 'completed',
  conclusion: 'success',
  labels: ['ubuntu-24.04'],
  steps: [
    { name: 'Run actions/checkout@v6', status: 'completed', conclusion: 'success', number: 2 },
    { name: 'Check Enter', status: 'completed', conclusion: 'success', number: 3 },
    { name: 'Check Escape', status: 'completed', conclusion: 'skipped', number: 4 },
  ],
};
function source(content: string) {
  return {
    type: 'file',
    path,
    sha: createHash('sha1')
      .update('blob ' + Buffer.byteLength(content) + '\0' + content)
      .digest('hex'),
    encoding: 'base64',
    content: Buffer.from(content).toString('base64'),
  };
}
function github(selected: object = job, branch = body, trusted = body, tracked: object = run) {
  return vi.fn(async (route: string) => {
    if (route === '/actions/runs?head_sha=' + head + '&per_page=100&page=1')
      return { total_count: 1, workflow_runs: [tracked] };
    if (route === '/actions/runs/5/attempts/2/jobs?per_page=100&page=1') return { total_count: 1, jobs: [selected] };
    if (route === '/contents/' + path + '?ref=' + head) return source(branch);
    if (route === '/contents/' + path + '?ref=' + base) return source(trusted);
    throw Error('Unexpected API call ' + route);
  });
}
const read = (...args: Parameters<typeof github>) => readActionsCI(github(...args), repository, head, pr, base);
function identity({ steps }: ActionsJob, index = 1) {
  const s = steps[index]!;
  return {
    repository,
    head,
    environment: 'ubuntu-24.04',
    workflowBlob: source(body).sha,
    job: 'ui',
    step: s.name,
    command: s.command!,
    inputs: s.inputs!,
  };
}
it('matches executed steps at the reviewed checkout, never the job conclusion or a skipped assertion', async () => {
  const jobs = await read();
  const first = jobs[0]!;
  const expected = identity(first);
  expect(first.checkout).toBe('head');
  expect(matchCI(jobs, expected)).toMatchObject({
    decision: 'reuse',
    url: 'https://github.com/owner/repo/actions/runs/5/job/11#step:3:1',
    key: 'owner/repo/5/2/11/3',
  });
  expect(matchCI(jobs, identity(first, 2)).decision).toBe('investigate');
  for (const patch of [
    { repository: 'fork/repo' },
    { head: base },
    { environment: 'macos' },
    { workflowBlob: 'other' },
    { inputs: 'other' },
    { command: 'other' },
    { step: 'other' },
  ]) {
    expect(matchCI(jobs, { ...expected, ...patch }).decision).toBe('investigate');
  }
  expect(matchCI(jobs, expected)).toEqual(matchCI(jobs, expected));
});
it('follows a pending step, links an existing failure and leaves conflicting observations open', async () => {
  const jobs = await read();
  const expected = identity(jobs[0]!);
  const update = (status: string, conclusion: string | null) =>
    read({ ...job, status, conclusion, steps: [job.steps[0], { ...job.steps[1], status, conclusion }] });
  expect(matchCI(await update('in_progress', null), expected).decision).toBe('follow');
  const failure = await update('completed', 'failure');
  expect(matchCI(failure, expected)).toMatchObject({ decision: 'reuse', step: { conclusion: 'failure' } });
  expect(matchCI([...jobs, ...failure], expected)).toMatchObject({ decision: 'investigate', reason: 'conflicting' });
  for (const state of ['cancelled', 'timed_out', 'skipped'])
    expect(matchCI(await update('completed', state), expected).decision).toBe('investigate');
});
it('keeps merge builds, workflow changes, untrusted scripts, failed setup and duplicate step names uncredited', async () => {
  const expected = identity((await read())[0]!);
  const merge = body.replace(/        with:\n +ref: .*\n/, '');
  const changed = body.replace('node check-enter.mjs', 'true');
  expect((await read(job, merge, merge))[0]?.checkout).toBe('merge');
  const untrusted = await read(job, changed);
  expect(untrusted[0]?.workflowBlob).toBeUndefined();
  for (const data of [
    untrusted,
    await read(job, merge, merge),
    await read({ ...job, steps: [{ ...job.steps[0], conclusion: 'failure' }, job.steps[1]] }),
    await read({ ...job, steps: [...job.steps, job.steps[1]] }),
    await read({ ...job, labels: ['macos-15'] }),
    await read(job, body, body, { ...run, pull_requests: [] }),
    await read(job, body, body, { ...run, head_repository: { full_name: 'fork/repo' } }),
  ])
    expect(matchCI(data, expected).decision).toBe('investigate');
  expect(await read(job, body, body, { ...run, head_sha: base })).toEqual([]);
  await expect(read({ ...job, run_attempt: 1 })).rejects.toThrow('another run');
  await expect(readActionsCI(async () => ({ total_count: 2, workflow_runs: [run] }), repository, head)).rejects.toThrow(
    'incomplete',
  );
});

it('fails closed on truncated inventories and deduplicates workflow reads across pages', async () => {
  const jobs = Array.from({ length: 101 }, (_, i) => ({ ...job, id: i + 1 }));
  const client = github();
  const query = vi.fn(async (path: string) => {
    if (path.includes('/jobs?'))
      return { total_count: 101, jobs: path.endsWith('page=1') ? jobs.slice(0, 100) : jobs.slice(100) };
    return client(path);
  });
  const inventory = await readActionsCI(query, repository, head, pr, base);
  expect(inventory).toHaveLength(101);
  expect(query).toHaveBeenCalledTimes(5);
  expect(inventory[100]?.job).toBe(101);
  const duplicate = async (path: string) =>
    path.endsWith('page=2') ? { total_count: 101, jobs: [jobs[0]] } : query(path);
  await expect(readActionsCI(duplicate, repository, head, pr, base)).rejects.toThrow('changed while reading');
});
