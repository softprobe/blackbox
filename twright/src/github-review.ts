import { lstat, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { z } from 'zod';
import { connect } from './github-app.js';
import { comparable, observation, profile, validateProbe, verifyPair } from './github-qa.js';
import { dashboardId, digest, hostVideos } from './qa-hosting.js';
import { loadCase, propose, regressionFiles } from './qa-regression.js';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const number = z.number().int().positive();
type Client = Awaited<ReturnType<typeof connect>>;
const json = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, 'utf8'));
const exists = async (path: string) =>
  lstat(path).then(
    (s) => s.isFile(),
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return false;
      throw err;
    },
  );
const stateSchema = z.object({ comment: number, report: z.string(), body: z.string() });
const choice = (i: number) => '- [ ] **Add as regression test** · scenario ' + (i + 1);

export function selected(before: string, after: string, count: number) {
  const indexes: number[] = [];
  let expected = before;
  for (let i = 0; i < count; i++) {
    const original = choice(i);
    const checked = original.replace('[ ]', '[x]');
    if (before.includes(original) && after.includes(checked)) {
      indexes.push(i);
      expected = expected.replace(original, checked);
    }
  }
  if (expected !== after) throw Error('Only the original review checkboxes can be selected.');
  return indexes;
}

export function readReport(raw: unknown, repo: string) {
  const parsed = z
    .object({
      repository: z.literal(repo),
      pr: number,
      head: sha,
      build: sha,
      base: sha.optional(),
      origins: z.array(z.string()).optional(),
      check: z.string(),
      entries: z
        .array(
          z.object({
            probe: z.object({ title: z.string(), steps: z.array(z.string()) }).passthrough(),
            first: observation,
            repeat: observation.optional(),
            baseline: observation.optional(),
          }),
        )
        .min(1)
        .max(4),
    })
    .parse(raw);
  const entries = parsed.entries.map(({ probe, first, repeat, baseline }) => {
    const { title, steps, ...source } = probe;
    const validated = validateProbe(source);
    if (repeat && !verifyPair(first, repeat)) throw Error('Unverified result.');
    for (const run of [first, repeat])
      if (
        run &&
        ((run.build && run.build !== parsed.build) ||
          JSON.stringify(run.facts.upstream) !== JSON.stringify(validated.deliveries))
      )
        throw Error('Evidence does not match the proposed test.');
    if (
      baseline &&
      (first.verdict !== 'mismatch' ||
        !parsed.base ||
        parsed.base !== baseline.build ||
        !isDeepStrictEqual(baseline.facts.upstream, validated.deliveries) ||
        !comparable(first, baseline))
    )
      throw Error('Unverified base comparison.');
    return { probe: validated, first, repeat, baseline };
  });
  const prefix = 'https://github.com/' + repo + '/runs/';
  if (!parsed.check.startsWith(prefix) || !/^\d+$/.test(parsed.check.slice(prefix.length)))
    throw Error('Invalid Check URL.');
  return { ...parsed, entries, checkId: parsed.check.slice(prefix.length) };
}
type Report = ReturnType<typeof readReport>;

function playback(videos: { run: number; url: string }[]) {
  return [
    '### Browser recordings · sign-in required',
    '',
    videos.map((v) => '[Play run ' + v.run + '](' + v.url + ')').join(' · '),
    '',
    'Recordings expire after seven days.',
  ].join('\n');
}

