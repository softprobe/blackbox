import { z } from 'zod';
import { type Assessment, attribution } from './qa-assessment.js';
import { type Citation, safe } from './review-evidence.js';

export type Query = (path: string, method?: string, body?: unknown) => Promise<unknown>;
type Summary = {
  assessment: Assessment;
  origin: string;
  locations: Record<string, Citation>;
  proposal?: string;
  previous?: string;
  waiting?: boolean;
};
const id = z.number().int().positive();
const segment = (s: string) => encodeURIComponent(s).replaceAll('(', '%28').replaceAll(')', '%29');
export function proposalLink(repository: string, url?: string) {
  const prefix = 'https://github.com/' + repository + '/pull/';
  if (url?.startsWith(prefix) && /^[1-9]\d*$/.test(url.slice(prefix.length))) return url;
}
const conclusions = {
  failure: 'Needs a fix',
  action_required: 'Unverified behavior',
  success: 'Verified for the reviewed scope',
  neutral: 'No applicable checks',
};

export function describe({ assessment: a, origin, locations, previous, proposal, waiting }: Summary) {
  const { repository, pr, head } = a.scope;
  const url = origin + '/qa/reviews/' + a.id;
  const title = waiting ? 'Waiting for CI' : conclusions[a.conclusion];
  const lines = ['**Twright · ' + title + '** · `' + head.slice(0, 12) + '`', ''];
  for (const finding of a.findings.slice(0, 10)) {
    lines.push(
      '### [' + safe(finding.title) + '](' + url + '?finding=' + segment(finding.id) + ')',
      safe(finding.impact),
      '',
    );
    for (const key of finding.observations.slice(0, 3)) {
      const o = a.observations.find((x) => x.id === key)!;
      if (o.method !== 'source' && o.run?.supports && finding.observations.includes(o.run.supports)) {
        const run = o.run;
        const params = new URLSearchParams({
          case: run.caseId,
          version: run.version,
          run: run.id,
          finding: finding.id,
        });
        if (run.step) params.set('step', String(run.step));
        lines.push('[Inspect test run](' + origin + '/qa/watch/' + a.id + '?' + params + ')');
        continue;
      }
      const q = a.questions.find((x) => x.id === o.question)!;
      const loc = locations[q.id] ?? (o.method === 'source' ? o : undefined);
      if (loc) {
        const path = loc.path.split('/').map(segment).join('/');
        lines.push(
          '[View changed code](https://github.com/' + repository + '/blob/' + head + '/' + path + '#L' + loc.line + ')',
        );
      }
      if (
        o.method === 'ci' &&
        o.evidence.startsWith('https://github.com/' + repository + '/actions/runs/') &&
        /^\d+\/job\/\d+#step:\d+:1$/.test(
          o.evidence.slice(('https://github.com/' + repository + '/actions/runs/').length),
        )
      )
        lines.push('[View CI step](' + o.evidence + ')');
      else if (o.method !== 'source') lines.push('Reproduce · ' + o.actions.map(safe).join(' → ').slice(0, 300));
      lines.push('Expected · ' + safe(q.expected), 'Observed · ' + safe(o.actual));
      const kind = attribution(a, key);
      if (kind === 'new_regression') lines.push('This behavior passed on the base revision.');
      if (kind === 'pre_existing') lines.push('The same failure occurred on the base revision.');
    }
    lines.push('Next · ' + safe(finding.next), '');
  }
  if (a.conclusion === 'success') {
    for (const o of a.observations.filter((o) => o.revision === head && o.verdict === 'passed').slice(0, 12))
      lines.push('Verified · ' + safe(a.questions.find((q) => q.id === o.question)!.expected) + ' → ' + safe(o.actual));
  }
  for (const q of a.questions.filter((q) => q.gap).slice(0, 8)) {
    const gap = q.gap!;
    lines.push(
      '**Unverified** · ' +
        safe(q.expected) +
        ' — ' +
        safe(gap.reason) +
        ' ' +
        safe(gap.owner) +
        ' · ' +
        safe(gap.action),
    );
  }
  lines.push('', '[Open PR review](' + url + ')');
  if (previous) lines.push('[Earlier review](' + origin + '/qa/reviews/' + previous + ')');
  if (proposalLink(repository, proposal)) lines.push('[Review proposed tests](' + proposal + ')');
  const marker = '<!-- twright-review:' + repository + '#' + pr + ' -->';
  const body = lines.join('\n');
  if (body.length > 58000) throw Error('Summary is too large');
  return { url, marker, body: marker + '\n' + body, title };
}

