import { expect, it } from 'vitest';
import { candidate, explore, observation, sameBuild, validateProbe, verifyPair } from '../src/github-qa.js';

const sha = 'a'.repeat(40);
const pull = { number: 42, draft: false, state: 'open', head: { sha, repo: { full_name: 'shop/app' } }, base: { sha } };
const good = {
  verdict: 'mismatch',
  session: 'one',
  trace: '1'.repeat(64),
  facts: { status: 200, modal: 'Failure' },
  deliveries: [{ traceId: 'a'.repeat(32), selected: 'a'.repeat(64), delivered: 'a'.repeat(64) }],
};
it('coalesces PR heads, ignoring forks, drafts and closed PRs', () => {
  const seen = new Set<string>();
  expect(candidate('shop/app', pull, seen)).toBe(true);
  seen.add('42/' + sha);
  expect(candidate('shop/app', pull, seen)).toBe(false);
  expect(candidate('shop/app', { ...pull, head: { ...pull.head, sha: 'b'.repeat(40) } }, seen)).toBe(true);
  for (const p of [
    { ...pull, draft: true },
    { ...pull, state: 'closed' },
  ])
    expect(candidate('shop/app', p, new Set())).toBe(false);
  expect(candidate('other/app', pull, new Set())).toBe(false);
});
it('does not claim a different deployed source tree was tested', () => {
  expect(sameBuild(['app'], [{ path: 'app', sha }], [{ path: 'app', sha }])).toBe(true);
  expect(sameBuild(['app'], [{ path: 'app', sha }], [{ path: 'app', sha: 'b'.repeat(40) }])).toBe(false);
  expect(sameBuild(['app'], [], [])).toBe(false);
});
it('requires two independent matching observations and verified receipts', () => {
  const first = observation.parse(good);
  const second = observation.parse({
    ...good,
    session: 'two',
    trace: '2'.repeat(64),
    deliveries: [{ ...good.deliveries[0], traceId: 'b'.repeat(32) }],
  });
  expect(verifyPair(first, second)).toBe(true);
  for (const change of [
    { session: first.session },
    { verdict: 'matched' as const },
    { trace: first.trace },
    { deliveries: first.deliveries },
    { facts: { status: 500 } },
  ])
    expect(verifyPair(first, { ...second, ...change })).toBe(false);
  expect(() =>
    observation.parse({ ...good, deliveries: [{ ...good.deliveries[0], delivered: 'e'.repeat(64) }] }),
  ).toThrow();
  expect(() => observation.parse({ ...good, deliveries: [] })).toThrow();
});
it('blocks an unsupported action, invented UI text and injected Markdown', () => {
  const actions = [{ steps: ['open'], target: 'retrieve', effects: ['normal'] }];
  const p = {
    title: 'Open',
    steps: [{ action: 'open', text: 'Open the order' }],
    expected: 'Receipt shows',
    visible: 'Receipt',
    target: 'retrieve',
    effect: 'normal',
  };
  expect(validateProbe(p, actions, 'Receipt')).toEqual(p);
  for (const c of [
    { title: 'A\n## Setup' },
    { steps: [{ action: 'exec', text: 'Do something' }] },
    { effect: 'unknown' },
    { visible: 'Made up' },
  ])
    expect(() => validateProbe({ ...p, ...c }, actions, 'Receipt')).toThrow();
});

it('feeds first-hand observations to Cursor after a fresh replay, never sends driver files', async () => {
  const config = {
    repository: 'shop/app',
    revision: sha,
    roots: ['app'],
    source: ['app/index.js'],
    command: ['secret-driver'],
    guide: 'Order lookup',
    operations: [{ steps: ['open'], target: 'retrieve', effects: ['normal', 'timeout'] }],
  };
  const p = {
    title: 'Open',
    steps: [{ action: 'open', text: 'Open order' }],
    expected: 'Receipt',
    visible: 'Receipt',
    target: 'retrieve',
    effect: 'normal',
  };
  const scripts = [p, p, { ...p, effect: 'timeout', visible: 'Timeout' }];
  const invocations: string[] = [];
  const prompts: string[] = [];
  const reports = await explore(
    config,
    'Check lookup',
    { files: { 'app/index.js': 'Receipt Timeout' }, diff: [] },
    async (probe) => {
      invocations.push(probe.effect);
      const n = String(invocations.length);
      return observation.parse({
        ...good,
        session: n,
        trace: n.repeat(64),
        verdict: n === '3' ? 'matched' : 'mismatch',
        deliveries: [{ ...good.deliveries[0], traceId: n.repeat(32) }],
      });
    },
    async (request) => {
      prompts.push(request);
      return scripts.shift();
    },
  );
  expect(invocations).toEqual(['normal', 'normal', 'timeout']);
  expect(reports[0]?.repeat?.trace).not.toEqual(reports[0]?.first.trace);
  expect(prompts[0]).not.toContain('Failure');
  expect(prompts[1]).toContain('Failure');
  expect(prompts.join('')).not.toContain('secret-driver');
});

it('requires the actual deployment revision on a per-PR preview', async () => {
  const { verifyBuild } = await import('../src/github-qa.js');
  expect(() => verifyBuild('head', sha, undefined)).toThrow();
  expect(() => verifyBuild('head', sha, 'b'.repeat(40))).toThrow();
  expect(() => verifyBuild('head', sha, sha)).not.toThrow();
  expect(() => verifyBuild(sha, 'b'.repeat(40), sha)).not.toThrow();
  expect(() => verifyBuild(sha, 'b'.repeat(40), 'c'.repeat(40))).toThrow();
});

it('processes a GitHub event once and investigates an updated head', async () => {
  const { pollPulls } = await import('../src/github-qa.js');
  const seen = new Set<string>();
  const observed: string[] = [];
  const next = { ...pull, head: { ...pull.head, sha: 'c'.repeat(40) } };
  const review = async (p: typeof pull) => {
    observed.push(p.head.sha);
  };
  await pollPulls('shop/app', [pull, { ...pull, number: 51, draft: true }], seen, review);
  await pollPulls('shop/app', [pull], seen, review);
  await pollPulls('shop/app', [next], seen, review);
  expect(observed).toEqual([sha, next.head.sha]);
});
