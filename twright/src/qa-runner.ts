import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { connect } from './github-app.js';
import { profile, runQA } from './github-qa.js';
import { publisherConfig } from './qa-hosting.js';
import type { Progress } from './qa-suite.js';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const pull = z.object({
  number: z.number().int().positive(),
  draft: z.boolean(),
  title: z.string(),
  head: z.object({ sha, repo: z.object({ full_name: z.string() }).nullable() }),
});
const branch = z.object({ name: z.string(), commit: z.object({ sha }) });
const jobSchema = z.object({
  id: z.string().uuid(),
  repository: z.string(),
  kind: z.enum(['pr', 'branch']),
  ref: z.string().min(1),
  head: sha,
  goal: z.string().trim().min(1).max(2000),
  strategy: z.enum(['extend', 'explore', 'saved']),
  status: z.enum(['running', 'stopping']),
});
type Job = z.infer<typeof jobSchema>;
type Target = { ref: string; head: string; kind: string; label: string };
type Source = { repository: string; profile: string; publisher: string };
export async function targets(repository: string, query: (path: string) => Promise<unknown>) {
  const targets: Target[] = [];
  for (let page = 1; page <= 10; page++) {
    const list = z.array(pull).parse(await query('/pulls?state=open&per_page=100&page=' + page));
    for (const p of list)
      if (!p.draft && p.head.repo?.full_name === repository)
        targets.push({
          kind: 'pr',
          ref: String(p.number),
          head: p.head.sha,
          label: '#' + p.number + ' · ' + p.title.slice(0, 145),
        });
    if (list.length < 100) break;
  }
  for (let page = 1; page <= 10; page++) {
    const list = z.array(branch).parse(await query('/branches?per_page=100&page=' + page));
    for (const b of list) targets.push({ kind: 'branch', ref: b.name, head: b.commit.sha, label: b.name });
    if (list.length < 100) break;
  }
  return targets.sort((a, b) => Number(b.ref === 'main') - Number(a.ref === 'main'));
}
export function runnerError(e: unknown) {
  const message = e instanceof Error ? e.message : '';
  if (message.includes('Deployment does not match'))
    return 'The selected application differs from the configured build. Connect a matching sandbox deployment.';
  if (
    message.startsWith('The selected revision') ||
    message.startsWith('No saved regression') ||
    message.startsWith('More than four saved')
  )
    return message;
  if (message.includes('Cursor') || message.includes('CLI failed'))
    return 'Cursor could not complete the plan. Check the runner sign-in and retry with a more specific goal.';
  if (message.includes('Adapter failed'))
    return 'The sandbox could not complete the attempt. Check its private adapter log.';
  if (message.includes('Could not reproduce'))
    return 'The second attempt did not reproduce the failure. No defect was reported.';
  if (message.includes('upload failed'))
    return 'The investigation finished but publication failed. The evidence remains on the runner.';
  return 'The runner could not verify this investigation. Inspect the private runner log.';
}

