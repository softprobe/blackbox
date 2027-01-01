import { z } from 'zod';
import { connect } from './github-app.js';

const number = z.number().int().positive();
const commit = z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/) });
const author = z.object({ login: z.string() }).nullable();
const pull = z.object({
  number,
  title: z.string(),
  head: commit,
  base: commit,
  user: author,
  state: z.string(),
  updated_at: z.string(),
  body: z.string().nullable(),
});
const checkRuns = z.object({
  total_count: z.number().int().nonnegative(),
  check_runs: z.array(
    z.object({
      id: number,
      name: z.string(),
      head_sha: commit.shape.sha,
      status: z.string(),
      conclusion: z.string().nullable(),
    }),
  ),
});
const discussion = z.array(z.object({ id: number, user: author, body: z.string() }));

// No raw App response, direct object URL, or CI log crosses the workspace boundary.
export async function workspaceReviews(credentials: string, repo: string, pr?: number) {
  if (pr !== undefined && !number.safeParse(pr).success) return new Response(null, { status: 400 });
  const root = 'https://github.com/' + repo;
  function summary(row: z.infer<typeof pull>) {
    return {
      number: row.number,
      title: row.title,
      head: row.head.sha,
      base: row.base.sha,
      author: row.user?.login ?? 'Deleted user',
      state: row.state,
      updatedAt: row.updated_at,
      url: root + '/pull/' + row.number,
    };
  }
  const { query } = await connect(credentials, repo, { pull_requests: 'read', ...(pr ? { checks: 'read' } : {}) });
  if (pr === undefined) {
    const rows = z.array(pull).parse(await query('/pulls?state=open&sort=updated&per_page=100'));
    return Response.json({ reviews: rows.map(summary), more: rows.length === 100 });
  }
  const row = pull.parse(await query('/pulls/' + pr));
  if (row.number !== pr) return new Response(null, { status: 502 });
  const info = summary(row);
  const [jobs, comments] = await Promise.all([
    query('/commits/' + info.head + '/check-runs?per_page=100')
      .then((data) => checkRuns.parse(data))
      .catch(() => null),
    query('/issues/' + pr + '/comments?per_page=100')
      .then((data) => discussion.parse(data))
      .catch(() => null),
  ]);
  const checks =
    jobs?.check_runs
      .filter((c) => c.head_sha === info.head)
      .map((c) => ({
        name: c.name,
        status: c.status,
        conclusion: c.conclusion,
        url: root + '/runs/' + c.id,
      })) ?? [];
  return Response.json({
    reviews: [
      {
        ...info,
        body: row.body ?? '',
        checks,
        comments:
          comments?.map((c) => ({
            author: c.user?.login ?? 'Deleted user',
            body: c.body,
            url: info.url + '#issuecomment-' + c.id,
          })) ?? [],
      },
    ],
    checksError: !jobs
      ? 'GitHub checks are unavailable.'
      : jobs.total_count !== checks.length
        ? 'Only part of the check history is available.'
        : undefined,
    commentsError: !comments
      ? 'GitHub discussion is unavailable.'
      : comments.length === 100
        ? 'Showing the first 100 comments.'
        : undefined,
  });
}
