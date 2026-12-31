import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import { connect, sourceArchive } from './github-app.js';

const workflow = 'twright-investigation.yml';
const issuer = 'https://token.actions.githubusercontent.com';
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const id = z.number().int().positive().safe();
const workerKeys = z.object({
  keys: z.array(
    z.object({ kid: z.string(), kty: z.literal('RSA'), use: z.literal('sig'), n: z.string(), e: z.string() }),
  ),
});
type Keys = z.infer<typeof workerKeys>['keys'];
const reply = (data: unknown) => Response.json(data, { headers: { 'cache-control': 'no-store' } });
const deny = () => new Response(null, { status: 403 });

export type InvestigationHost = { db: DatabaseSync; origin: string; credentials: string; dispatchRepository: string };
export type ReviewScope = {
  repository: string;
  head: string;
  base: string;
  signal: AbortSignal;
  authorize: () => Promise<void>;
};
type Lease = { repository: string; repositoryId: number; revision: string; runId: number; audience: string };

export function authenticateWorker(token: string, keys: Keys, lease: Lease) {
  if (token.length > 16384 || token.split('.').length !== 3) return false;
  const [header, payload, signature] = token.split('.') as [string, string, string];
  const { alg, kid } = JSON.parse(Buffer.from(header, 'base64url').toString());
  const key = keys.find((k) => k.kid === kid);
  if (
    alg !== 'RS256' ||
    !key ||
    !verify(
      'RSA-SHA256',
      Buffer.from(header + '.' + payload),
      createPublicKey({ key, format: 'jwk' }),
      Buffer.from(signature, 'base64url'),
    )
  )
    return false;
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
  const expected = {
    iss: issuer,
    aud: lease.audience,
    repository: lease.repository,
    repository_id: String(lease.repositoryId),
    event_name: 'workflow_dispatch',
    ref: 'refs/heads/main',
    workflow_ref: lease.repository + '/.github/workflows/' + workflow + '@refs/heads/main',
    run_id: String(lease.runId),
    run_attempt: '1',
    runner_environment: 'github-hosted',
    sha: lease.revision,
    workflow_sha: lease.revision,
  };
  const now = Date.now() / 1000;
  return (
    Object.entries(expected).every(([k, v]) => claims[k] === v) &&
    Number.isInteger(claims.exp) &&
    Number.isInteger(claims.nbf) &&
    claims.exp > now &&
    claims.nbf <= now
  );
}

export class InvestigationJobs {
  constructor(private host: InvestigationHost) {
    host.db.exec(
      'CREATE TABLE IF NOT EXISTS investigation_jobs (session TEXT PRIMARY KEY,repository TEXT NOT NULL,run INTEGER)',
    );
  }
  private async github() {
    return connect(this.host.credentials, this.host.dispatchRepository, { actions: 'write', contents: 'read' });
  }
  async dispatch(session: string, audience: string, scope: ReviewScope) {
    const { query } = await this.github();
    const { id: repositoryId } = z.object({ id }).parse(await query(''));
    const { sha: revision } = z.object({ sha }).parse(await query('/commits/main'));
    const keys = await fetch(issuer + '/.well-known/jwks', {
      redirect: 'error',
      signal: AbortSignal.any([scope.signal, AbortSignal.timeout(10000)]),
    });
    if (!keys.ok) throw Error('Worker identity unavailable');
    const verified = workerKeys.parse(await keys.json()).keys;
    await scope.authorize();
    scope.signal.throwIfAborted();
    const repository = this.host.dispatchRepository;
    this.host.db.prepare('INSERT INTO investigation_jobs VALUES (?,?,NULL)').run(session, repository);
    const dispatch = await query('/actions/workflows/' + workflow + '/dispatches', 'POST', {
      ref: 'main',
      inputs: { investigation: session },
    });
    const runId = z.object({ workflow_run_id: id }).parse(dispatch).workflow_run_id;
    this.host.db.prepare('UPDATE investigation_jobs SET run=? WHERE session=?').run(runId, session);
    return { keys: verified, lease: { repository, repositoryId, revision, runId, audience } };
  }
  async stop(session: string) {
    const row = this.host.db.prepare('SELECT * FROM investigation_jobs WHERE session=?').get(session);
    if (!row) return;
    if (row.repository !== this.host.dispatchRepository) throw Error('Unexpected dispatcher');
    const { query } = await this.github();
    let run = row.run;
    if (!run) {
      // If the create response was lost, never dispatch a replacement.
      const runs = z
        .object({ workflow_runs: z.array(z.object({ id, display_title: z.string() })) })
        .parse(
          await query('/actions/workflows/' + workflow + '/runs?event=workflow_dispatch&branch=main&per_page=100'),
        );
      run = runs.workflow_runs.find((r) => r.display_title === 'Twright investigation ' + session)?.id ?? null;
    }
    if (run) {
      const path = '/actions/runs/' + id.parse(run);
      const status = z.object({ status: z.string() }).parse(await query(path)).status;
      if (status !== 'completed') {
        try {
          await query(path + '/cancel', 'POST');
        } catch (error) {
          if (z.object({ status: z.string() }).parse(await query(path)).status !== 'completed') throw error;
        }
      }
    }
    this.host.db.prepare('DELETE FROM investigation_jobs WHERE session=?').run(session);
  }
  async recover() {
    for (const row of this.host.db.prepare('SELECT session FROM investigation_jobs').all())
      await this.stop(String(row.session));
  }
}

