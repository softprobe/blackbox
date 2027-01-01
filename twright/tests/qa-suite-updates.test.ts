import { expect, it, vi } from 'vitest';
import { validateProbe } from '../src/github-qa.js';
import { planSuite } from '../src/qa-suite.js';

const path = 'twright/regressions/0123456789abcdef';
const second = 'twright/regressions/123456789abcdef0';
const probe = validateProbe({
  markdown: '---\nname: Receipt\n---\n\n## Steps\n1. Submit.\n\n## Expected Outcome\n- Receipt.',
  driver: 'native',
  injection: 'callback',
  handlers: ['submit'],
  deliveries: [{ operation: 'submit', outcome: 200 }],
  visible: 'Receipt',
});
const suite = [
  { path, probe, markdown: probe.markdown },
  { path: second, markdown: 'unbound' },
];
const plan = (answer: unknown) => planSuite(suite, 'extend', 'Review', [], {}, async () => answer, true);
const additions = ['Verify revised receipt text', 'Cover offline submission'];

it('preserves separate objectives for new coverage and updates to an exact runnable package', async () => {
  const updates = [path, null];
  expect(await plan({ additions, reuse: [], updates })).toMatchObject({ additions, updates });
  expect((await plan({ additions, reuse: [] })).updates).toBeUndefined();
  const ask = vi.fn();
  const replay = await planSuite(suite, 'saved', 'Replay', [], {}, ask, true);
  expect(replay.reuse).toEqual([{ path, probe }]);
  expect(replay.additions).toEqual([]);
  expect(ask).not.toHaveBeenCalled();
});

it('rejects missing, duplicate, overlapping, non-runnable and unknown revision targets', async () => {
  for (const updates of [
    [],
    [path],
    [path, null, null],
    [path, path],
    [null, second],
    ['twright/regressions/aaaaaaaaaaaaaaaa', null],
    ['../outside', null],
  ]) {
    await expect(plan({ additions, reuse: [], updates })).rejects.toThrow();
  }
  await expect(plan({ additions, reuse: [path], updates: [path, null] })).rejects.toThrow();
});

it('includes checks from the reviewed commit in the planning input and excludes them from saved runs', async () => {
  const checks = [
    { name: 'API', status: 'completed', conclusion: 'success' },
    { name: 'Checkout', status: 'in_progress', conclusion: null },
  ];
  const ask = vi.fn(async (prompt: string) => {
    expect(JSON.parse(prompt.split('\n').at(-1)!)).toMatchObject({ checks });
    return { reuse: [path], additions: [] };
  });
  await planSuite(suite, 'extend', 'Review', [], {}, ask, true, checks);
  await planSuite(suite, 'saved', 'Replay', [], {}, ask, true, checks);
  expect(ask).toHaveBeenCalledOnce();
});