export function summary(report: Report, videos: { run: number; url: string }[], testPR?: number, offer = true) {
  const cleaned = (text: string) =>
    text
      .replace(/[^a-zA-Z0-9 .,:$()_-]/g, ' ')
      .replace(/\s+/g, ' ')
      .slice(0, 180);
  const failed = report.entries.filter((e) => e.first.verdict === 'mismatch').length;
  const lines = [
    '<!-- twright-review ' + report.checkId + ' ' + digest(JSON.stringify(report)) + ' -->',
    '## Twright QA · ' + (failed ? failed + ' ' + (failed === 1 ? 'failure' : 'failures') : 'All experiments matched'),
    '',
    '[View check](' +
      report.check +
      ') · Tested `' +
      report.head.slice(0, 12) +
      (report.entries.some((e) => e.baseline)
        ? '` · Compared with base `' + report.base!.slice(0, 12) + '`'
        : '` · Observations may predate this change.'),
  ];
  for (const [i, { probe, first, baseline }] of report.entries.entries()) {
    const { facts } = first;
    lines.push(
      '',
      '### ' + (i + 1) + '. ' + cleaned(probe.title),
      '',
      first.verdict === 'mismatch' ? '**Failed**' : '**Matched**',
      '',
      'Expected visible text · ' + cleaned(probe.visible),
      '',
      'Arex · ' +
        probe.deliveries.map((d) => d.operation + ' ' + d.outcome).join(' → ') +
        ' · HTTP ' +
        (facts.responses?.join(' → ') || facts.status),
    );
    if (facts.exception) lines.push('', 'Uncaught browser exception · ' + cleaned(facts.exception));
    else if (first.verdict === 'mismatch') lines.push('', 'Observed · ' + cleaned(facts.modal));
    if (baseline)
      lines.push(
        '',
        baseline.verdict === 'matched'
          ? '**New regression** · The same test passed on the base.'
          : '**Pre-existing failure** · The base reproduced the same symptom.',
      );
    if (!testPR && offer) lines.push('', choice(i));
  }
  if (videos.length) lines.push('', playback(videos));
  if (testPR)
    lines.push(
      '',
      '[Review regression PR #' +
        testPR +
        '](https://github.com/' +
        report.repository +
        '/pull/' +
        testPR +
        ') · Select its branch in **Saved regressions** to replay without generating tests.',
    );
  else if (offer)
    lines.push('', 'Maintainers can select a test above to open a separate regression PR against this branch.');
  return lines.join('\n');
}

async function live(query: Client['query'], report: Report, compareBase = false) {
  const result = z
    .object({
      state: z.literal('open'),
      draft: z.literal(false),
      ...(compareBase ? { base: z.object({ sha: z.literal(report.base!) }) } : {}),
      head: z.object({
        sha: z.literal(report.head),
        ref: z.string(),
        repo: z.object({ full_name: z.literal(report.repository) }),
      }),
    })
    .safeParse(await query('/pulls/' + report.pr));
  if (!result.success) throw Error('Stale review. Run QA on the current same-repository head.');
  return result.data.head.ref;
}

export async function automaticReview(
  credentials: string,
  repository: string,
  raw: unknown,
  dashboard: string,
  signal: AbortSignal,
) {
  const report = readReport(raw, repository);
  const generated = report.entries.filter((_, i) => report.origins?.[i] === 'Cursor').map((e) => e.probe);
  if (
    !report.base ||
    report.origins?.length !== report.entries.length ||
    report.origins.some((origin) => origin !== 'Cursor' && !/^twright\/regressions\/[a-f0-9]{16}$/.test(origin))
  )
    throw Error('Incomplete cloud investigation.');
  signal.throwIfAborted();
  const writer = await connect(credentials, repository, {
    pull_requests: 'write',
    contents: generated.length ? 'write' : 'read',
  });
  const query: Client['query'] = async (path, method, body) => {
    signal.throwIfAborted();
    return writer.query(path, method, body);
  };
  const base = await live(query, report, true);
  let testPR: number | undefined;
  if (generated.length) {
    testPR = await propose(query, repository, report.pr, report.head, base, generated, dashboard);
    const saved = z
      .object({
        state: z.literal('open'),
        base: z.object({ ref: z.literal(base), sha: z.literal(report.head) }),
        head: z.object({ sha, repo: z.object({ full_name: z.literal(repository) }) }),
      })
      .parse(await query('/pulls/' + testPR));
    z.object({ parents: z.array(z.object({ sha: z.literal(report.head) })).length(1) }).parse(
      await query('/git/commits/' + saved.head.sha),
    );
    for (const probe of generated) {
      const id = digest(JSON.stringify(regressionFiles(probe))).slice(0, 16);
      const actual = validateProbe(await loadCase(query, saved.head.sha, 'twright/regressions/' + id));
      if (!isDeepStrictEqual(actual, probe)) throw Error('Test PR did not preserve the executed case.');
    }
  }
  await live(query, report, true);
  const body = summary(report, [], testPR, false).replace(
    '[View check](',
    '[View run in Twright](' + dashboard + ') · [View check](',
  );
  const comment = z
    .object({
      id: number,
      body: z.literal(body),
      user: z.object({ login: z.literal(writer.app.slug + '[bot]') }),
      issue_url: z.literal('https://api.github.com/repos/' + repository + '/issues/' + report.pr),
    })
    .parse(await query('/issues/' + report.pr + '/comments', 'POST', { body }));
  return { comment: comment.id, testPR };
}

