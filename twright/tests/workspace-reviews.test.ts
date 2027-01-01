import { beforeEach, expect, test, vi } from 'vitest';
import { workspaceReviews } from '../src/workspace-reviews.js';

const query = vi.hoisted(() => vi.fn());
const connect = vi.hoisted(() => vi.fn(async () => ({ query })));
vi.mock('../src/github-app.js', () => ({ connect }));
const head = 'a'.repeat(40);
const repo = 'owner/source';
const row = {
  number: 1,
  title: 'Orders',
  head: { sha: head, ref: 'qa/example', repo: { full_name: repo } },
  base: { sha: 'b'.repeat(40), ref: 'main' },
  state: 'open',
  draft: true,
  updated_at: 'now',
  body: 'Rule',
  html_url: 'https://example.org/',
};
beforeEach(() => vi.clearAllMocks());

test.each([undefined, 1])('lists only PR metadata with one read, PR filter %s', async (pr) => {
  query.mockResolvedValueOnce(pr ? row : [row]);
  const data = await (await workspaceReviews('app', repo, pr)).json();
  expect(connect).toHaveBeenCalledWith('app', repo, { pull_requests: 'read' });
  expect(query).toHaveBeenCalledTimes(1);
  expect(query).toHaveBeenCalledWith(pr ? '/pulls/1' : '/pulls?state=open&sort=updated&per_page=100');
  expect(data.reviews).toEqual([
    {
      number: 1,
      title: 'Orders',
      head,
      ref: 'qa/example',
      base: row.base.sha,
      baseRef: 'main',
      draft: true,
      state: 'open',
      updatedAt: 'now',
      url: 'https://github.com/owner/source/pull/1',
    },
  ]);
});
test.each([
  null,
  { full_name: 'fork/source' },
])('withholds a non-local branch from launch and test links', async (source) => {
  query.mockResolvedValueOnce({ ...row, head: { ...row.head, repo: source } });
  const data = await (await workspaceReviews('app', repo, 1)).json();
  expect(data.reviews[0].ref).toBeUndefined();
  expect(data.reviews[0].head).toBe(head);
});
test('rejects invalid inputs and mismatched pull requests', async () => {
  expect((await workspaceReviews('app', repo, -1)).status).toBe(400);
  expect(connect).not.toHaveBeenCalled();
  query.mockResolvedValueOnce(row);
  expect((await workspaceReviews('app', repo, 2)).status).toBe(502);
});
