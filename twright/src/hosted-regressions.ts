import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { connect } from './github-app.js';
import type { InvestigationObservation } from './investigation.js';
import type { Assessment, ReviewEvidence, ReviewObservation, ReviewQuestion } from './qa-assessment.js';
import { type ActionsJob, matchCI } from './qa-ci.js';
import { attempts } from './qa-dispatch.js';
import { digest } from './qa-hosting.js';
import { type Invoke, observeArex, observeCheck } from './regression-execution.js';
import { observeFlow } from './regression-flow.js';
import { definition, type FrozenCase, inventory, proposed, type Query, selectCases } from './regression-manifest.js';
import { publishTests } from './regression-publication.js';
import { RegressionStore, type StoredCase, type SuiteResult } from './regression-store.js';
import { type Proposal, safe } from './review-evidence.js';

type Services = {
  store: { db: DatabaseSync };
  config: {
    credentials: string;
    origin: string;
    data: string;
    dispatchRepository: string;
    profile?: string;
    hosted: { blackboxOrigin: string };
  };
};
type Request = {
  assessment: Assessment;
  request: 'automatic' | 'propose' | 'full';
  automaticTests: boolean;
  signal: AbortSignal;
  authorize: () => Promise<void>;
  authorizeWrite?: () => Promise<void>;
  ci: ActionsJob[];
  observations: readonly InvestigationObservation[];
  proposals: readonly Proposal[];
  invoke: Invoke;
  maintenance: string;
  replayOf?: string;
  previousId?: string;
  refreshCI?: () => Promise<ActionsJob[]>;
  selectedCases?: string[];
  changedPaths: string[];
};
type Runtime = Exclude<ReviewObservation, { method: 'source' }>;
type Github = (repo: string, write: boolean) => Promise<{ query: Query }>;

function select(ctx: Request, existing: FrozenCase[], full: boolean) {
  const changes = new Map<string, FrozenCase>();
  const selected = new Set(ctx.selectedCases);
  for (const p of ctx.proposals) {
    if (!p.save) continue;
    const r = ctx.observations.find((o) => o.id === p.check.evidence);
    if (
      !r ||
      r.sha !== ctx.assessment.scope.head ||
      !ctx.assessment.observations.some((o) => o.evidence === r.id && o.revision === r.sha)
    )
      throw Error('Unverified proposal');
    const item = proposed(p, r);
    if (existing.some((c) => c.id === item.id && c.version === item.version)) {
      selected.add(item.id);
      continue;
    }
    const previous = changes.get(item.id);
    if (previous && previous.version !== item.version) throw Error('Duplicate proposal');
    changes.set(item.id, item);
  }
  return selectCases(existing, [...changes.values()], [...selected], full);
}

function record(evidence: ReviewEvidence, item: StoredCase, q: ReviewQuestion, result: Runtime) {
  const id = q.id + '-run';
  const step = item.steps?.findIndex((s) => s.status === 'failed') ?? -1;
  const run = { id, step: step < 0 ? undefined : step + 1, caseId: item.id, version: item.version };
  item.run = {
    id,
    step: run.step,
    expected: q.expected,
    actual: result.actual,
    actions: result.actions,
    evidence: result.evidence,
    url: result.method === 'ci' ? result.evidence : undefined,
  };
  item.status = result.verdict;
  evidence.observations.push({ ...result, id, question: q.id, run });
  if (item.status === 'failed')
    evidence.findings.push({
      id: q.id + '-finding',
      title: safe(item.title),
      impact: q.expected,
      severity: 'medium',
      next: 'Inspect the failed assertion and correct the observed behavior.',
      observations: [id],
    });
}

