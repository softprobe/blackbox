import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { type Draft, prepare, type SaveInput, saveDraft } from './agent-author.js';
import { type MaestroSource, validateMaestro } from './agent-maestro.js';
import { type AgentPlan, digest, implementationSnapshot, type reviewedSpec, validatePlan } from './agent-plan.js';
import { FlowError } from './model.js';
import { assertionSchema } from './outcomes.js';
import { loadWorkspace } from './workspace.js';

const request = z.strictObject({ kind: z.string().min(1), input: z.string() });
const queries = z.strictObject({ requests: z.array(request).min(1) });
const resultSchema = z.object({
  planHash: z.string(),
  passed: z.boolean(),
  error: z.string().optional(),
  diagnostics: z.string().optional(),
  repairable: z.boolean().optional(),
  inconclusive: z.boolean().optional(),
  items: z.array(
    z.object({
      id: z.string(),
      status: z.enum(['passed', 'failed', 'skipped']),
      evidence: z.string().optional(),
      outcome: z
        .object({
          status: z.enum(['passed', 'failed', 'unreviewed', 'inconclusive']),
          expected: assertionSchema.nullable(),
          observed: z.string().optional(),
          error: z.string().optional(),
        })
        .optional(),
      error: z.string().optional(),
    }),
  ),
});
type Result = z.infer<typeof resultSchema>;
type Request = z.infer<typeof request>;
type Turn = {
  spec: Awaited<ReturnType<typeof reviewedSpec>>;
  tools: Record<string, string>;
  observations: (Request & { result: z.infer<ReturnType<typeof z.json>> })[];
  attempt: number;
  remainingObservations: number;
  previous?: { draft: Draft; result: Result };
  /** @deprecated Rejected drafts require a manual review before regeneration. */
  validation?: { draft: Draft; error: string };
};
type Reply = Draft | { requests: Request[] };
export type VerifiedPlannerOptions = {
  tools: Turn['tools'];
  author(turn: Turn): Reply | Promise<Reply>;
  observe(request: Request): unknown;
  verify(input: { root: string; planFile: string; plan: AgentPlan; attempt: number }): Promise<Result>;
  validateDraft?(input: MaestroSource): void | Promise<void>;
  maxAttempts?: number;
  maxObservations?: number;
};

// Only the save that produced this exact verified plan can set the Watch badge.
export const verifiedPlans = new WeakMap<SaveInput, string>();

function consistentOutcome(item: Result['items'][number], planned: AgentPlan['items'][number]) {
  const { outcome } = item;
  const { assertion } = planned;
  if (!assertion) return !outcome || (outcome.status === 'unreviewed' && outcome.expected === null);
  if (item.status === 'skipped') return !outcome;
  if (item.status === 'failed') return true;
  if (
    outcome?.status !== 'passed' ||
    outcome.error ||
    !outcome.observed?.trim() ||
    !isDeepStrictEqual(outcome.expected, assertion)
  )
    return false;
  return !('visible' in assertion) || outcome.observed === assertion.visible.replace(/\s+/g, ' ').trim();
}

function checkResult(value: unknown, plan: AgentPlan, hash: string) {
  const parsed = resultSchema.safeParse(value);
  if (!parsed.success || parsed.data.planHash !== hash)
    throw new FlowError('INVALID_EVIDENCE', 'Missing evidence or wrong plan hash.');
  const result = parsed.data;
  if (
    result.items.length !== plan.items.length ||
    result.items.some(
      (item, i) =>
        item.id !== plan.items[i]?.id ||
        !consistentOutcome(item, plan.items[i]!) ||
        (item.status === 'passed' && (!item.evidence?.trim() || item.error)) ||
        (result.passed && item.status !== 'passed'),
    ) ||
    (result.passed && (result.error || result.inconclusive))
  )
    throw new FlowError('INVALID_EVIDENCE', 'Expected ordered evidence for every item in the current plan.');
  return result;
}

