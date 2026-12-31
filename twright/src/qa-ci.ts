import { createHash } from 'node:crypto';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import type { connect } from './github-app.js';

type Query = Awaited<ReturnType<typeof connect>>['query'];
const id = z.number().int().positive();
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const repo = z.object({ full_name: z.string() });
const status = z.object({ status: z.string(), conclusion: z.string().nullable() });
const run = status.extend({
  id,
  head_sha: sha,
  run_attempt: id,
  event: z.string(),
  path: z.string(),
  repository: repo,
  head_repository: repo.nullable(),
  pull_requests: z.array(z.object({ number: id, head: z.object({ sha }), base: z.object({ sha }) })),
});
const step = status.extend({ name: z.string(), number: id });
const job = status.extend({
  id,
  run_id: id,
  run_attempt: id,
  head_sha: sha,
  name: z.string(),
  steps: z.array(step).default([]),
  labels: z.array(z.string()).default([]),
});
const instructions = z.object({
  name: z.string().optional(),
  uses: z.string().optional(),
  run: z.string().optional(),
  with: z.record(z.string(), z.unknown()).optional(),
  'continue-on-error': z.unknown().optional(),
});
const workflowJob = z.object({
  name: z.string().optional(),
  strategy: z.unknown().optional(),
  'runs-on': z.string(),
  'continue-on-error': z.unknown().optional(),
  steps: z.array(instructions),
});
type Definition = { blob: string; jobs: Record<string, unknown> };
export type ActionsJob = {
  repository: string;
  head: string;
  event: string;
  run: number;
  attempt: number;
  job: number;
  name: string;
  workflow: string;
  status: string;
  conclusion: string | null;
  url: string;
  checkout: 'head' | 'merge' | 'unknown';
  workflowBlob?: string;
  environment?: string;
  steps: (z.infer<typeof step> & { command?: string; inputs?: string })[];
};

async function pages<T extends { id: number }>(
  query: Query,
  path: string,
  key: 'workflow_runs' | 'jobs',
  schema: z.ZodType<T>,
) {
  const all: T[] = [];
  const seen = new Set<number>();
  for (let page = 1; ; page++) {
    const raw = await query(path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page);
    const result = z.object({ total_count: z.number().int().nonnegative() }).passthrough().parse(raw);
    const rows = z.array(schema).parse(result[key]);
    for (const row of rows) {
      const value = row.id;
      if (seen.has(value)) throw Error('GitHub Actions inventory changed while reading.');
      seen.add(value);
      all.push(row);
    }
    if (all.length === result.total_count) return all;
    if (rows.length !== 100 || all.length > result.total_count || (key === 'workflow_runs' && all.length >= 1000))
      throw Error('GitHub Actions returned an incomplete inventory.');
  }
}

async function definition(query: Query, path: string, base: string, head: string): Promise<Definition | undefined> {
  if (!/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(path)) return;
  const read = async (ref: string) =>
    z
      .object({
        type: z.literal('file'),
        path: z.literal(path),
        sha,
        encoding: z.literal('base64'),
        content: z.string().max(1024 * 1024),
      })
      .parse(await query('/contents/' + path + '?ref=' + ref));
  const [trusted, proposed] = await Promise.all([read(base), read(head)]);
  if (trusted.sha !== proposed.sha) return;
  const bytes = Buffer.from(trusted.content, 'base64');
  if (
    createHash('sha1')
      .update('blob ' + bytes.length + '\0')
      .update(bytes)
      .digest('hex') !== trusted.sha
  )
    return;
  const doc = parseDocument(bytes.toString('utf8'));
  if (doc.errors.length || doc.warnings.length) return;
  const { jobs } = z.object({ jobs: z.record(z.string(), z.unknown()) }).parse(doc.toJS({ maxAliasCount: 0 }));
  return { blob: trusted.sha, jobs };
}