export function createRegressions(
  { store: db, config }: Services,
  github: Github = (repo, write) =>
    connect(config.credentials, repo, write ? { contents: 'write', pull_requests: 'write' } : { contents: 'read' }),
) {
  const store = new RegressionStore(db.db);
  const cloud = attempts(config.credentials, config.dispatchRepository, config.origin);
  const running = new Map<string, Promise<SuiteResult>>();
  async function read(repo: string, base: string) {
    const { query } = await github(repo, false);
    return inventory(query, base);
  }
  async function catalog(repo: string, base: string) {
    return (await read(repo, base)).map(({ id, title, framework, version }) => ({ id, title, framework, version }));
  }
  async function runSuite(ctx: Request): Promise<SuiteResult> {
    const {
      assessment: { id, scope },
      signal,
    } = ctx;
    const { head, repository, base } = scope;
    const authorize = async () => {
      signal.throwIfAborted();
      await ctx.authorize();
      signal.throwIfAborted();
    };
    await authorize();
    const previous = store.result(id);
    if (previous) return previous;
    const full = scope.selection === 'full' || ctx.request === 'full';
    const evidence: ReviewEvidence = { questions: [], observations: [], findings: [] };
    const key = 'suite-' + id + '-';
    function gap(label: string, reason: string) {
      evidence.questions.push({
        id: key + label,
        kind: 'runtime',
        expected: 'Verify selected regression tests.',
        requirement: 'Regression suite',
        required: true,
        gap: { reason, owner: 'Repository maintainer', action: 'Review the case list and resolve missing tests.' },
      });
    }
    let items: FrozenCase[] = [];
    let tested: ReturnType<RegressionStore['tested']> | undefined;
    try {
      if (ctx.replayOf) items = store.replay(ctx.replayOf, scope);
      else if (ctx.request === 'propose' && ctx.previousId) {
        tested = store.tested(ctx.previousId, scope);
        items = tested.cases;
        Object.assign(evidence, tested.evidence);
      } else {
        const existing = await read(repository, base);
        try {
          items = select(ctx, existing, full);
        } catch {
          gap('selection', 'A suggested test could not be matched to a verified observation or approved version.');
          items = selectCases(
            existing,
            [],
            (ctx.selectedCases ?? []).filter((id) => existing.some((c) => c.id === id)),
            full,
          );
        }
      }
    } catch {
      gap(
        'inventory',
        ctx.replayOf ? 'Original test files unavailable.' : 'The complete approved test inventory is unavailable.',
      );
    }
    await authorize();
    const snapshot = store.begin(ctx.assessment, items);
    if (tested) snapshot.cases = tested.cases;
    const claimed = new Set<string>();
    async function execute(item: StoredCase, q: ReviewQuestion): Promise<Runtime> {
      if (item.id.startsWith('flow:')) return observeFlow(item, q, head, ctx.invoke);
      const { plan, probe } = definition(item.id, item.files);
      if (plan) {
        q.expected = safe(plan.rule);
        if (
          plan.ci &&
          !ctx.replayOf &&
          item.change === 'existing' &&
          !ctx.changedPaths.some((p) => Object.hasOwn(item.files, p))
        ) {
          const jobs = ctx.refreshCI ? await ctx.refreshCI() : ctx.ci;
          const match = matchCI(jobs, { ...plan.ci, repository, head });
          if (match.decision !== 'investigate' && !claimed.has(match.key)) {
            claimed.add(match.key);
            if (match.decision === 'follow') {
              item.status = 'pending';
              item.logs = [match.url];
              throw Error('CI is still running.');
            }
            item.reason = 'Covered by the reviewed CI step.';
            item.logs = [match.url];
            return {
              id: q.id,
              question: q.id,
              revision: head,
              method: 'ci',
              evidence: match.url,
              actual: 'CI step ' + match.step.conclusion,
              verdict: match.step.conclusion === 'success' ? 'passed' : 'failed',
              actions: [safe(plan.ci.command)],
              assertion: item.version,
              environment: plan.ci.environment,
              inputs: plan.ci.inputs,
              executor: 'GitHub Actions',
            };
          }
        }
        return observeCheck(item, plan, head, q.id, ctx.invoke);
      }
      if (!probe || !config.profile) throw Error('No trusted profile');
      q.expected = safe(probe.visible);
      return observeArex(scope, join(config.data, 'investigations'), config.profile, item, probe, q.id, {
        signal,
        cloud: {
          ...cloud,
          dispatch: async () => {
            await authorize();
            return cloud.dispatch();
          },
        },
        update: (data) => store.preview(id, item.id, data),
      });
    }
    for (const item of snapshot.cases) {
      if (tested || !item.selected) continue;
      const q: ReviewQuestion = {
        id: key + digest(item.id),
        expected: safe(item.title),
        kind: 'runtime',
        required: true,
        requirement: 'Regression ' + safe(item.id) + ' · ' + item.version.slice(0, 12),
      };
      evidence.questions.push(q);
      try {
        await authorize();
        if (item.blocked) throw Error('Unsupported case');
        item.status = 'running';
        store.save(snapshot);
        const result = await execute(item, q);
        await authorize();
        record(evidence, item, q, result);
      } catch {
        const pending = item.status === 'pending' && !!item.logs && !signal.aborted;
        item.status = pending ? 'pending' : 'blocked';
        item.reason =
          item.blocked ?? (pending ? 'Waiting for the matching CI step.' : 'The selected test could not be verified.');
        q.gap = {
          reason: item.reason,
          owner: 'Repository maintainer',
          action: pending ? 'Wait for CI.' : 'Check the trusted runner and test files.',
        };
      } finally {
        store.preview(id, item.id);
        store.save(snapshot);
      }
    }
    const changes = snapshot.cases.filter((item) => item.change !== 'existing');
    const result: SuiteResult = { evidence, maintenance: safe(ctx.maintenance || 'No additional test was proposed.') };
    if (ctx.replayOf)
      result.maintenance = snapshot.cases.some((c) => c.run)
        ? 'Replayed the pinned test selection without generation.'
        : 'No pinned test could be replayed.';
    else if (changes.length) {
      if (changes.some((i) => !i.run))
        result.maintenance = 'The proposed tests need verified execution before publication.';
      else if (!ctx.automaticTests && ctx.request !== 'propose')
        result.maintenance = 'Test files verified. A maintainer can propose them in a separate PR.';
      else {
        const authorizeWrite = async () => {
          await authorize();
          if (!ctx.authorizeWrite) throw Error('Missing approval');
          await ctx.authorizeWrite();
        };
        try {
          await authorizeWrite();
          const { query } = await github(repository, true);
          const url = new URL('/qa/reviews/' + (tested ? ctx.previousId : id), config.hosted.blackboxOrigin).href;
          result.proposal = await publishTests(scope, changes, query, authorizeWrite, url);
          result.maintenance = 'Verified ' + changes.length + ' regression test changes in a separate PR.';
        } catch {
          result.maintenance = 'Test files retained. Publication was not authorized or could not be verified.';
        }
      }
    }
    snapshot.result = result;
    store.save(snapshot);
    return result;
  }
  function run(ctx: Request) {
    const id = ctx.assessment.id;
    const existing = running.get(id);
    if (existing) return existing;
    const promise = runSuite(ctx).finally(() => running.delete(id));
    running.set(id, promise);
    return promise;
  }
  return { run, catalog, store, forward: cloud.forward };
}