export type Work = { id: string; sha: string; method: string; input: Record<string, unknown> };
type Task = {
  archive?: string;
  work: Work;
  sent: boolean;
  resolve: (value: unknown) => void;
  reject: (e: Error) => void;
};

export class InvestigationWorker {
  private task?: Task;
  private secret?: string;
  private started?: ReturnType<InvestigationJobs['dispatch']>;
  private last = Date.now();
  private closed?: Promise<void>;
  private timer?: NodeJS.Timeout;
  constructor(
    private jobs: InvestigationJobs,
    private credentials: string,
    private scope: ReviewScope,
    private session: string,
    private audience: string,
  ) {}
  async execute(work: Work) {
    if (this.task || this.closed) throw Error('Worker unavailable');
    const { lease } = await (this.started ??= this.jobs.dispatch(this.session, this.audience, this.scope));
    this.scope.signal.throwIfAborted();
    if (this.task || this.closed) throw Error('Worker unavailable');
    this.last = Date.now();
    this.timer ??= setInterval(() => {
      if (Date.now() - this.last > (this.secret ? 45000 : 120000)) void this.close().catch(() => {});
    }, 1000).unref();
    const result = await new Promise<unknown>((resolve, reject) => {
      this.task = { work, resolve, reject, sent: false };
    });
    return { runId: lease.runId, output: result };
  }
  async handle(action: string, request: Request) {
    const auth = request.headers.get('Authorization');
    if (!auth?.startsWith('Bearer ') || !this.started || this.closed) return deny();
    const { keys, lease } = await this.started;
    if (action === 'claim') {
      if (this.secret || this.closed || !authenticateWorker(auth.slice(7), keys, lease)) return deny();
      this.last = Date.now();
      this.secret = randomBytes(32).toString('hex');
      return reply({ token: this.secret });
    }
    if (!this.secret || auth !== 'Bearer ' + this.secret || this.closed) return deny();
    this.last = Date.now();
    if (action === 'heartbeat') return reply({ ok: true });
    if (action === 'next') {
      for (let n = 0; n < 30 && !this.task && !this.closed; n++)
        await wait(200, undefined, { signal: this.scope.signal });
      const task = this.task;
      if (!task || task.sent) return reply({ work: null });
      await this.scope.authorize();
      if (task !== this.task || task.sent || this.closed) return deny();
      task.sent = true;
      return reply({ work: task.work });
    }
    const task = this.task;
    if (!task?.sent) return deny();
    const body = z
      .object({
        id: z.literal(task.work.id),
        archive: z.string().optional(),
        output: z.unknown().optional(),
        blocked: z.boolean().optional(),
      })
      .parse(await request.json());
    if (this.task !== task || this.closed) return deny();
    if (action === 'snapshot') {
      await this.scope.authorize();
      const archive = await sourceArchive(this.credentials, this.scope.repository, task.work.sha, this.scope.signal);
      this.scope.signal.throwIfAborted();
      if (this.closed || this.task !== task) return deny();
      task.archive = createHash('sha256').update(archive).digest('hex');
      return new Response(new Uint8Array(archive), {
        headers: {
          'cache-control': 'no-store',
          'content-type': 'application/gzip',
          'x-archive-sha256': task.archive,
          'x-commit': task.work.sha,
        },
      });
    }
    if (action !== 'result' || (!body.blocked && (!task.archive || task.archive !== body.archive))) return deny();
    this.task = undefined;
    if (body.blocked) task.reject(Error('Worker setup or observation blocked'));
    else task.resolve(body.output);
    return reply({ ok: true });
  }
  close() {
    return (this.closed ??= this.release());
  }
  private async release() {
    clearInterval(this.timer);
    this.task?.reject(Error('Worker disconnected'));
    this.task = undefined;
    if (!this.started) return;
    await this.started.catch(() => {});
    await this.jobs.stop(this.session);
  }
}