// Every retry reads back App-owned identifiers before considering a write.
export async function publish(
  summary: Summary,
  client: { query: Query; app: { slug: string; appId: number } },
  authorize: () => Promise<void>,
) {
  const { assessment: a } = summary;
  const { pr, head } = a.scope;
  const { query, app } = client;
  const { url, marker, body, title } = describe(summary);
  async function write(path: string, method: string, data: unknown) {
    await authorize();
    return query(path, method, data);
  }
  const checkSchema = z.object({
    id,
    head_sha: z.literal(head),
    external_id: z.literal(a.id),
    app: z.object({ id: z.literal(app.appId) }),
    status: z.string(),
    conclusion: z.string().nullish(),
    html_url: z.string(),
    output: z.object({ summary: z.string().nullish() }).optional(),
  });
  const checks = async () => {
    const all = [];
    for (let page = 1; ; page++) {
      const rows = z
        .object({ check_runs: z.array(z.unknown()) })
        .parse(
          await query('/commits/' + head + '/check-runs?filter=all&app_id=' + app.appId + '&per_page=100&page=' + page),
        ).check_runs;
      for (const row of rows) {
        const parsed = checkSchema.safeParse(row);
        if (parsed.success) all.push(parsed.data);
      }
      if (rows.length < 100) break;
      if (page >= 10) throw Error('Incomplete Check history');
    }
    if (all.length > 1) throw Error('Conflicting Checks');
    return all[0];
  };
  const comments = async () => {
    const schema = z.object({
      id,
      user: z.object({ type: z.literal('Bot'), login: z.literal(app.slug + '[bot]') }),
      body: z.string().startsWith(marker + '\n'),
      html_url: z.string(),
    });
    const all = [];
    for (let page = 1; ; page++) {
      const rows = z.array(z.unknown()).parse(await query('/issues/' + pr + '/comments?per_page=100&page=' + page));
      for (const row of rows) {
        const parsed = schema.safeParse(row);
        if (parsed.success) all.push(parsed.data);
      }
      if (rows.length < 100) break;
      if (page >= 10) throw Error('Incomplete comment history');
    }
    if (all.length > 1) throw Error('Conflicting review summaries');
    return all[0];
  };
  const check = await checks();
  const output = { title, summary: body };
  const status = summary.waiting ? 'in_progress' : 'completed';
  const matches = (value?: z.infer<typeof checkSchema>) =>
    value?.status === status &&
    (summary.waiting ? value.conclusion == null : value.conclusion === a.conclusion) &&
    value.output?.summary === body;
  if (!matches(check)) {
    const result = { status, ...(!summary.waiting && { conclusion: a.conclusion }), details_url: url, output };
    try {
      if (check) await write('/check-runs/' + check.id, 'PATCH', result);
      else
        await write('/check-runs', 'POST', {
          ...result,
          name: 'Twright QA · PR #' + pr,
          head_sha: head,
          external_id: a.id,
        });
    } catch {
      /* reconciliation below handles lost responses without repeating POST */
    }
  }
  const recorded = await checks();
  if (!recorded || !matches(recorded)) throw Error('Unconfirmed Check');
  const comment = await comments();
  if (comment?.body !== body) {
    try {
      if (comment) await write('/issues/comments/' + comment.id, 'PATCH', { body });
      else await write('/issues/' + pr + '/comments', 'POST', { body });
    } catch {
      /* confirm exact comment before completing publication */
    }
  }
  const posted = await comments();
  if (posted?.body !== body) throw Error('Unconfirmed PR comment');
  return { comment: posted.html_url, check: recorded.html_url };
}
