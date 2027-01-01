import { z } from 'zod';
import { connect } from './github-app.js';

const number = z.number().int().positive();
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const pull = z.object({
  number,
  title: z.string(),
  head: z.object({
    sha,
    ref: z.string(),
    repo: z.object({ full_name: z.string() }).nullable(),
  }),
  base: z.object({ sha, ref: z.string() }),
  state: z.enum(['open', 'closed']),
  draft: z.boolean(),
  updated_at: z.string(),
});

// GitHub owns the conversation. Explorer needs only PR identity and revision metadata.
export async function workspaceReviews(credentials: string, repo: string, pr?: number) {
  if (pr !== undefined && !number.safeParse(pr).success) return new Response(null, { status: 400 });
  const { query } = await connect(credentials, repo, { pull_requests: 'read' });
  const rows =
    pr === undefined
      ? z.array(pull).parse(await query('/pulls?state=open&sort=updated&per_page=100'))
      : [pull.parse(await query('/pulls/' + pr))];
  if (pr !== undefined && rows[0]?.number !== pr) return new Response(null, { status: 502 });
  const reviews = rows.map((row) => ({
    number: row.number,
    title: row.title,
    head: row.head.sha,
    // A fork can have a branch with exactly the same name as a trusted branch.
    ref: row.head.repo?.full_name === repo ? row.head.ref : undefined,
    base: row.base.sha,
    baseRef: row.base.ref,
    state: row.state,
    draft: row.draft,
    updatedAt: row.updated_at,
    url: 'https://github.com/' + repo + '/pull/' + row.number,
  }));
  return Response.json({ reviews, more: rows.length === 100 });
}
