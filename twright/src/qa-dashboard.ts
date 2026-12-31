import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { z } from 'zod';
import { comparable, observation, validateProbe, verifyPair } from './github-qa.js';
import { dashboardId, digest, hostVideos, publisherConfig } from './qa-hosting.js';

const read = async (file: string): Promise<unknown> => JSON.parse(await readFile(file, 'utf8'));
const num = z.number().int().positive(),
  sha = z.string().regex(/^[a-f0-9]{40}$/);
const info = z.object({
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  head: sha,
  build: sha,
  pr: num.optional(),
  check: z.string().optional(),
});
const source = z
  .object({ title: z.string(), steps: z.array(z.string()) })
  .passthrough()
  .transform(({ title, steps, ...value }) => validateProbe(value));
const schema = info.extend({
  base: sha.optional(),
  branch: z.string().max(500).optional(),
  origins: z.array(z.string().regex(/^(Cursor|twright\/regressions\/[a-f0-9]{16})$/)).optional(),
  entries: z
    .array(
      z.object({ probe: source, first: observation, repeat: observation.optional(), baseline: observation.optional() }),
    )
    .min(1)
    .max(4),
});
const result = z.object({
  results: z
    .array(
      z.object({
        passed: z.boolean(),
        driver: z.string(),
        traceFile: z.string().regex(/^twright\/local\/artifacts\/agent\/[0-9a-f-]+\/trace\.zip$/),
        items: z.array(z.object({ section: z.string(), status: z.string(), line: num })),
      }),
    )
    .length(1),
});
const receipts = z.array(
  z.object({
    sessionId: z.string(),
    traceId: z.string(),
    replayId: z.string().min(1),
    callId: z.string().min(1),
    operation: z.string(),
    outcome: z.union([z.number(), z.string()]),
    selectedDigest: z.string(),
    deliveredDigest: z.string(),
  }),
);
const capture = z.object({
  cleanupErrors: z.array(z.unknown()).length(0),
  observationErrors: z.array(z.unknown()).length(0),
  started: num,
  ended: num,
  entries: z.array(z.object({ path: z.string(), status: num })),
  sessions: z
    .array(
      z.object({
        owner: z.string(),
        verdict: z.literal('PASS'),
        receipts,
        events: z.array(
          z.object({
            operation: z.string(),
            path: z.string(),
            method: z.string(),
            traceId: z.string(),
            result: z
              .object({ phase: z.string().optional(), kind: z.string(), status: z.number().optional() })
              .passthrough(),
          }),
        ),
      }),
    )
    .length(1),
});
const route = (s: string) => s.split(/[?#]/)[0]!.slice(0, 256);
type Video = { run: number; url: string };
type Review = { comment: number; body: string };

export async function dashboardData(
  directory: string,
  repository: string,
  raw: unknown,
  videos: Video[],
  review?: Review,
) {
  const report = schema.parse(raw);
  if (report.repository !== repository) throw Error('Dashboard repository mismatch.');
  const base = 'https://github.com/' + repository;
  const check = report.check?.slice((base + '/runs/').length);
  if (report.check && (report.check !== base + '/runs/' + check || !/^\d+$/.test(check!)))
    throw Error('Unexpected Check URL.');
  const id = dashboardId(repository, report.head, report.check ?? report.entries[0]!.first.trace);
  const cases = [];
  const attempts = videos.values();
  const seen = new Set<string>();
  const actions =
    review?.body
      .split('\n')
      .filter(
        (line) => line.startsWith('[Review regression PR #') || line.startsWith('- [ ] **Add as regression test**'),
      ) ?? [];
  for (const [index, { probe, first, repeat, baseline }] of report.entries.entries()) {
    if (repeat && !verifyPair(first, repeat)) throw Error('Unverified verdict.');
    if (
      baseline &&
      (first.verdict !== 'mismatch' || !report.base || baseline.build !== report.base || !comparable(first, baseline))
    )
      throw Error('Unverified base comparison.');
    const runs = [];
    for (const entry of [first, repeat, baseline]) {
      if (!entry) continue;
      if (entry.build && entry.build !== (entry === baseline ? report.base : report.build))
        throw Error('Deployment mismatch.');
      let chosen = attempts.next().value;
      while (chosen) {
        const local = await read(join(directory, 'probe-' + chosen.run + '.json'));
        if (isDeepStrictEqual(source.parse(local), probe)) break;
        chosen = attempts.next().value;
      }
      if (!chosen) throw Error('Missing matching attempt.');
      const dir = join(directory, 'run-' + chosen.run);
      for (const [name, expected] of [
        ['scenario.md', probe.markdown],
        ['driver.mjs', probe.driver],
        ['case.injection.ts', probe.injection],
      ] as const) {
        if ((await readFile(join(dir, 'source', name), 'utf8')).trim() !== expected)
          throw Error('Executed source does not match the proposal.');
      }
      const video = digest(await readFile(join(dir, 'video.webm')));
      for (const id of [
        'video:' + video,
        'trace:' + entry.trace,
        'session:' + entry.session,
        // One browser request can trigger several Java calls on the same root trace.
        ...new Set(entry.deliveries.map((d) => 'delivery:' + d.traceId)),
      ]) {
        if (seen.has(id)) throw Error('Attempt evidence was reused.');
        seen.add(id);
      }
      if (!chosen.url.endsWith('/watch/' + video)) throw Error('Video digest mismatch.');
      const obs = observation.parse(await read(join(dir, 'observation.json')));
      if (!isDeepStrictEqual(obs, entry) || !isDeepStrictEqual(entry.facts.upstream, probe.deliveries))
        throw Error('Run facts changed.');
      const data = capture.parse(await read(join(dir, 'evidence/probe.json')));
      const external = receipts.parse(await read(join(dir, 'receipts.json')));
      if (new Set(external.map((r) => r.replayId + ':' + r.callId)).size !== external.length)
        throw Error('Unverified delivery.');
      const execution = result.parse(await read(join(dir, 'execution.json'))).results[0]!;
      if (digest(await readFile(join(dir, execution.traceFile))) !== entry.trace)
        throw Error('Browser trace digest mismatch.');
      const { events, owner, receipts: captured } = data.sessions[0]!;
      if (owner !== entry.session || captured.length !== external.length)
        throw Error('Invalid owner or delivery count.');
      if (
        !isDeepStrictEqual(
          entry.facts.responses,
          data.entries.map((r) => r.status),
        ) ||
        external.length !== entry.deliveries.length ||
        events.length !== external.length ||
        external.length !== probe.deliveries.length
      )
        throw Error('Incomplete delivery chain.');
      const calls = entry.deliveries.map((d, i) => {
        const receipt = external.find(
          (r) =>
            r.traceId === d.traceId &&
            r.deliveredDigest === d.delivered &&
            r.operation === probe.deliveries[i]!.operation &&
            r.outcome === probe.deliveries[i]!.outcome,
        );
        const event = events[i]!;
        const observed = event.result.kind === 'timeout' ? 'timeout' : event.result.status;
        if (
          !receipt ||
          !isDeepStrictEqual(captured[i], receipt) ||
          observed !== receipt.outcome ||
          receipt.sessionId !== entry.session ||
          receipt.selectedDigest !== d.selected ||
          event.traceId !== d.traceId ||
          event.operation !== receipt.operation
        )
          throw Error('Unverified delivery.');
        external.splice(external.indexOf(receipt), 1);
        return {
          method: event.method,
          path: route(event.path),
          operation: receipt.operation,
          outcome: receipt.outcome,
          phase: event.result.phase,
          hash: d.delivered,
        };
      });
      const steps = execution.items.filter((t) => t.section === 'steps');
      if (
        steps.length !== probe.steps.length ||
        steps.some((t) => t.status !== 'passed') ||
        data.ended < data.started ||
        (obs.verdict === 'matched' && (!execution.passed || obs.facts.exception)) ||
        (obs.verdict === 'mismatch' &&
          !obs.facts.exception &&
          (execution.passed || !execution.items.some((t) => t.section === 'expected outcome' && t.status === 'failed')))
      )
        throw Error('Invalid attempt evidence.');
      const posterFile = join(dir, 'poster.jpg');
      const stat = await lstat(posterFile).catch(() => undefined);
      const image = stat?.isFile() && stat.size <= 90000 ? await readFile(posterFile) : undefined;
      const poster =
        image && image.length >= 3 && image.readUInt16BE(0) === 0xffd8 ? image.toString('base64') : undefined;
      runs.push({
        poster,
        base: entry === baseline ? report.base : undefined,
        video,
        started: data.started,
        elapsed: data.ended - data.started,
        driver: execution.driver,
        trace: entry.trace,
        steps: steps.map(({ line, status }) => ({ line, status })),
        outcome: execution.items.find((t) => t.section === 'expected outcome')?.status,
        exception: obs.facts.exception,
        matched: obs.verdict === 'matched',
        responses: data.entries.map((e) => ({ path: route(e.path), status: e.status })),
        calls,
      });
    }
    const regression = actions[index]?.match(/^\[Review regression PR #(\d+)\]/)?.[1];
    cases.push({
      ...probe,
      origin: report.origins?.[index],
      failed: first.verdict === 'mismatch',
      comparison: baseline?.verdict,
      runs,
      regression: regression ? Number(regression) : undefined,
    });
  }
  return {
    id,
    repository,
    head: report.head,
    build: report.build,
    pr: report.pr,
    branch: report.branch,
    check,
    comment: review?.comment,
    started: cases[0]!.runs[0]!.started,
    cases,
  };
}

export async function publishDashboard(
  directory: string,
  repo: string,
  file: string,
  raw: unknown,
  videos: Video[],
  review?: Review,
) {
  const { origin, token } = await publisherConfig(repo, file);
  const data = await dashboardData(directory, repo, raw, videos, review);
  const response = await fetch(origin + '/api/runs/' + data.id, {
    method: 'PUT',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  });
  if (response.status !== 201) throw Error('Dashboard upload failed (' + response.status + ').');
  return origin + '/runs/' + data.id;
}

export async function runDashboard(args: string[]) {
  const { values: v } = parseArgs({
    args,
    options: {
      run: { type: 'string' },
      recordings: { type: 'string' },
      viewer: { type: 'string' },
      approve: { type: 'string' },
    },
  });
  if (v.viewer && v.approve && !v.run && !v.recordings) {
    const stat = await lstat(v.viewer);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid!())
      throw Error('Use a private viewer file.');
    const { origin, username, password } = z
      .object({ origin: z.string().url(), username: z.string(), password: z.string() })
      .parse(await read(v.viewer));
    if (!origin.startsWith('https://') || new URL(origin).origin !== origin || !/^[a-f0-9]{64}$/.test(v.approve))
      throw Error('Invalid origin or browser request.');
    const response = await fetch(origin + '/session/approve', {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + Buffer.from(username + ':' + password).toString('base64'),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ code: v.approve }),
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (response.status !== 204) throw Error('Sign-in request expired or declined.');
    process.stdout.write('Browser approved on ' + origin + '\n');
    return;
  }
  if (!v.run || !v.recordings || v.viewer || v.approve)
    throw Error('Provide --run and --recordings, or --viewer and --approve.');
  const raw = await read(join(v.run, 'report.json'));
  const { repository, pr } = info.parse(raw);
  if (pr) throw Error('Use github review for pull request runs.');
  const videos = await hostVideos(v.run, repository, v.recordings);
  const url = await publishDashboard(v.run, repository, v.recordings, raw, videos);
  process.stdout.write(url + '\n');
}
