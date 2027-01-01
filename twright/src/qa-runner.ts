import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { CursorApiError } from './cursor-cloud.js';
import type { Live, Progress } from './qa-suite.js';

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
  label: z.string(),
  automatic: z.boolean(),
  started: z.number(),
});
export type Job = z.infer<typeof jobSchema>;
type Target = { ref: string; head: string; kind: string; label: string };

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
  if (e instanceof CursorApiError && e.guidance) return e.guidance;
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
    return 'Cursor could not complete the plan. Check the cloud account and retry with a more specific goal.';
  if (message.includes('Adapter failed'))
    return 'The sandbox could not complete the attempt. Check its private adapter log.';
  if (message.includes('upload failed'))
    return 'The investigation finished but publication failed. The evidence remains on the runner.';
  return 'The runner could not verify this investigation. Inspect the private runner log.';
}

const event = z.object({
  action: z.string(),
  repository: z.object({ full_name: z.string() }),
  pull_request: pull.extend({
    user: z.object({ type: z.string() }),
    head: pull.shape.head.extend({ ref: z.string() }),
  }),
});
const reply = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
const active = "status IN ('queued','running','stopping')";
type Options = {
  repository: string;
  goal: string;
  webhookSecret: string;
  webhookBranchPrefix?: string;
  automatic?: () => boolean;
  connected?: () => boolean;
  catalog: () => Promise<Target[]>;
  current: (number: number) => Promise<unknown>;
  recover: () => Promise<void>;
  execute: (job: Job, live: Live) => Promise<void>;
};
export class QaController {
  private progress: Progress = {};
  private running?: { id: string; cancel: AbortController };
  private busy = false;
  private closed = false;
  private refresh?: Promise<Target[]>;
  private expires = 0;
  private healthy = false;
  private deliveries = Promise.resolve();
  constructor(
    private db: DatabaseSync,
    private options: Options,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, details TEXT NOT NULL, status TEXT NOT NULL,
        message TEXT, result TEXT, started INTEGER NOT NULL, pr TEXT, head TEXT
      );
      CREATE TABLE IF NOT EXISTS reviews (pr TEXT, head TEXT, PRIMARY KEY(pr,head));
      UPDATE jobs SET status='blocked', message='The controller disconnected. Start a fresh run.'
        WHERE status IN ('running','stopping');
    `);
  }

  private catalog() {
    if (!this.refresh || this.expires <= Date.now()) {
      this.expires = Date.now() + 60000;
      this.refresh = this.options.catalog().catch((error) => {
        this.expires = 0;
        throw error;
      });
    }
    return this.refresh;
  }

  private enqueue(target: Target, goal: string, strategy: string, automatic: boolean) {
    const job = jobSchema.parse({
      id: randomUUID(),
      repository: this.options.repository,
      ...target,
      goal,
      strategy,
      automatic,
      started: Date.now(),
    });
    this.db
      .prepare("INSERT INTO jobs (id,details,status,started,pr,head) VALUES (?,?,'queued',?,?,?)")
      .run(job.id, JSON.stringify(job), job.started, job.kind === 'pr' ? job.ref : null, job.head);
    return job.id;
  }

  private stop(id: string) {
    this.db
      .prepare(`UPDATE jobs SET status=CASE WHEN status='queued' THEN 'stopped' ELSE 'stopping' END
      WHERE id=? AND ${active}`)
      .run(id);
    if (this.running?.id === id) this.running.cancel.abort();
  }

  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    const input = request.method === 'POST' ? await request.json().catch(() => null) : {};
    if (!input || typeof input !== 'object') return reply({}, 400);
    if (path === '/api/qa/stop') {
      if (
        typeof input.id !== 'string' ||
        !this.db.prepare('SELECT id FROM jobs WHERE ' + active + ' AND id=?').get(input.id)
      )
        return reply({}, 409);
      this.stop(input.id);
      return reply({ status: 'stopping' });
    }
    const targets = await this.catalog().catch(() => undefined);
    const online = !!targets && this.healthy;
    if (path === '/api/qa/start') {
      if (!online) return reply({ error: 'Cloud controller unavailable.' }, 503);
      if (this.db.prepare('SELECT id FROM jobs WHERE ' + active).get())
        return reply({ error: 'A run is in progress. Open Live to follow it.' }, 409);
      const target = targets.find((t) => t.kind === input.kind && t.ref === input.ref && t.head === input.head);
      if (
        !target ||
        input.repository !== this.options.repository ||
        !['extend', 'explore', 'saved'].includes(input.strategy) ||
        typeof input.goal !== 'string' ||
        !input.goal.trim() ||
        input.goal.length > 2000 ||
        input.goal.includes('\0')
      )
        return reply({ error: 'Select an available revision and supply a goal.' }, 400);
      return reply({ id: this.enqueue(target, input.goal, input.strategy, false) }, 201);
    }
    const row = this.db
      .prepare(`SELECT * FROM jobs ORDER BY CASE WHEN status IN ('running','stopping') THEN 0
      WHEN status='queued' THEN 1 ELSE 2 END, CASE WHEN status='queued' THEN rowid ELSE -rowid END LIMIT 1`)
      .get();
    const job = row
      ? { ...JSON.parse(String(row.details)), status: row.status, message: row.message, result: row.result }
      : null;
    return reply({
      online,
      catalog: targets ? [{ repository: this.options.repository, targets }] : [],
      job,
      progress: row && row.id === this.running?.id ? this.progress : {},
    });
  }

  async webhook(request: Request) {
    if (request.method !== 'POST') return reply({}, 405);
    const raw = Buffer.from(await request.arrayBuffer());
    const received = request.headers.get('x-hub-signature-256') ?? '';
    const expected = createHmac('sha256', this.options.webhookSecret).update(raw).digest();
    if (!/^sha256=[a-f0-9]{64}$/.test(received) || !timingSafeEqual(expected, Buffer.from(received.slice(7), 'hex')))
      return reply({}, 403);
    if (request.headers.get('x-github-event') !== 'pull_request') return reply({ ignored: true });
    const message = event.safeParse(await new Response(raw).json().catch(() => null));
    if (!message.success) return reply({}, 400);
    const { action, repository, pull_request: p } = message.data;
    if (
      !['opened', 'reopened', 'synchronize', 'ready_for_review', 'closed', 'converted_to_draft'].includes(action) ||
      repository.full_name !== this.options.repository ||
      p.head.repo?.full_name !== this.options.repository ||
      this.options.connected?.() === false ||
      !this.options.webhookBranchPrefix ||
      !p.head.ref.startsWith(this.options.webhookBranchPrefix) ||
      p.user.type !== 'User' ||
      p.head.ref.startsWith('twright/regression-')
    )
      return reply({ ignored: true });
    // Serialize fresh head checks. A delayed delivery must never cancel a newer head.
    const task = this.deliveries.then(async () => {
      const current = pull
        .extend({ state: z.string(), head: pull.shape.head.extend({ ref: z.literal(p.head.ref) }) })
        .parse(await this.options.current(p.number));
      if (
        current.number !== p.number ||
        current.head.sha !== p.head.sha ||
        current.head.repo?.full_name !== this.options.repository
      )
        return reply({ ignored: true });
      const ref = String(p.number);
      const runnable = current.state === 'open' && !current.draft;
      this.expires = 0;
      for (const row of this.db.prepare('SELECT id,head FROM jobs WHERE pr=? AND ' + active).all(ref))
        if (!runnable || row.head !== current.head.sha) this.stop(String(row.id));
      if (!runnable || this.options.automatic?.() === false || ['closed', 'converted_to_draft'].includes(action))
        return reply({ ignored: true });
      const head = current.head.sha;
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const fresh = this.db.prepare('INSERT OR IGNORE INTO reviews VALUES (?,?)').run(ref, head).changes;
        const id = fresh
          ? this.enqueue(
              { kind: 'pr', ref, head, label: '#' + ref + ' · ' + current.title.slice(0, 145) },
              this.options.goal,
              'extend',
              true,
            )
          : undefined;
        this.db.exec('COMMIT');
        return id ? reply({ id }, 202) : reply({ duplicate: true });
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    });
    this.deliveries = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  async tick() {
    if (this.busy || this.closed) return;
    this.busy = true;
    try {
      if (!this.healthy) {
        await this.options.recover();
        this.healthy = true;
      }
      if (this.closed) return;
      const row = this.db.prepare("SELECT details FROM jobs WHERE status='queued' ORDER BY rowid LIMIT 1").get();
      if (!row) return;
      const job = jobSchema.parse(JSON.parse(String(row.details)));
      const update = (status: string, message: string | null, result?: string) =>
        this.db
          .prepare('UPDATE jobs SET status=?,message=?,result=? WHERE id=?')
          .run(status, message, result ?? null, job.id);
      if (this.options.connected?.() === false || (job.automatic && this.options.automatic?.() === false))
        return void update('stopped', 'The repository or automatic review has been paused.');
      const remaining = job.started + 30 * 60000 - Date.now();
      if (remaining <= 0) return void update('blocked', 'Queue deadline expired.');
      update('running', null);
      const cancel = new AbortController();
      const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(remaining)]);
      this.running = { id: job.id, cancel };
      this.progress = {};
      const live: Live = {
        expectedHead: job.head,
        strategy: job.strategy,
        signal,
        update: (data) => {
          if (signal.aborted) return;
          const prior = this.progress.message;
          Object.assign(this.progress, data);
          if (data.message && prior !== data.message)
            this.progress.events = [...(this.progress.events ?? []), { at: Date.now(), message: data.message }].slice(
              -30,
            );
        },
      };
      try {
        await this.options.execute(job, live);
        signal.throwIfAborted();
        if (!this.progress.result || !/^\/runs\/[a-f0-9]{32}$/.test(this.progress.result))
          throw Error('No verified report.');
        update('complete', 'Results ready', this.progress.result);
      } catch (error) {
        this.healthy = false;
        const status = cancel.signal.aborted ? 'stopped' : 'blocked';
        const message = cancel.signal.aborted
          ? 'Run stopped.'
          : signal.aborted
            ? 'Investigation deadline expired.'
            : runnerError(error);
        update(status, message);
        const hint =
          error instanceof Error &&
          /^(Cursor Cloud API returned |GitHub [A-Z]+ \/[^ ]+ returned )\d{3}$/.test(error.message)
            ? error.message
            : error instanceof z.ZodError
              ? 'Validation failed at ' + error.issues[0]?.path.join('.')
              : '';
        console.error('Twright', job.id, status, message, hint);
      } finally {
        this.running = undefined;
        this.progress = {};
      }
    } finally {
      this.busy = false;
    }
  }

  purge() {
    this.db.prepare('DELETE FROM jobs WHERE started<?').run(Date.now() - 7 * 86400000);
  }

  shutdown() {
    this.closed = true;
    this.running?.cancel.abort();
  }
}
