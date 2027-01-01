import { z } from 'zod';
import type { connect } from './github-app.js';
import { digest } from './qa-hosting.js';

type Client = Awaited<ReturnType<typeof connect>>;
const id = z.number().int().positive();
const comment = z.object({
  id,
  body: z.string(),
  issue_url: z.string(),
  user: z.object({ login: z.string() }),
  performed_via_github_app: z.object({ id }).nullish(),
});
const edits = new Map<string, Promise<number>>();

export function publicText(value: string) {
  // Never carry raw URLs, credential-like strings or active GitHub syntax into a public summary.
  if (
    /https?:\/\/|\b(?:bearer|authorization|password|api[_ -]?key|secret|token)\b\s*[:= ]|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]+|[\w-]{40,}/i.test(
      value,
    )
  )
    return 'Review the private recording';
  return value
    .replace(/[^\p{L}\p{N} .,:$()_-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 320);
}

export function checkedLink(link: string) {
  const url = new URL(link);
  if (
    !/^https:\/\/[a-z0-9.-]+(:[0-9]+)?$/.test(url.origin) ||
    !/^\/(?:runs\/|explorer\?twright=runs&run=)[0-9a-f]{32}$/.test(link.slice(url.origin.length)) ||
    !link.startsWith(url.origin)
  )
    throw Error('Invalid dashboard link.');
  return link;
}

type CheckTarget = { repository: string; pr: number; checkId: string; head: string; build: string };
export async function checkIdentity(
  { query, app }: Pick<Client, 'query' | 'app'>,
  { head, build, pr, checkId }: CheckTarget,
) {
  z.object({
    app: z.object({ id: z.literal(app.appId) }),
    head_sha: z.literal(head),
    external_id: z.union([
      z.literal('twright/qa/' + pr + '/' + head + '/head'),
      z.literal('twright/qa/' + pr + '/' + head + '/' + build),
    ]),
  }).parse(await query('/check-runs/' + checkId));
}

// GitHub has no upsert for issue comments. Serialize every writer to this PR in
// the controller, including a second delivery racing the initial list request.
export async function publishComment(
  client: Pick<Client, 'query' | 'app'>,
  target: CheckTarget,
  text: string,
  current: () => Promise<unknown>,
) {
  const { query, app } = client;
  const { repository, pr, checkId } = target;
  const issue = 'https://api.github.com/repos/' + repository + '/issues/' + pr;
  const route = '/issues/' + pr + '/comments';
  const body = '<!-- twright-qa ' + checkId + ' ' + digest(text) + ' -->\n' + text;
  function owned(c: z.infer<typeof comment>) {
    return (
      c.issue_url === issue &&
      c.user.login === app.slug + '[bot]' &&
      (!c.performed_via_github_app || c.performed_via_github_app.id === app.appId)
    );
  }
  async function upsert() {
    let existing: z.infer<typeof comment> | undefined;
    for (let page = 1; ; page++) {
      const comments = z.array(z.unknown()).parse(await query(route + '?per_page=100&page=' + page));
      for (const raw of comments) {
        const parsed = comment.safeParse(raw);
        if (!parsed.success || !owned(parsed.data)) continue;
        const c = parsed.data;
        const marker = /^<!-- twright-qa (\d+) ([a-f0-9]{64}) -->\n/.exec(c.body);
        // Adopt previous integrated summaries, never the CLI's checkbox reviews.
        const old = /^<!-- twright-review (\d+) [a-f0-9]{64} -->\n/.exec(c.body);
        if (
          !marker &&
          !(old && c.body.includes('[View run in Twright](') && !c.body.includes('Add as regression test'))
        )
          continue;
        if (marker && digest(c.body.slice(marker[0].length)) !== marker[2]) throw Error('Review comment was edited.');
        if (BigInt((marker ?? old)![1]!) > BigInt(checkId)) throw Error('A newer investigation was published.');
        if (!existing || c.id > existing.id) existing = c;
      }
      if (comments.length < 100) break;
    }
    const endpoint = existing ? '/issues/comments/' + existing.id : route;
    if (existing) {
      const fresh = comment.parse(await query(endpoint));
      if (!owned(fresh) || fresh.id !== existing.id || fresh.body !== existing.body)
        throw Error('Review comment changed before publication.');
    }
    await current();
    if (existing?.body === body) return existing.id;
    const written = comment.parse(await query(endpoint, existing ? 'PATCH' : 'POST', { body }));
    if (!owned(written) || written.body !== body || (existing && written.id !== existing.id))
      throw Error('Could not verify App comment.');
    return written.id;
  }
  const work = (edits.get(issue) ?? Promise.resolve()).then(upsert, upsert);
  edits.set(issue, work);
  try {
    return await work;
  } finally {
    if (edits.get(issue) === work) edits.delete(issue);
  }
}