export async function approved(client: Client, node: string, body: string) {
  const result = await client.graphql('query($id:ID!){node(id:$id){... on IssueComment { body editor { login } }}}', {
    id: node,
  });
  const { editor } = z
    .object({
      data: z.object({
        node: z.object({ body: z.literal(body), editor: z.object({ login: z.string().regex(/^[a-zA-Z0-9-]+$/) }) }),
      }),
    })
    .parse(result).data.node;
  const actor = z
    .object({ permission: z.string(), user: z.object({ login: z.literal(editor.login), type: z.literal('User') }) })
    .parse(await client.query('/collaborators/' + editor.login + '/permission'));
  if (!['admin', 'maintain', 'write'].includes(actor.permission)) throw Error('Requires a repository maintainer.');
}

export async function review(
  credentials: string,
  repo: string,
  directory: string,
  publisher?: string,
  refresh = false,
): Promise<void> {
  const raw = await json(join(directory, 'report.json'));
  const report = readReport(raw, repo);
  const fingerprint = digest(JSON.stringify(report));
  const path = join(directory, 'review.json');
  const state = (await exists(path)) ? stateSchema.parse(await json(path)) : undefined;
  if (state && state.report !== fingerprint) throw Error('Reviewed evidence changed.');
  const client = await connect(credentials, repo, {
    pull_requests: 'read',
    contents: 'read',
    checks: publisher && !state ? 'write' : 'read',
  });
  const { app, query } = client;
  const commentClient = () => connect(credentials, repo, { pull_requests: 'write', contents: 'read' });
  const route = '/issues/' + report.pr + '/comments';
  const comment = z.object({
    id: number,
    node_id: z.string(),
    body: z.string(),
    user: z.object({ login: z.string() }),
    issue_url: z.string(),
    html_url: z.string(),
  });
  const ours = (c: z.infer<typeof comment>) =>
    c.user.login === app.slug + '[bot]' &&
    c.issue_url === 'https://api.github.com/repos/' + repo + '/issues/' + report.pr;
  const save = async (id: number, body: string) =>
    writeFile(path, JSON.stringify({ comment: id, report: fingerprint, body }) + '\n', { mode: 0o600 });
  const withLink = (body: string, url: string) =>
    body.replace('[View check](', () => '[View run in Twright](' + url + ') · [View check](');
  async function dashboard(id: number, body: string, videos?: { run: number; url: string }[]) {
    if (!publisher) return;
    const { publishDashboard } = await import('./qa-dashboard.js');
    const url = await publishDashboard(
      directory,
      repo,
      publisher,
      raw,
      videos ?? (await hostVideos(directory, repo, publisher)),
      { comment: id, body },
    );
    const link = '[View run in Twright](' + url + ')';
    if (!body.includes(link)) {
      const endpoint = '/issues/comments/' + id;
      const before = comment.parse(await query(endpoint));
      if (
        !ours(before) ||
        before.body !== body ||
        !body.includes('[View check](') ||
        body.includes('[View run in Twright](')
      )
        throw Error('Review changed before dashboard publication.');
      await live(query, report);
      const next = withLink(body, url);
      const changed = comment.parse(await (await commentClient()).query(endpoint, 'PATCH', { body: next }));
      if (!ours(changed) || changed.body !== next) throw Error('Could not verify dashboard link.');
      await save(id, next);
    }
    process.stdout.write(url + '\n');
  }
  if (!state) {
    await live(query, report);
    const check = z
      .object({
        output: z.object({ title: z.string(), summary: z.string() }).optional(),
        app: z.object({ id: z.literal(app.appId) }),
        head_sha: z.literal(report.head),
        status: z.literal('completed'),
        conclusion: z.literal(report.entries.some((e) => e.first.verdict === 'mismatch') ? 'failure' : 'success'),
        external_id: z.union([
          z.literal('twright/qa/' + report.pr + '/' + report.head + '/' + report.build),
          z.literal('twright/qa/' + report.pr + '/' + report.head + '/head'),
        ]),
      })
      .parse(await query('/check-runs/' + report.checkId));
    const videos = publisher ? await hostVideos(directory, repo, publisher) : [];
    if (
      publisher &&
      videos.length < report.entries.reduce((n, e) => n + 1 + Number(!!e.repeat) + Number(!!e.baseline), 0)
    )
      throw Error('Incomplete recordings.');
    if (videos.length && check.output) {
      const section = playback(videos);
      if (!check.output.summary.trimEnd().endsWith(section)) {
        await query('/check-runs/' + report.checkId, 'PATCH', {
          output: { title: check.output.title, summary: check.output.summary + '\n\n' + section },
        });
      }
    }
    const body = summary(report, videos);
    for (let page = 1; ; page++) {
      const comments = z.array(comment).parse(await query(route + '?per_page=100&page=' + page));
      const existing = comments.find(
        (c) => ours(c) && c.body.startsWith('<!-- twright-review ' + report.checkId + ' '),
      );
      if (existing) {
        // A fresh controller can recover a linked comment only for this exact run and trusted host.
        const original =
          videos[0] && existing.body.includes('[View run in Twright](')
            ? withLink(body, new URL(videos[0].url).origin + '/runs/' + dashboardId(repo, report.head, report.check))
            : body;
        selected(original, existing.body, report.entries.length);
        await save(existing.id, original);
        break;
      }
      if (comments.length < 100) {
        await live(query, report);
        const created = comment.parse(await (await commentClient()).query(route, 'POST', { body }));
        if (!ours(created) || created.body !== body) throw Error('Could not verify App comment.');
        await save(created.id, body);
        await dashboard(created.id, body, videos);
        process.stdout.write(created.html_url + '\n');
        return;
      }
    }
    return review(credentials, repo, directory, publisher);
  }
  const endpoint = '/issues/comments/' + state.comment;
  const current = comment.parse(await query(endpoint));
  if (!ours(current)) throw Error('Unexpected review author or PR.');
  if (current.body === state.body) {
    if (publisher && (refresh || !state.body.includes('[View run in Twright]('))) {
      await live(query, report);
      await dashboard(state.comment, state.body);
    }
    return;
  }
  const indexes = selected(state.body, current.body.replaceAll('\r\n', '\n'), report.entries.length);
  if (!indexes.length) return;
  await live(query, report);
  await approved(client, current.node_id, current.body);
  const writer = await connect(credentials, repo, { pull_requests: 'write', contents: 'write' });
  let body = state.body;
  for (const i of indexes) {
    const base = await live(writer.query, report);
    const pr = await propose(writer.query, repo, report.pr, report.head, base, report.entries[i]!.probe);
    const url = 'https://github.com/' + repo + '/pull/' + pr;
    body = body.replace(choice(i), '[Review regression PR #' + pr + '](' + url + ')');
    process.stdout.write(url + '\n');
  }
  if (comment.parse(await query(endpoint)).body !== current.body)
    throw Error('Review changed during approval. Reconcile again.');
  const updated = comment.parse(await (await commentClient()).query(endpoint, 'PATCH', { body }));
  if (updated.body !== body || !ours(updated)) throw Error('Comment update failed.');
  await save(updated.id, body);
  await dashboard(updated.id, body);
}

