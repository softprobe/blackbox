import { expect, it, vi } from 'vitest';
import { reviewChecks } from '../src/review-checks.js';

const head = 'a'.repeat(40);
const check = {
  head_sha: head,
  name: 'Checkout',
  status: 'completed',
  conclusion: 'success',
  output: { summary: 'private' },
};
it('provides only check labels and statuses for planning, excluding Twright and raw output', async () => {
  const query = vi
    .fn()
    .mockResolvedValue({ total_count: 2, check_runs: [check, { ...check, name: 'Twright QA / PR #20' }] });
  expect(await reviewChecks(query, head)).toEqual([{ name: 'Checkout', status: 'completed', conclusion: 'success' }]);
  expect(query).toHaveBeenCalledWith('/commits/' + head + '/check-runs?filter=latest&per_page=100');
});
it('leaves unavailable, incomplete and mixed-head CI unknown', async () => {
  expect(await reviewChecks(vi.fn().mockRejectedValue(Error('denied')), head)).toBeUndefined();
  for (const data of [
    { total_count: 2, check_runs: [check] },
    { total_count: 1, check_runs: [{ ...check, head_sha: 'b'.repeat(40) }] },
  ])
    expect(await reviewChecks(vi.fn().mockResolvedValue(data), head)).toBeUndefined();
});