// The provider is authoritative for a step's status. Match a single reviewed command,
// never a case name extracted from logs or the overall conclusion of its parent job.
function resolve(target: ActionsJob, labels: string[], file: Definition) {
  const candidates = Object.entries(file.jobs).flatMap(([key, raw]) => {
    const row = workflowJob.safeParse(raw);
    return row.success && (row.data.name ?? key) === target.name ? [row.data] : [];
  });
  const [plan] = candidates;
  if (
    !plan ||
    candidates.length !== 1 ||
    plan.strategy ||
    plan['continue-on-error'] ||
    labels.length !== 1 ||
    plan['runs-on'] !== labels[0]
  )
    return;
  const checkouts = plan.steps.filter((s) => s.uses?.startsWith('actions/checkout@'));
  const [checkout] = checkouts;
  if (
    !checkout ||
    checkouts.length !== 1 ||
    checkout.with?.repository ||
    checkout.with?.path ||
    checkout['continue-on-error']
  )
    return;
  const checkoutName = checkout.name ?? 'Run ' + checkout.uses;
  const before = target.steps.filter((s) => s.name === checkoutName);
  const start = before[0];
  if (!start || before.length !== 1 || (start.conclusion !== 'success' && start.conclusion !== null)) return;
  const ref = checkout.with?.ref;
  const pull = target.event === 'pull_request';
  if (pull && (ref === undefined || ref === '${{ github.sha }}')) {
    target.checkout = 'merge';
    return;
  }
  if (
    ref !== target.head &&
    !(pull && ref === '${{ github.event.pull_request.head.sha }}') &&
    !(target.event === 'push' && (ref === undefined || ref === '${{ github.sha }}'))
  )
    return;
  target.checkout = 'head';
  target.workflowBlob = file.blob;
  target.environment = labels[0];
  for (const item of target.steps) {
    if (item.number <= start.number) continue;
    const steps = plan.steps.filter((s) => s.name === item.name);
    const [spec] = steps;
    if (
      !spec ||
      steps.length !== 1 ||
      plan.steps.indexOf(spec) <= plan.steps.indexOf(checkout) ||
      !spec.run ||
      spec.uses ||
      spec['continue-on-error'] ||
      spec.run.includes('${{') ||
      target.steps.filter((s) => s.name === item.name).length !== 1
    )
      continue;
    if (start.conclusion !== 'success' && item.conclusion !== null) continue;
    if (target.steps.some((s) => s.number < item.number && s.conclusion === 'failure')) continue;
    item.command = spec.run.trim();
    item.inputs = createHash('sha256')
      .update(JSON.stringify([file.blob, target.workflow, target.event, target.name, item.name, item.command]))
      .digest('hex');
  }
}

export async function readActionsCI(
  query: Query,
  repository: string,
  head: string,
  pr?: number,
  base?: string,
): Promise<ActionsJob[]> {
  sha.parse(head);
  if (base) sha.parse(base);
  const runs = await pages(query, '/actions/runs?head_sha=' + head, 'workflow_runs', run);
  const jobs: ActionsJob[] = [];
  const files = new Map<string, Promise<Definition | undefined>>();
  for (const r of runs) {
    if (r.head_sha !== head || r.repository.full_name !== repository || r.head_repository?.full_name !== repository)
      continue;
    if (r.event !== 'pull_request' && r.event !== 'push') continue;
    const associated = r.pull_requests.some((p) => p.number === pr && p.head.sha === head && p.base.sha === base);
    if (r.event === 'pull_request' && pr && r.pull_requests.length && !associated) continue;
    const batch = await pages(query, '/actions/runs/' + r.id + '/attempts/' + r.run_attempt + '/jobs', 'jobs', job);
    if (base && (r.event === 'push' || associated) && !files.has(r.path))
      files.set(
        r.path,
        definition(query, r.path, base, head).catch(() => undefined),
      );
    const file = r.event === 'push' || associated ? await files.get(r.path) : undefined;
    for (const j of batch) {
      if (j.run_id !== r.id || j.run_attempt !== r.run_attempt || j.head_sha !== head)
        throw Error('GitHub job belongs to another run or revision.');
      const entry: ActionsJob = {
        repository,
        head,
        event: r.event,
        run: r.id,
        attempt: r.run_attempt,
        job: j.id,
        name: j.name,
        workflow: r.path,
        status: j.status,
        conclusion: j.conclusion,
        url: 'https://github.com/' + repository + '/actions/runs/' + r.id + '/job/' + j.id,
        checkout: 'unknown',
        steps: j.steps,
      };
      if (file) resolve(entry, j.labels, file);
      jobs.push(entry);
    }
  }
  return jobs;
}

export type CIAssertion = {
  repository: string;
  head: string;
  workflowBlob: string;
  job: string;
  step: string;
  command: string;
  environment: string;
  inputs: string;
};

export function matchCI(jobs: ActionsJob[], expected: CIAssertion) {
  const eligible = jobs.flatMap((j) => {
    if (
      j.repository !== expected.repository ||
      j.head !== expected.head ||
      j.checkout !== 'head' ||
      !j.workflowBlob ||
      j.workflowBlob !== expected.workflowBlob ||
      j.name !== expected.job ||
      j.environment !== expected.environment
    )
      return [];
    return j.steps
      .filter(
        (s) =>
          s.name === expected.step && !!s.command && s.command === expected.command && s.inputs === expected.inputs,
      )
      .map((s) => ({
        job: j,
        step: s,
        key: [j.repository, j.run, j.attempt, j.job, s.number].join('/'),
        url: j.url + '#step:' + s.number + ':1',
      }));
  });
  const finished = eligible.filter(
    ({ job, step }) =>
      job.status === 'completed' &&
      step.status === 'completed' &&
      (job.conclusion === 'success' || job.conclusion === 'failure') &&
      !(job.conclusion === 'success' && step.conclusion === 'failure') &&
      (step.conclusion === 'success' || step.conclusion === 'failure'),
  );
  if (new Set(finished.map((row) => row.step.conclusion)).size > 1)
    return { decision: 'investigate' as const, reason: 'conflicting' };
  const result = finished[0];
  if (result) return { decision: 'reuse' as const, ...result };
  const pending = eligible.find(
    ({ job, step }) => job.status !== 'completed' && step.status !== 'completed' && step.conclusion === null,
  );
  if (pending) return { decision: 'follow' as const, ...pending };
  return { decision: 'investigate' as const, reason: 'unverified' };
}