export function createVerifiedPlanner(options: VerifiedPlannerOptions) {
  const { author, observe, verify, tools, maxAttempts = 3, maxObservations = 6 } = options;
  if (![author, observe, verify].every((callback) => typeof callback === 'function'))
    throw new FlowError('CONFIG_ERROR', 'Provide an author, an observer and an isolated verification callback.');
  if (
    ![maxAttempts, maxObservations].every((n) => Number.isSafeInteger(n) && n > 0) ||
    !tools ||
    !Object.keys(tools).length
  )
    throw new FlowError('CONFIG_ERROR', 'Provide observation tools and positive integer budgets.');

  return async (input: SaveInput) => {
    verifiedPlans.delete(input);
    const { ws, spec, redact } = await prepare(input);
    // Eligibility belongs to the saved goals. A driver verdict cannot opt in.
    const independent = spec.items.every((item) => item.kind !== 'check' || item.assertion !== undefined);
    const observations: Turn['observations'] = [];
    let previous: Turn['previous'];
    const progress = (message: string, id?: string) => {
      input.log(message);
      input.action(message, id);
    };
    const clean = <T>(value: T): T =>
      JSON.parse(JSON.stringify(value, (_, v) => (typeof v === 'string' ? redact(v) : v)));
    for (let attempt = 1; ; ) {
      const remainingObservations = maxObservations - observations.length;
      progress(
        previous
          ? 'Repairing the driver from run evidence…'
          : observations.length
            ? 'Writing the driver from observations…'
            : 'Exploring the application…',
      );
      const reply = await author(
        structuredClone({ spec, tools, observations, previous, attempt, remainingObservations }),
      );
      const batch = queries.safeParse(reply);
      if (batch.success) {
        const { requests } = batch.data;
        if (requests.length > remainingObservations)
          throw new FlowError('OBSERVATION_LIMIT', 'Observation budget exhausted.');
        if (requests.some(({ kind }) => !Object.hasOwn(tools, kind)))
          throw new FlowError('INVALID_TOOL', 'The agent requested an unavailable observation tool.');
        for (const query of requests) {
          progress('Observing ' + query.kind + '…');
          const result = z.json().parse(await observe({ ...query }));
          observations.push(clean({ ...query, result }));
        }
        continue;
      }
      if (!observations.length)
        throw new FlowError('MISSING_OBSERVATION', 'Inspect the application before generating a plan.');
      if (reply && typeof reply === 'object' && 'requests' in reply)
        throw new FlowError('INVALID_TOOL', 'Expected a nonempty list of observation requests.');
      if (
        previous &&
        (reply.driver !== previous.draft.driver ||
          reply.injection !== previous.draft.injection ||
          spec.items.some(
            (item, i) => item.kind === 'check' && !isDeepStrictEqual(previous!.draft.bindings[i], reply.bindings[i]),
          ))
      )
        throw new FlowError(
          'CHECK_FAILED',
          'Repair cannot replace an expected outcome binding or injection policy. Request a new review.',
        );
      const candidate = await saveDraft(ws, spec, reply).catch((error) => {
        if (reply.driver !== 'maestro' || !(error instanceof FlowError) || error.code !== 'INVALID_BINDING')
          throw error;
        throw new FlowError('INVALID_BINDING', error.message + ' Review the Maestro draft before generating again.');
      });
      const pair = await implementationSnapshot(ws.root, candidate.plan, candidate.planFile);
      if (candidate.plan.driver === 'maestro' && options.validateDraft) {
        const { source, injection } = pair;
        const { header, commands } = validateMaestro(source, candidate.plan.items);
        try {
          await options.validateDraft({ source, injection, header, commands });
        } catch (error) {
          const reason = redact(error instanceof Error ? error.message : String(error))
            .replaceAll(ws.root, '<workspace>')
            .slice(0, 1000);
          throw new FlowError('INVALID_BINDING', reason + ' Review the Maestro draft before generating again.');
        }
      }
      const { planFile, plan, draft } = candidate;
      input.log(`Attempt ${attempt} plan: ${planFile}`);
      const hash = digest(JSON.stringify(plan));
      progress(`Verifying attempt ${attempt} of ${maxAttempts}…`);
      await pair.assertFresh();
      const raw = await verify({ root: ws.root, planFile, plan: structuredClone(plan), attempt });
      await pair.assertFresh();
      const result = checkResult(raw, plan, hash);
      const current = await validatePlan(await loadWorkspace(ws.root), planFile);
      if (digest(JSON.stringify(current)) !== hash)
        throw new FlowError('STALE_PLAN', 'The plan changed during verification.');
      if (result.passed && !independent) {
        progress(
          'Driver assertions passed without independent checks. Review the generated assertions before running.',
        );
        return planFile;
      }
      if (result.passed) {
        progress(`Verified ${plan.items.length} of ${plan.items.length} items on attempt ${attempt}.`);
        verifiedPlans.set(input, hash);
        return planFile;
      }

      const failed = result.items.find((item) => item.status === 'failed');
      const message = redact(failed?.error || result.error || 'The verification run failed.');
      if (result.items.some((item, i) => item.status === 'failed' && plan.items[i]?.kind === 'check'))
        throw new FlowError('CHECK_FAILED', 'Expected outcome failed. ' + message);
      if (!independent)
        throw new FlowError(
          'OUTCOME_REVIEW_REQUIRED',
          'Automatic repair requires independent outcome checks. Review the generated assertions and retry manually. ' +
            message,
        );
      if (result.repairable === false || !failed || attempt >= maxAttempts)
        throw new FlowError('VERIFICATION_FAILED', `Verification failed on attempt ${attempt}. ${message}`);
      progress(`Attempt ${attempt} failed. ${message}`, failed.id);
      previous = { draft, result: clean(result) };
      attempt++;
    }
  };
}
