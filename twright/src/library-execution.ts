import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { connect, download } from './github-app.js';
import { head, type Repository, type snapshot } from './library-git.js';
import type { QaStore } from './qa-store.js';

export class ExecutionError extends Error {}
type Runner = NonNullable<Repository['runner']>;
type Tree = Awaited<ReturnType<typeof snapshot>>['tree'];
export type ExecutionContext = {
  input: unknown;
  tree: Tree | { repo: string };
  workspace: string;
  store: QaStore;
  credentials: string;
  runner?: Runner;
};

const workflow = 'twright-attempt.yml';
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const verdict = z.enum(['passed', 'failed']);
const count = z.number().int().nonnegative();
const statusCode = z.number().int().min(100).max(599);
const result = z.strictObject({
  path: z.string(),
  flowHash: hash,
  status: verdict,
  traceHash: hash,
  evidenceHash: hash,
  planHash: hash,
  reviewRevision: hash,
  checks: z.array(z.strictObject({ check: z.string().regex(/^[\w-]{1,80}$/), status: verdict })).min(1),
  receipts: count.positive(),
  owners: count.positive(),
  providerCalls: count,
  deliveries: z.array(
    z.strictObject({
      operation: z.string().regex(/^[\w-]{1,80}$/),
      attempt: count.positive(),
      outcome: z.union([statusCode, z.literal('timeout')]),
      traceId: z.string().regex(/^[a-f0-9]{16}$/),
      deliveredDigest: hash,
    }),
  ),
  items: count.positive(),
  browserPosts: count.positive(),
  pageErrorCount: count,
  httpStatuses: z.array(statusCode),
  paymentRows: z.array(z.string().regex(/^[A-Z_]{1,32}$/)).optional(),
  bagsReturned: count.optional(),
  purchaseErrorVisible: z.boolean().optional(),
  lookupErrorVisible: z.boolean().optional(),
});