export async function runRunner(args: string[]) {
  const { values: v } = parseArgs({
    args,
    options: {
      credentials: { type: 'string' },
      profile: { type: 'string', multiple: true },
      recordings: { type: 'string', multiple: true },
      out: { type: 'string' },
    },
  });
  if (!v.credentials || !v.out || !v.profile?.length || v.recordings?.length !== v.profile.length)
    throw Error('Supply --credentials, --out and matching --profile and --recordings files.');
  const sources: Source[] = [];
  const credentials = resolve(v.credentials),
    out = resolve(v.out);
  let origin = '',
    token = '';
  for (const [i, file] of v.profile.entries()) {
    const config = profile.parse(JSON.parse(await readFile(file, 'utf8')));
    const publisher = resolve(v.recordings[i]!);
    const access = await publisherConfig(config.repository, publisher);
    if (origin && (access.origin !== origin || access.token !== token))
      throw Error('Use a separate runner for each dashboard.');
    if (sources.some((s) => s.repository === config.repository)) throw Error('Duplicate QA repository.');
    ({ origin, token } = access);
    sources.push({ repository: config.repository, profile: resolve(file), publisher });
  }
  const runner = randomUUID();
  const send = async (payload: Record<string, unknown>) => {
    const r = await fetch(origin + '/api/qa/runner', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runner, ...payload }),
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) throw Error('Dashboard runner request failed (' + r.status + ').');
    return z.object({ job: jobSchema.nullable() }).parse(await r.json()).job;
  };
  const load = () =>
    Promise.all(
      sources.map(async ({ repository }) => {
        const { query } = await connect(credentials, repository, { contents: 'read', pull_requests: 'read' });
        return { repository, targets: await targets(repository, query) };
      }),
    );
  let catalog = await load();
  let refresh = Date.now() + 120000;
  let current: Job | undefined;
  let progress: Progress = {},
    dirty = false;
  let cancel = new AbortController();
  let finished: { status: string; message: string; result?: string } | undefined;
  async function execute(job: Job, signal: AbortSignal) {
    const source = sources.find((s) => s.repository === job.repository);
    const known = catalog
      .find((r) => r.repository === job.repository)
      ?.targets.find((t) => t.kind === job.kind && t.ref === job.ref && t.head === job.head);
    try {
      if (
        !known ||
        !source ||
        profile.parse(JSON.parse(await readFile(source.profile, 'utf8'))).repository !== job.repository
      )
        throw Error('The selected revision has changed. Refresh and try again.');
      await runQA(
        [
          '--credentials',
          credentials,
          '--out',
          out,
          '--profile',
          source.profile,
          '--recordings',
          source.publisher,
          (job.kind === 'pr' ? '--pr=' : '--ref=') + job.ref,
          '--goal=' + job.goal,
        ],
        {
          signal,
          expectedHead: job.head,
          strategy: job.strategy,
          update(data) {
            const previous = progress.message;
            Object.assign(progress, data);
            if (data.message && data.message !== previous) {
              progress.events = [...(progress.events ?? []), { at: Date.now(), message: data.message }].slice(-20);
            }
            dirty = true;
            if (data.message && !data.frame) process.stdout.write('QA · ' + data.message + '\n');
          },
        },
      );
      if (!progress.result) throw Error('No published report.');
      finished = { status: 'complete', result: progress.result, message: 'Results ready' };
    } catch (err) {
      if (!signal.aborted) process.stderr.write(String(err).slice(0, 700) + '\n');
      finished = signal.aborted
        ? { status: 'stopped', message: 'Run stopped.' }
        : { status: 'blocked', message: runnerError(err) };
    }
  }
  process.stdout.write(
    'Connecting to ' +
      origin +
      ' · ' +
      catalog.map((c) => c.repository + ' (' + c.targets.length + ' targets)').join(', ') +
      '\n',
  );
  let last = 0,
    failures = 0;
  for (;;) {
    if (!current && Date.now() > refresh) {
      refresh = Date.now() + 120000;
      void load()
        .then((data) => {
          catalog = data;
        })
        .catch(() => process.stderr.write('Catalog refresh unavailable.\n'));
    }
    if (!dirty && !finished && Date.now() - last < 2600) {
      await wait(150);
      continue;
    }
    const final = finished;
    const payload = { catalog, id: current?.id, progress: current ? progress : undefined, ...final };
    dirty = false;
    try {
      const job = await send(payload);
      failures = 0;
      last = Date.now();
      if (final) {
        finished = undefined;
        current = undefined;
        progress = {};
      }
      if (job && !current) {
        current = job;
        cancel = new AbortController();
        if (job.status === 'stopping') cancel.abort();
        void execute(job, cancel.signal);
      } else if (current && (!job || job.id !== current.id || job.status === 'stopping')) cancel.abort();
    } catch (e) {
      failures++;
      if (failures === 1) process.stderr.write(String(e).slice(0, 150) + '\n');
      if (failures >= 5) cancel.abort();
      if (!current && failures > 12) throw e;
      dirty = !!current;
      await wait(3000);
    }
  }
}
