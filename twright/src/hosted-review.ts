import { createHmac, timingSafeEqual } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { CursorCloud } from './cursor-cloud.js';
import { connect } from './github-app.js';
import { InvestigationBroker, type InvestigationObservation } from './investigation.js';
import type { Binding, HostedAccess, Viewer } from './qa-access.js';
import { type Assessment, type ReviewEvidence, type ReviewScope } from './qa-assessment.js';
import { type ActionsJob, readActionsCI } from './qa-ci.js';
import type { QaStore } from './qa-store.js';
import {
  type Citation,
  evaluateReview,
  gapFor,
  hash,
  instructions,
  nativeChecks,
  openChecks,
  type Proposal,
  plan,
  safe,
  schema,
} from './review-evidence.js';
import { proposalLink, publish, type Query } from './review-publication.js';

type RequestType = 'automatic' | 'propose' | 'full';
type Session = ReturnType<InvestigationBroker['open']>;
type Regressions = (ctx: {
  assessment: Assessment;
  request: RequestType;
  automaticTests: boolean;
  signal: AbortSignal;
  authorize: () => Promise<void>;
  authorizeWrite: () => Promise<void>;
  ci: ActionsJob[];
  changedPaths: string[];
  observations: InvestigationObservation[];
  maintenance: string;
  proposals: Proposal[];
  selectedCases?: string[];
  replayOf?: string;
  previousId?: string;
  refreshCI?: () => Promise<ActionsJob[]>;
  waitForCI?: (pending: ReviewEvidence, reconcile: (jobs: ActionsJob[]) => boolean) => Promise<void>;
  invoke: Session['invoke'];
}) => Promise<{ evidence: ReviewEvidence; maintenance: string; proposal?: string }>;
type Services = {
  store: QaStore;
  access: Pick<HostedAccess, 'binding' | 'assertActive' | 'authorizeCommand'>;
  config: {
    origin: string;
    credentials: string;
    dispatchRepository: string;
    cursorApiKey: string;
    webhookSecret: string;
    hosted: { blackboxOrigin: string; slug: string; funded: boolean };
  };
  regressions?: Regressions;
  catalog?: (repository: string, base: string) => Promise<unknown[]>;
  page?: (request: Request, viewer: Viewer) => Promise<Response>;
  forward?: (request: Request) => Promise<Response>;
};
type Providers = {
  github: (repository: string, write: boolean) => Promise<{ app: { appId: number; slug: string }; query: Query }>;
  cloud: Pick<CursorCloud, 'recover' | 'workspace'>;
  broker: Pick<InvestigationBroker, 'recover' | 'open' | 'handle'>;
};
type CommandActor = {
  githubId: number;
  commentId: number;
  createdAt: string;
  contentHash: string;
  assessment: string;
};
type ReviewJob = {
  id: string;
  binding: Binding;
  title: string;
  state:
    | 'queued'
    | 'investigating'
    | 'publishing'
    | 'unpublished'
    | 'complete'
    | 'stopped'
    | 'superseded'
    | 'interrupted';
  request: RequestType;
  followup?: string;
  requirementEdit?: boolean;
  debit?: { start: number; end?: number };
  actor?: CommandActor;
  replayOf?: string;
  ci: ActionsJob[];
  observations: InvestigationObservation[];
  proposals: Proposal[];
  locations: Record<string, Citation>;
  maintenance: string;
  started?: number;
  ended?: number;
  released?: number;
  agent?: string;
  run?: string;
  proposal?: string;
  comment?: string;
  check?: string;
  previous?: string;
  selectedCases?: string[];
};
const id = z.number().int().positive();
const repo = z.object({ id, full_name: z.string() });
const ref = z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/), ref: z.string(), repo });
const pull = z.object({
  number: id,
  state: z.string(),
  draft: z.boolean(),
  title: z.string(),
  body: z.string().nullable(),
  user: z.object({ type: z.string() }),
  author_association: z.string(),
  head: ref,
  base: ref,
});
const event = z.object({
  action: z.string(),
  installation: z.object({ id }),
  repository: repo,
  pull_request: pull.optional(),
  issue: z.object({ number: id, pull_request: z.object({}) }).optional(),
  sender: z.object({ id }).optional(),
  comment: z
    .object({ id, body: z.string(), created_at: z.iso.datetime(), user: z.object({ id, type: z.string() }) })
    .optional(),
});
type Pull = z.infer<typeof pull>;
const empty = (): ReviewEvidence => ({ questions: [], observations: [], findings: [] });
const blocked = (reason: string, expected?: string, owner?: string, action?: string): ReviewEvidence => ({
  ...empty(),
  questions: [gapFor(reason, expected, owner, action)],
});
const response = (status = 404, value: unknown = {}) =>
  Response.json(value, { status, headers: { 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer' } });
const describePR = (p: Pull) => p.title + '\n' + (p.body ?? '');
const maintenance = 'No reusable tests proposed.';

function eligible(p: Pull, b: Binding) {
  return (
    p.state === 'open' &&
    !p.draft &&
    p.user.type === 'User' &&
    ['MEMBER', 'OWNER', 'COLLABORATOR'].includes(p.author_association) &&
    [p.head, p.base].every((side) => side.repo.id === b.repositoryId && side.repo.full_name === b.repository) &&
    !p.head.ref.startsWith('twright/regression-')
  );
}

function scopeFor(p: Pull, b: Binding, kind: RequestType): ReviewScope {
  return {
    binding: b.id,
    repository: b.repository,
    pr: p.number,
    head: p.head.sha,
    base: p.base.sha,
    headRef: p.head.ref,
    baseRef: p.base.ref,
    requirements: hash(describePR(p)),
    policy: hash(b),
    suite: p.base.sha,
    selection: kind === 'full' || b.fullRegression ? 'full' : 'targeted',
  };
}

function providers({ config, store }: Services): Providers {
  return {
    github: (repository, write) =>
      connect(
        config.credentials,
        repository,
        write
          ? { checks: 'write', pull_requests: 'write', contents: 'read' }
          : { contents: 'read', pull_requests: 'read', actions: 'read' },
      ),
    cloud: new CursorCloud(store.db, config.cursorApiKey),
    broker: new InvestigationBroker({
      db: store.db,
      origin: config.origin,
      dispatchRepository: config.dispatchRepository,
      credentials: config.credentials,
    }),
  };
}

async function changes(query: Query, pr: number) {
  const files = [];
  for (let page = 1; page <= 30; page++) {
    const chunk = z
      .array(z.object({ filename: z.string(), status: z.string(), patch: z.string().optional() }))
      .parse(await query('/pulls/' + pr + '/files?per_page=100&page=' + page));
    files.push(...chunk);
    if (chunk.length < 100) return files;
  }
  throw Error('Incomplete PR diff.');
}

function append(a: ReviewEvidence, b: ReviewEvidence): ReviewEvidence {
  return {
    questions: [...a.questions, ...b.questions],
    observations: [...a.observations, ...b.observations],
    findings: [...a.findings, ...b.findings],
  };
}

// Only a saved assertion derived from the cited observation can support
// that finding. Keep both observations and their independent run identities.
function appendSuite(before: Assessment, suite: ReviewEvidence): ReviewEvidence {
  const findings = structuredClone(before.findings);
  for (const report of suite.findings) {
    const row = report.observations.length === 1 && suite.observations.find((o) => o.id === report.observations[0]);
    const source = row && row.method !== 'source' && row.run?.supports;
    const original = source && findings.find((f) => f.observations.includes(source));
    if (original) original.observations.push(...report.observations);
    else findings.push(report);
  }
  return { ...append(before, suite), findings };
}

function ciResults(jobs: ActionsJob[], keys: string[]) {
  const proof = empty();
  const candidates = nativeChecks(jobs);
  for (const key of new Set(keys)) {
    const row = candidates.find((c) => c.result.decision !== 'investigate' && c.result.key === key);
    if (!row || row.result.decision !== 'reuse') {
      proof.questions.push(
        gapFor(
          'CI is pending or could not be verified.',
          'Verify the selected CI step ' + hash(key).slice(0, 8),
          'CI owner',
          'Inspect the workflow result.',
        ),
      );
      continue;
    }
    const { spec, result } = row;
    const question = 'ci-' + hash(spec);
    const failed = result.step.conclusion === 'failure';
    const label = safe(spec.job + ' / ' + spec.step);
    proof.questions.push({
      id: question,
      kind: 'runtime',
      required: true,
      expected: label + ' succeeds',
      requirement: result.job.workflow,
    });
    proof.observations.push({
      id: question,
      question,
      method: 'ci',
      revision: spec.head,
      actual: failed ? 'Command failed' : 'Command passed',
      evidence: result.url,
      assertion: hash(spec.command),
      actions: [label],
      inputs: spec.inputs,
      environment: spec.environment,
      executor: 'Actions ' + result.job.job,
      verdict: failed ? 'failed' : 'passed',
    });
    if (failed)
      proof.findings.push({
        id: question,
        observations: [question],
        title: label + ' failed',
        severity: 'medium',
        impact: 'The repository check failed. The application impact is unknown.',
        next: 'Inspect the failing CI step.',
      });
  }
  return proof;
}

export async function createReviewRoutes(services: Services, io = providers(services)) {
  const { store, config, access } = services;
  const { db, assessments } = store;
  const { cloud, broker } = io;
  const origin = config.hosted.blackboxOrigin;
  db.exec(`CREATE TABLE IF NOT EXISTS qa_reviews (
 id TEXT PRIMARY KEY, data TEXT NOT NULL, delivery TEXT NOT NULL UNIQUE);
 CREATE TABLE IF NOT EXISTS qa_review_events (delivery TEXT PRIMARY KEY);`);
  const jobs = new Map<string, { abort: AbortController; done: Promise<void>; job: ReviewJob }>();
  const save = (j: ReviewJob) => db.prepare('UPDATE qa_reviews SET data=? WHERE id=?').run(JSON.stringify(j), j.id);
  const read = (id: string): ReviewJob | undefined => {
    const row = db.prepare('SELECT data FROM qa_reviews WHERE id=?').get(id);
    return row ? JSON.parse(String(row.data)) : undefined;
  };
  let closing = false;
  const deliveries = new Map<string, Promise<Response>>();
  const spent = (scope: ReviewScope) => {
    const rows = db
      .prepare(`SELECT json_extract(data, '$.debit.start') start, json_extract(data, '$.debit.end') end
      FROM qa_reviews JOIN qa_assessments USING (id)
      WHERE binding=? AND repository=? AND pr=? AND json_extract(document, '$.scope.head')=?`)
      .all(scope.binding, scope.repository, scope.pr, scope.head);
    return rows.reduce(
      (total, row) => total + (row.start ? Math.max(0, Number(row.end ?? Date.now()) - Number(row.start)) : 0),
      0,
    );
  };
  const latest = (s: ReviewScope) => assessments.latest(s.binding, s.repository, s.pr);
  async function commandAllowed(
    actor: CommandActor,
    target: Assessment | undefined,
    scope: ReviewScope,
    binding: Binding,
    query: Query,
    permission: 'spend' | 'publish',
  ) {
    const created = Date.parse(actor.createdAt);
    if (
      !target ||
      actor.assessment !== target.id ||
      !isDeepStrictEqual({ ...target.scope, selection: scope.selection }, scope) ||
      !Number.isFinite(created) ||
      created < target.created ||
      created > Date.now()
    )
      return false;
    const source = z
      .object({
        id: z.literal(actor.commentId),
        user: z.object({ id: z.literal(actor.githubId), type: z.literal('User') }),
        issue_url: z.literal('https://api.github.com/repos/' + scope.repository + '/issues/' + scope.pr),
        created_at: z.literal(actor.createdAt),
        updated_at: z.literal(actor.createdAt),
        body: z.string(),
      })
      .safeParse(await query('/issues/comments/' + actor.commentId));
    return (
      source.success &&
      hash(source.data.body) === actor.contentHash &&
      access.authorizeCommand(binding, actor.githubId, permission)
    );
  }
  function cancel(id: string, reason: 'stopped' | 'superseded' | 'interrupted') {
    const active = jobs.get(id);
    if (!active) return;
    active.job.state = reason;
    active.abort.abort();
    save(active.job);
  }

  async function execute(job: ReviewJob, abort: AbortController) {
    const { binding, request } = job;
    let a = assessments.get(job.id)!;
    const s = a.scope;
    const previous = job.previous ? assessments.get(job.previous) : undefined;
    const old = job.previous ? read(job.previous) : undefined;
    const history = assessments.history(s.binding, s.repository, s.pr).filter((r) => r.id !== a.id);
    const remaining = Math.max(0, Math.min(binding.budgetMinutes, 30) * 60000 - spent(s));
    const deadline = Date.now() + remaining;
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(remaining)]);
    const active = async () => {
      abort.signal.throwIfAborted();
      if (latest(s)?.id !== a.id || !config.hosted.funded || hash(access.binding(s.repository) ?? {}) !== s.policy)
        throw Error('Review no longer eligible');
      await access.assertActive(binding);
    };
    await active();
    const { query } = await io.github(s.repository, false);
    async function current(permission: 'spend' | 'publish' = 'spend') {
      await active();
      const p = pull.parse(await query('/pulls/' + s.pr));
      if (
        !eligible(p, binding) ||
        !isDeepStrictEqual(scopeFor(p, binding, request), s) ||
        (job.actor && !(await commandAllowed(job.actor, previous, s, binding, query, permission)))
      ) {
        cancel(a.id, 'superseded');
        throw Error('Stale assessment');
      }
      abort.signal.throwIfAborted();
      if (latest(s)?.id !== a.id) throw Error('Superseded assessment');
      return p;
    }
    async function authorize(permission: 'spend' | 'publish' = 'spend') {
      signal.throwIfAborted();
      await current(permission);
      signal.throwIfAborted();
    }
    async function post(waiting = false) {
      job.state = 'publishing';
      save(job);
      await current('publish');
      const writer = await io.github(s.repository, true);
      if (writer.app.slug !== config.hosted.slug) throw Error('Wrong publisher');
      const links = await publish(
        { assessment: a, origin, locations: job.locations, proposal: job.proposal, previous: job.previous, waiting },
        writer,
        async () => {
          await current('publish');
        },
      );
      Object.assign(job, links);
      save(job);
    }
    if (job.state === 'publishing' || job.state === 'unpublished') {
      await post();
      job.state = 'complete';
      save(job);
      return;
    }
    if (job.state === 'investigating') {
      a = assessments.save(a.id, a.version, append(a, blocked('Controller restarted during review.')));
      await post();
      job.state = 'interrupted';
      save(job);
      return;
    }
    const p = await current();
    if (job.requirementEdit || !remaining) {
      const reason = job.requirementEdit
        ? blocked(
            'The PR requirements changed.',
            'Review the updated requirement',
            'Repository maintainer',
            'Ask Twright for a focused check on this revision.',
          )
        : blocked(
            'The approved time for this revision has been used.',
            undefined,
            'Workspace owner',
            'Review the time allowance before requesting another check.',
          );
      a = assessments.save(a.id, a.version, reason);
      await post();
      job.state = 'complete';
      save(job);
      return;
    }
    job.state = 'investigating';
    job.debit = { start: Date.now() };
    save(job);
    const ci = () => readActionsCI(query, s.repository, s.head, s.pr, s.base);
    const startSession = () =>
      broker.open({
        ...s,
        signal,
        authorize,
        checkCommand: async (command) => {
          const matching = (jobs: ActionsJob[]) =>
            nativeChecks(jobs).some((c) => c.spec.command === command.trim() && c.result.decision !== 'investigate');
          if (matching(job.ci) || matching(await ci())) throw Error('Already owned by CI');
        },
      });
    let session = startSession();
    async function release() {
      if (!job.debit || job.debit.end !== undefined) return;
      await session.close();
      job.debit.end = Date.now();
      save(job);
    }
    async function investigate(files: Awaited<ReturnType<typeof changes>>) {
      job.ci = await ci().catch(() => []);
      save(job);
      if (job.followup && /\b(iphone|ios|ipad|safari|android|mobile|firefox|webkit)\b/i.test(job.followup))
        return blocked(
          'Only desktop Chromium is available.',
          'Requested device coverage',
          'Workspace owner',
          'Connect an approved device and request the check again.',
        );
      if (job.replayOf || job.request === 'propose' || (!job.followup && job.actor && job.request === 'full'))
        return empty();
      if (!files.length) return empty();
      const prior = openChecks(history).filter(({ failed }) => failed.revision !== s.head);
      const unresolved = prior.map(({ assessment, failed, question }) => {
        const priorJob = read(assessment);
        const proposal = priorJob?.proposals.find((t) => t.check.evidence === failed.evidence);
        return {
          expected: question.expected,
          input: priorJob?.observations.find((v) => v.id === failed.evidence)?.input,
          proposal: proposal && { ...proposal, save: undefined },
          caseId: failed.method === 'source' ? undefined : failed.run?.caseId,
        };
      });
      const covered = nativeChecks(job.ci).flatMap(({ result }) =>
        result.decision === 'investigate'
          ? []
          : [
              {
                key: result.key,
                name: result.job.name,
                step: result.step.name,
                decision: result.decision,
                conclusion: result.step.conclusion,
              },
            ],
      );
      const catalog = await services.catalog?.(s.repository, s.base).catch(() => []);
      const prompt = [
        instructions,
        'For every unresolved item use fresh observations on the new HEAD with identical inputs, actions, check and rule. Replace observation ids with fresh ones. Leave verification open if this is impossible.',
        JSON.stringify({
          repository: s.repository,
          pr: s.pr,
          head: s.head,
          base: s.base,
          description: describePR(p).slice(0, 8000),
          request: job.followup,
          unresolved,
          catalog: catalog?.slice(0, 250),
          files: files.slice(0, 100).map((f) => ({ ...f, patch: f.patch?.slice(0, 1000) })),
          trustedCI: covered.slice(0, 64),
          jobs: job.ci.slice(0, 25).map((j) => ({
            name: j.name,
            checkout: j.checkout,
            status: j.status,
            conclusion: j.conclusion,
            steps: j.steps.map((x) => [x.name, x.conclusion]).slice(0, 35),
          })),
        }),
      ].join('\n');
      await authorize();
      const workspace = cloud.workspace(
        a.id,
        signal,
        (agent, run) => {
          job.agent = agent;
          job.run = run;
          save(job);
        },
        session.server,
      );
      job.started = Date.now();
      save(job);
      let raw: z.infer<typeof plan>;
      try {
        raw = plan.parse(await workspace.ask(prompt, schema));
      } finally {
        job.ended = Date.now();
        job.observations = [...session.observations];
        save(job);
        await workspace.close();
        job.released = Date.now();
        save(job);
      }
      const result = evaluateReview(a, raw, session.observations, describePR(p), prior);
      job.proposals = result.proposals;
      job.locations = result.locations;
      job.maintenance = result.maintenance;
      job.selectedCases = raw.selectedCases;
      if (!raw.ci?.length) return result.evidence;
      const keys = raw.ci;
      const waiting = () =>
        nativeChecks(job.ci).some(({ result }) => result.decision === 'follow' && keys.includes(result.key));
      if (waiting()) {
        await session.close();
        session = startSession();
      }
      while (waiting() && Date.now() + 10000 < deadline) {
        await wait(10000, undefined, { signal });
        await authorize();
        job.ci = await ci();
      }
      const fromCI = ciResults(job.ci, keys);
      return raw.questions.length || raw.gaps.length ? append(result.evidence, fromCI) : fromCI;
    }
    try {
      const files = await changes(query, s.pr);
      const evidence = await investigate(files);
      await authorize();
      if (
        job.actor &&
        previous?.scope.head === s.head &&
        previous.scope.base === s.base &&
        previous.scope.requirements === s.requirements
      ) {
        const carry = (id: string) => !!job.followup || !id.startsWith('suite-');
        for (const row of previous.questions.filter((q) => carry(q.id) && !(old?.requirementEdit && job.followup)))
          if (!evidence.questions.some((q) => q.id === row.id)) evidence.questions.push(row);
        for (const row of previous.observations.filter((o) => carry(o.question)))
          if (!evidence.observations.some((o) => o.id === row.id)) evidence.observations.push(row);
        const retained = new Set(evidence.observations.map((o) => o.id));
        for (const row of previous.findings.filter((f) => carry(f.id))) {
          const observations = row.observations.filter((id) => retained.has(id));
          if (observations.length && !evidence.findings.some((f) => f.id === row.id))
            evidence.findings.push({ ...row, observations });
        }
        if (old) {
          job.selectedCases ??= old.selectedCases;
          if (!job.replayOf) job.proposals.push(...old.proposals);
          job.observations.push(...old.observations);
          Object.assign(job.locations, old.locations);
        }
      }
      a = assessments.save(a.id, a.version, evidence);
      save(job);
      const runSuite = services.regressions && !job.followup && (files.length || job.actor);
      if (!runSuite && !job.followup && (s.selection === 'full' || job.request === 'propose'))
        a = assessments.save(a.id, a.version, append(a, blocked('Regression execution is unavailable.')));
      if (runSuite) {
        if (a.findings.length) await post();
        job.state = 'investigating';
        save(job);
        const beforeSuite = a;
        const suite = await services.regressions!({
          assessment: a,
          request: job.request,
          automaticTests: binding.automaticTests,
          signal,
          authorize,
          ci: job.ci,
          observations: job.observations,
          proposals: job.proposals,
          maintenance: job.maintenance,
          changedPaths: files.map((f) => f.filename),
          selectedCases: job.selectedCases,
          replayOf: job.replayOf,
          previousId:
            previous?.scope.head === s.head &&
            previous.scope.base === s.base &&
            previous.scope.requirements === s.requirements
              ? previous.id
              : undefined,
          refreshCI: async () => {
            await authorize();
            job.ci = await ci();
            save(job);
            return job.ci;
          },
          waitForCI: async (pending, reconcile) => {
            await release();
            await authorize();
            a = assessments.save(a.id, a.version, appendSuite(beforeSuite, pending));
            if (!beforeSuite.findings.length) {
              await post(!a.findings.length);
              job.state = 'investigating';
              save(job);
            }
            // One refresh per round for all outstanding tests. Leave enough
            // time to report an incomplete result when the review expires.
            while (Date.now() + 10000 < deadline) {
              await authorize();
              const fresh = await ci().catch(() => undefined);
              await authorize();
              if (!fresh) break;
              job.ci = fresh;
              save(job);
              if (!reconcile(fresh) || Date.now() + 10000 >= deadline) break;
              await wait(10000, undefined, { signal });
            }
          },
          invoke: session.invoke,
          authorizeWrite: async () => {
            await authorize('publish');
            if (job.replayOf || (!binding.automaticTests && !(job.actor && job.request === 'propose')))
              throw Error('Proposal requires approval');
          },
        });
        await authorize();
        a = assessments.save(a.id, a.version, appendSuite(beforeSuite, suite.evidence));
        job.proposal = proposalLink(s.repository, suite.proposal);
        job.maintenance = safe(suite.maintenance);
        save(job);
      }
    } catch (error) {
      if (abort.signal.aborted || (job.state as string) === 'publishing') throw error;
      a = assessments.save(
        a.id,
        a.version,
        append(
          a,
          blocked(
            signal.aborted ? 'Approved investigation time expired.' : 'The controller could not verify this change.',
          ),
        ),
      );
    } finally {
      await release();
    }
    if (!job.replayOf) {
      const gaps = empty();
      for (const item of openChecks([a, ...history])) {
        if (item.assessment === a.id || item.failed.revision === s.head) continue;
        const q = gapFor('Retest needed on the new revision.', item.question.expected);
        if (!gaps.questions.some((row) => row.id === q.id) && !a.questions.some((row) => row.id === q.id))
          gaps.questions.push(q);
      }
      if (gaps.questions.length) a = assessments.save(a.id, a.version, append(a, gaps));
    }
    await post();
    job.state = 'complete';
    save(job);
  }

  function enqueue(job: ReviewJob) {
    if (closing || jobs.has(job.id)) return;
    const s = assessments.get(job.id)!.scope;
    const previous: Promise<void>[] = [];
    for (const [id, active] of jobs) {
      const other = assessments.get(id)!.scope;
      if (other.binding === s.binding && other.pr === s.pr) {
        cancel(id, 'superseded');
        previous.push(active.done);
      }
    }
    const abort = new AbortController();
    const done = Promise.all(previous)
      .then(async () => {
        if (!abort.signal.aborted) await execute(job, abort);
      })
      .catch(() => {
        if (!abort.signal.aborted) job.state = job.state === 'publishing' ? 'unpublished' : 'interrupted';
        save(job);
      })
      .finally(() => jobs.delete(job.id));
    jobs.set(job.id, { abort, done, job });
  }

  async function receive(req: Request) {
    if (closing || !config.hosted.funded) return response(403);
    const signature = req.headers.get('x-hub-signature-256') ?? '';
    const delivery = req.headers.get('x-github-delivery') ?? '';
    const kind = req.headers.get('x-github-event');
    const raw = Buffer.from(await req.arrayBuffer());
    if (
      !/^sha256=[a-f0-9]{64}$/.test(signature) ||
      !timingSafeEqual(
        Buffer.from(signature.slice(7), 'hex'),
        createHmac('sha256', config.webhookSecret).update(raw).digest(),
      )
    )
      return response(403);
    if (!z.uuid().safeParse(delivery).success) return response(400);
    if (kind !== 'pull_request' && kind !== 'issue_comment') return response(200, { ignored: true });
    if (db.prepare('SELECT 1 FROM qa_review_events WHERE delivery=?').get(delivery))
      return response(200, { duplicate: true });
    const parsed = event.safeParse(await new Response(raw).json().catch(() => null));
    if (!parsed.success) return response(200, { ignored: true });
    const { repository, installation, pull_request: sent, issue } = parsed.data;
    const b = access.binding(repository.full_name);
    if (!b || b.repositoryId !== repository.id || b.installation !== installation.id)
      return response(200, { ignored: true });
    const pr = kind === 'pull_request' ? sent?.number : issue?.number;
    if (!pr) return response(200, { ignored: true });
    // Arrival order is untrusted. Always check the live PR after the preceding delivery has settled.
    const slot = b.id + '#' + pr;
    const pending = (deliveries.get(slot) ?? Promise.resolve())
      .then(async () => {
        if (closing || !config.hosted.funded || !isDeepStrictEqual(access.binding(b.repository), b))
          return response(403);
        return schedule(parsed.data, kind, b, pr, delivery);
      })
      .catch(() => response(503));
    deliveries.set(slot, pending);
    try {
      return await pending;
    } finally {
      if (deliveries.get(slot) === pending) deliveries.delete(slot);
    }
  }

  async function schedule(payload: z.infer<typeof event>, kind: string, b: Binding, pr: number, delivery: string) {
    const { pull_request: sent, comment, action } = payload;
    let request: RequestType = b.fullRegression ? 'full' : 'automatic';
    let actor: CommandActor | undefined, followup: string | undefined, replayOf: string | undefined;
    const last = assessments.latest(b.id, b.repository, pr);
    if (kind === 'issue_comment') {
      if (!comment || action !== 'created' || comment.user.type !== 'User' || !last)
        return response(200, { ignored: true });
      const match = /^@twright\s+(check\s+.{1,500}|full regression|propose tests|replay [\da-f-]{36})\s*$/i.exec(
        comment.body,
      );
      if (!match) return response(200, { ignored: true });
      if (payload.sender?.id !== comment.user.id) return response(403);
      actor = {
        githubId: comment.user.id,
        commentId: comment.id,
        createdAt: comment.created_at,
        contentHash: hash(comment.body),
        assessment: last.id,
      };
      const command = match[1]!;
      if (/^replay /i.test(command)) {
        replayOf = command.slice(7);
        request = 'full';
      } else if (/^check /i.test(command)) followup = command.slice(6);
      else request = command.toLowerCase() === 'full regression' ? 'full' : 'propose';
    } else if (
      !sent ||
      !['opened', 'reopened', 'synchronize', 'ready_for_review', 'closed', 'converted_to_draft', 'edited'].includes(
        action,
      ) ||
      sent.head.repo.id !== b.repositoryId
    )
      return response(200, { ignored: true });
    await access.assertActive(b);
    const { query } = await io.github(b.repository, false);
    const p = pull.parse(await query('/pulls/' + pr));
    const scope = scopeFor(p, b, request);
    if (
      p.number !== pr ||
      hash(scopeFor(sent ?? p, b, request)) !== hash(scope) ||
      latest(scope)?.id !== last?.id ||
      access.binding(b.repository)?.id !== b.id
    )
      return response(200, { ignored: true });
    if (!eligible(p, b)) {
      if (last) cancel(last.id, 'superseded');
      return response(200, { ignored: true });
    }
    if (actor) {
      if (
        !(await commandAllowed(actor, last, scope, b, query, 'spend')) ||
        (request === 'propose' && !(await access.authorizeCommand(b, actor.githubId, 'publish')))
      )
        return response(403);
      if (replayOf) {
        const target = assessments.get(replayOf);
        if (!target || target.scope.pr !== pr || target.scope.binding !== b.id) return response(404);
      }
    }
    if (closing || latest(scope)?.id !== last?.id || !isDeepStrictEqual(access.binding(b.repository), b))
      return response(200, { ignored: true });
    const ignored = last && !actor && isDeepStrictEqual({ ...last.scope, selection: scope.selection }, scope);
    db.exec('BEGIN IMMEDIATE');
    let job: ReviewJob | undefined;
    try {
      if (!db.prepare('INSERT OR IGNORE INTO qa_review_events VALUES (?)').run(delivery).changes || ignored) {
        db.exec('COMMIT');
        return response(200, { duplicate: true });
      }
      const key = actor ? 'comment-' + comment!.id : hash([scope, last?.id]);
      const a = assessments.begin(scope, key);
      if (!read(a.id)) {
        job = {
          id: a.id,
          binding: b,
          title: p.title,
          state: 'queued',
          request,
          actor,
          followup,
          requirementEdit:
            !actor && action === 'edited' && last?.scope.head === scope.head && last.scope.base === scope.base,
          replayOf,
          ci: [],
          observations: [],
          proposals: [],
          locations: {},
          maintenance,
          previous: last?.id,
        };
        db.prepare('INSERT INTO qa_reviews VALUES (?,?,?)').run(a.id, JSON.stringify(job), delivery);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (job) enqueue(job);
    return response(202, { accepted: !!job });
  }

  async function handle(req: Request, viewer: Viewer) {
    const url = new URL(req.url);
    if (url.origin !== origin) return response();
    if (url.pathname === '/qa/api/reviews' && req.method === 'GET') {
      const reviews = [];
      for (const b of await viewer.bindings()) {
        if (!(await viewer.authorize(b.id, b.repository, 'report'))) continue;
        const latest = db
          .prepare(
            'SELECT id FROM qa_assessments WHERE binding=? AND repository=? AND serial IN (SELECT MAX(serial) FROM qa_assessments WHERE binding=? GROUP BY pr)',
          )
          .all(b.id, b.repository, b.id);
        for (const row of latest) {
          const job = read(String(row.id));
          if (!job) continue;
          const a = assessments.get(job.id)!;
          reviews.push({
            assessment: {
              ...a,
              questions: a.questions.map((q) => ({ ...q, requirement: 'Private' })),
              observations: [],
            },
            title: safe(job.title),
            state: job.state,
          });
        }
      }
      return response(200, { reviews: reviews.sort((a, b) => b.assessment.created - a.assessment.created) });
    }
    const route = /^\/qa\/api\/reviews\/([a-f0-9-]{36})(\/stop)?$/.exec(url.pathname);
    if (!route) return services.page?.(req, viewer) ?? response();
    const a = assessments.get(route[1]!);
    const job = read(route[1]!);
    if (!a || !job || !(await viewer.authorize(a.scope.binding, a.scope.repository, 'report'))) return response();
    if (route[2]) {
      if (
        req.method !== 'POST' ||
        req.headers.get('origin') !== origin ||
        !(await viewer.authorize(a.scope.binding, a.scope.repository, 'stop'))
      )
        return response(403);
      cancel(a.id, 'stopped');
      return response(200);
    }
    if (req.method !== 'GET') return response(405);
    const canRead = await viewer.authorize(a.scope.binding, a.scope.repository, 'source');
    const { title, state, maintenance, comment, check, proposal } = job;
    const history = assessments
      .history(a.scope.binding, a.scope.repository, a.scope.pr)
      .map(({ id, scope, created, conclusion }) => ({ id, head: scope.head, created, conclusion }));
    return response(200, {
      assessment: canRead
        ? a
        : {
            ...a,
            questions: a.questions.map((q) => ({ ...q, requirement: 'Private' })),
            observations: a.observations
              .filter((o) => o.method !== 'source')
              .map((o) => ({ ...o, comparison: undefined, evidence: 'private' })),
          },
      title: safe(title),
      canStop: jobs.has(a.id) && (await viewer.authorize(a.scope.binding, a.scope.repository, 'stop')),
      state,
      maintenance,
      comment,
      check,
      proposal,
      history,
      ci: canRead ? job.ci : [],
      observations: canRead ? job.observations : [],
      locations: canRead ? job.locations : {},
    });
  }
  await Promise.all([broker.recover(), cloud.recover()]);
  const resumable = db
    .prepare(
      "SELECT id FROM qa_reviews WHERE json_extract(data,'$.state') IN ('queued','investigating','publishing','unpublished')",
    )
    .all();
  for (const row of resumable) {
    const a = assessments.get(String(row.id));
    if (a && latest(a.scope)?.id === a.id) enqueue(read(a.id)!);
  }
  return {
    handle,
    async machine(req: Request) {
      const url = new URL(req.url);
      if (url.origin !== config.origin || req.method !== 'POST') return response();
      if (url.pathname.startsWith('/api/investigations/')) return broker.handle(req);
      if (url.pathname.startsWith('/api/attempts/') && services.forward) return services.forward(req);
      if (url.pathname === '/api/github/webhook') return receive(req).catch(() => response(503));
      return response();
    },
    disconnect(binding: string) {
      for (const [id, work] of jobs) if (work.job.binding.id === binding) cancel(id, 'superseded');
    },
    async close() {
      closing = true;
      await Promise.all(deliveries.values());
      for (const id of jobs.keys()) cancel(id, 'interrupted');
      await Promise.all([...jobs.values()].map((j) => j.done));
    },
    async idle() {
      await Promise.all([...jobs.values()].map((j) => j.done));
    },
  };
}