const request = z.object({
  action: z.enum(['preview', 'run', 'runs', 'result']),
  repo: z.string(),
  id: z.uuid().optional(),
  ref: z.string().optional(),
  sha: z.string().optional(),
  scope: z.enum(['case', 'suite', 'all']).optional(),
  path: z.string().default(''),
});

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function manifest(input: z.infer<typeof request>, tree: Tree) {
  const { scope, path } = input;
  if (!scope || (scope === 'all') !== !path || tree.sha !== input.sha || (input.ref && input.ref !== tree.ref))
    throw new ExecutionError('Refresh the selected revision and review the run scope.');
  const files = tree.files
    .filter((f) => (scope === 'case' ? f.path === path : scope === 'all' || f.path.startsWith(path + '/')))
    .map((f) => ({ path: f.path, flowHash: sha256(f.markdown), status: 'pending' as const }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (
    !files.length ||
    (scope === 'case' && files.length !== 1) ||
    new Set(files.map((f) => f.path)).size !== files.length
  )
    throw new ExecutionError('The selection must contain reviewed flows in this repository.');
  const digest = sha256(files.map((f) => f.path + '\0' + f.flowHash + '\n').join(''));
  const { repo, ref, sha, driver, target, root } = tree;
  return { repo, ref, sha, driver, target, root, scope, path, files, digest };
}

type Run = Omit<ReturnType<typeof manifest>, 'files'> & {
  id: string;
  createdAt: string;
  runner: Runner;
  job: number;
  url: string;
  status: 'queued' | 'running' | 'passed' | 'failed' | 'error';
  application?: string;
  error?: string;
  files: ({ path: string; flowHash: string; status: 'pending' | 'unverified' } | z.infer<typeof result>)[];
};

function verify(run: Run, conclusion: string | null, raw: unknown) {
  const envelope = z
    .strictObject({
      id: z.literal(run.id),
      sha: z.literal(run.sha),
      worker: z.literal(run.runner.sha),
      runId: z.literal(String(run.job)),
      digest: z.literal(run.digest),
      application: z.string().regex(/^[\w/.:\-]+@sha256:[a-f0-9]{64}$/),
      files: z.array(result).length(run.files.length),
    })
    .parse(raw);
  const rows = new Map(envelope.files.map((f) => [f.path, f]));
  if (new Set(envelope.files.map((f) => f.traceHash)).size !== run.files.length)
    throw new ExecutionError('The worker did not provide distinct browser traces.');
  const files = run.files.map((f) => {
    const row = rows.get(f.path);
    if (
      !row ||
      row.flowHash !== f.flowHash ||
      row.receipts !== row.deliveries.length ||
      (row.status === 'passed') !== row.checks.every((c) => c.status === 'passed')
    )
      throw new ExecutionError('The worker evidence does not match the selected files and checks.');
    return row;
  });
  const failed = files.some((r) => r.status === 'failed');
  if (conclusion !== (failed ? 'failure' : 'success'))
    throw new ExecutionError('The workflow and case outcomes disagree.');
  return {
    ...run,
    files,
    application: envelope.application,
    status: failed ? ('failed' as const) : ('passed' as const),
  };
}

const active = (run: Run) => run.status === 'queued' || run.status === 'running';
const prefix = (c: ExecutionContext) => 'flows:' + sha256(c.workspace + '\0' + c.tree.repo) + ':';

function save(c: ExecutionContext, run: Run) {
  c.store.put(prefix(c) + run.id, JSON.stringify(run), {
    expirationTtl: 30 * 86400,
    metadata: { createdAt: run.createdAt },
  });
  return run;
}

function fail(run: Run, error: string): Run {
  return {
    ...run,
    status: 'error',
    error,
    files: run.files.map((f) => ({ path: f.path, flowHash: f.flowHash, status: 'unverified' })),
  };
}

async function refresh(ctx: ExecutionContext, run: Run): Promise<Run> {
  if (!active(run)) return run;
  if (Date.now() - Date.parse(run.createdAt) > 45 * 60000)
    return save(ctx, fail(run, 'Execution expired without a verified report.'));
  if (!ctx.runner || ctx.runner.repo !== run.runner.repo)
    throw new ExecutionError('The original execution repository is unavailable.');
  const client = await connect(ctx.credentials, run.runner.repo, { actions: 'read' });
  const raw = await client.query('/actions/runs/' + run.job);
  // GitHub may still be filling in the title, repository and commit on a new dispatch.
  // Track only this exact run and attempt. Never use provisional metadata to accept evidence.
  const identity = z.object({ id: z.literal(run.job), run_attempt: z.literal(1) });
  const progress = identity
    .extend({
      status: z.enum(['requested', 'queued', 'waiting', 'pending', 'in_progress']),
      conclusion: z.null().optional(),
    })
    .safeParse(raw);
  if (progress.success) {
    if (progress.data.status === 'in_progress' && run.status === 'queued')
      return save(ctx, { ...run, status: 'running' });
    return run;
  }
  const repo = z.object({ full_name: z.literal(run.runner.repo) });
  const job = identity
    .extend({
      path: z.literal('.github/workflows/' + workflow),
      head_sha: z.literal(run.runner.sha),
      head_branch: z.literal(run.runner.ref),
      event: z.literal('workflow_dispatch'),
      repository: repo,
      head_repository: repo,
      display_title: z.literal('Twright attempt ' + run.id),
      status: z.literal('completed'),
      conclusion: z.string().nullable(),
    })
    .safeParse(raw);
  if (!job.success) return save(ctx, fail(run, 'The workflow identity or revision did not match this run.'));
  if (!['success', 'failure'].includes(job.data.conclusion ?? ''))
    return save(ctx, fail(run, 'The workflow ended without completing this selection.'));
  try {
    return save(ctx, verify(run, job.data.conclusion, await download(client, job.data)));
  } catch (error) {
    return save(
      ctx,
      fail(
        run,
        error instanceof ExecutionError
          ? error.message
          : 'No complete verified report. Inspect the workflow for details.',
      ),
    );
  }
}

// Continue reconciling after the initiating tab closes. Reads resume a pending job after restart.
const pending = new Map<string, Promise<Run>>();
const scheduled = new Map<string, NodeJS.Timeout>();
function follow(c: ExecutionContext, run: Run) {
  if (!active(run) || scheduled.has(run.id)) return;
  const ctx = { ...c, input: null, tree: { repo: run.repo } };
  const timeout = setTimeout(() => {
    scheduled.delete(run.id);
    void update(ctx, run).catch(() => {
      if (Date.now() - Date.parse(run.createdAt) < 45 * 60000) follow(ctx, run);
    });
  }, 15000);
  scheduled.set(run.id, timeout.unref());
}

async function update(ctx: ExecutionContext, run: Run) {
  if (!active(run)) return run;
  const current = pending.get(run.id);
  if (current) return current;
  const request = refresh(ctx, run);
  pending.set(run.id, request);
  try {
    const next = await request;
    if (active(next)) follow(ctx, next);
    else {
      clearTimeout(scheduled.get(run.id));
      scheduled.delete(run.id);
    }
    return next;
  } finally {
    pending.delete(run.id);
  }
}

function load(ctx: ExecutionContext, key: string) {
  const saved = ctx.store.get(key);
  if (typeof saved !== 'string') throw new ExecutionError('This run is unavailable in the selected repository.');
  return JSON.parse(saved) as Run;
}

const launching = new Map<string, Promise<{ id: string }>>();
async function start(ctx: ExecutionContext, runner: Runner, plan: ReturnType<typeof manifest>) {
  const client = await connect(ctx.credentials, runner.repo, { contents: 'read', actions: 'write' });
  if ((await head(client, runner.ref)) !== runner.sha)
    throw new ExecutionError('The trusted worker revision has changed. Ask an administrator to review it.');
  const id = randomUUID();
  const started = await client.query('/actions/workflows/' + workflow + '/dispatches', 'POST', {
    ref: runner.ref,
    inputs: {
      attempt: id,
      scope: plan.scope,
      path: plan.path,
      digest: plan.digest,
      source: plan.sha,
      worker: runner.sha,
    },
  });
  const job = z.object({ workflow_run_id: z.number().int().positive() }).parse(started).workflow_run_id;
  const run = save(ctx, {
    ...plan,
    id,
    runner,
    createdAt: new Date().toISOString(),
    job,
    url: 'https://github.com/' + runner.repo + '/actions/runs/' + job,
    status: 'queued',
  });
  follow(ctx, run);
  return { id };
}

export async function libraryExecution(ctx: ExecutionContext) {
  const input = request.parse(ctx.input);
  if (input.repo !== ctx.tree.repo) throw new ExecutionError('Select an authorized test repository.');
  const key = prefix(ctx);
  if (input.action === 'result') {
    if (!input.id) throw new ExecutionError('Choose a run.');
    return { run: await update(ctx, load(ctx, key + input.id)) };
  }
  if (input.action === 'runs') {
    const runs = ctx.store
      .list({ prefix: key })
      .keys.map((row) => load(ctx, String(row.name)))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 50);
    for (const run of runs) follow(ctx, run);
    return { runs: runs.map((r) => ({ ...r, files: r.files.map(({ path, status }) => ({ path, status })) })) };
  }
  if (!('files' in ctx.tree)) throw new ExecutionError('Choose a test revision.');
  const plan = manifest(input, ctx.tree);
  if (input.action === 'preview') return plan;
  if (!ctx.runner) throw new ExecutionError('This repository has no trusted execution worker.');
  const lock = key + plan.sha + ':' + plan.digest;
  const current = launching.get(lock);
  if (current) return current;
  for (const { name } of ctx.store.list({ prefix: key }).keys) {
    const run = load(ctx, String(name));
    if (active(run) && run.sha === plan.sha && run.digest === plan.digest) {
      const updated = await update(ctx, run);
      if (active(updated)) return { id: updated.id };
    }
  }
  const launch = start(ctx, ctx.runner, plan);
  launching.set(lock, launch);
  try {
    return await launch;
  } finally {
    launching.delete(lock);
  }
}