export async function watchReviews(
  credentials: string,
  repo: string,
  root: string,
  publisher?: string,
  active?: Set<string>,
) {
  for (const d of await readdir(root, { withFileTypes: true })) {
    if (!d.isDirectory() || !/^[a-f0-9]{10}-[\w-]{6}$/.test(d.name)) continue;
    const directory = join(root, d.name);
    if (!(await exists(join(directory, 'report.json')))) continue;
    try {
      const identity = z
        .object({ pr: number, head: sha, repository: z.literal(repo), check: z.string() })
        .safeParse(await json(join(directory, 'report.json')));
      if (!identity.success || (active && !active.has(identity.data.pr + '/' + identity.data.head))) continue;
      const path = join(directory, 'review.json');
      if (
        (await exists(path)) &&
        !stateSchema.parse(await json(path)).body.includes('- [ ] **Add as regression test**')
      )
        continue;
      await review(credentials, repo, directory, publisher);
    } catch (error) {
      process.stderr.write(
        'Review reconciliation blocked for ' +
          d.name +
          (String(error).includes('App token (422)') ? ' · check App installation permissions' : '') +
          '\n',
      );
    }
  }
}

export async function runReview(args: string[]) {
  const { values: v } = parseArgs({
    args,
    options: {
      credentials: { type: 'string' },
      profile: { type: 'string' },
      run: { type: 'string' },
      recordings: { type: 'string' },
    },
  });
  if (!v.credentials || !v.profile || !v.run) throw Error('Supply --credentials, --profile and --run.');
  await review(v.credentials, profile.parse(await json(v.profile)).repository, v.run, v.recordings, true);
}
