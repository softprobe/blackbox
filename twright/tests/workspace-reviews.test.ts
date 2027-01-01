import { expect, test, vi } from 'vitest';
import { workspaceReviews } from '../src/workspace-reviews.js';

const query = vi.hoisted(() => vi.fn());
vi.mock('../src/github-app.js', () => ({ connect: async () => ({ query }) }));
const head = 'a'.repeat(40),
  base = 'b'.repeat(40);
const row = {
  number: 1,
  title: 'Orders',
  head: { sha: head },
  base: { sha: base },
  user: { login: 'a' },
  state: 'open',
  updated_at: 'now',
  body: 'Rule',
  private_field: 'sensitive',
};
test('lists only PR metadata using URLs from the linked repository', async () => {
  query.mockResolvedValueOnce([row]);
  const res = await workspaceReviews('app', 'owner/source');
  const data = await res.json();
  expect(data.reviews).toEqual([
    {
      number: 1,
      title: 'Orders',
      head,
      base,
      author: 'a',
      state: 'open',
      updatedAt: 'now',
      url: 'https://github.com/owner/source/pull/1',
    },
  ]);
});
test('reports evidence for the current SHA and does not forward raw links', async () => {
  query
    .mockResolvedValueOnce(row)
    .mockResolvedValueOnce({
      total_count: 2,
      check_runs: [base, head].map((head_sha, id) => ({
        id: id + 1,
        head_sha,
        status: 'completed',
        conclusion: 'success',
        name: 'ci',
        details_url: 'https://example.org',
      })),
    })
    .mockResolvedValueOnce([{ id: 3, user: null, body: 'discussion' }]);
  const data = await (await workspaceReviews('app', 'owner/source', 1)).json();
  expect(query).toHaveBeenCalledWith('/commits/' + head + '/check-runs?per_page=100');
  expect(data.reviews[0].checks).toEqual([
    { name: 'ci', status: 'completed', conclusion: 'success', url: 'https://github.com/owner/source/runs/2' },
  ]);
  expect(data.reviews[0].comments[0].url).toBe('https://github.com/owner/source/pull/1#issuecomment-3');
  expect(data.checksError).toContain('part');
  expect(JSON.stringify(data)).not.toContain('sensitive');
});
test('missing CI and discussion stay unknown', async () => {
  query
    .mockResolvedValueOnce(row)
    .mockRejectedValueOnce(new Error('service'))
    .mockRejectedValueOnce(new Error('unavailable'));
  const data = await (await workspaceReviews('app', 'owner/source', 1)).json();
  expect(data.checksError).toBeTruthy();
  expect(data.commentsError).toBeTruthy();
  expect((await workspaceReviews('app', 'owner/source', -1)).status).toBe(400);
});
