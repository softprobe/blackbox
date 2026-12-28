import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { type Draft, prepare, type SaveInput, saveDraft } from './agent-author.js';
import { type MaestroSource, validateMaestro } from './agent-maestro.js';
import { type AgentPlan, type agentSpec, digest, implementationSnapshot, validatePlan } from './agent-plan.js';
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
  items: z.array(
    z.object({
      id: z.string(),
      status: z.enum(['passed', 'failed', 'skipped']),
      evidence: z.string().optional(),
      outcome: z
        .object({
          status: z.enum(['passed', 'failed', 'unreviewed']),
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
  spec: ReturnType<typeof agentSpec>;
  tools: Record<string, string>;
  observations: (Request & { result: z.infer<ReturnType<typeof z.json>> })[];
  attempt: number;
  remainingObservations: number;
  previous?: { draft: Draft; result: Result };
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
        (item.status === 'passed' &&
          !!plan.items[i]?.assertion &&
          (item.outcome?.status !== 'passed' ||
            item.outcome.error ||
            !item.outcome.observed?.trim() ||
            !isDeepStrictEqual(item.outcome.expected, plan.items[i]?.assertion))) ||
        (item.status === 'passed' && (!item.evidence?.trim() || item.error)) ||
        (result.passed && item.status !== 'passed'),
    ) ||
    (result.passed && result.error)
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
    const { ws, spec, redact } = await prepare(input);
    const observations: Turn['observations'] = [];
    let previous: Turn['previous'];
    let validation: Turn['validation'];
    const progress = (message: string, id?: string) => {
      input.log(message);
      input.action(message, id);
    };
    const clean = <T>(value: T): T =>
      JSON.parse(JSON.stringify(value, (_, v) => (typeof v === 'string' ? redact(v) : v)));
    for (let attempt = 1; ; ) {
      const remainingObservations = maxObservations - observations.length;
      progress(
        validation
          ? 'Correcting the Maestro draft…'
          : previous
            ? 'Repairing the driver from run evidence…'
            : observations.length
              ? 'Writing the driver from observations…'
              : 'Exploring the application…',
      );
      const reply = await author(
        structuredClone({ spec, tools, observations, previous, validation, attempt, remainingObservations }),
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
      let candidate: Awaited<ReturnType<typeof saveDraft>>;
      let pair: Awaited<ReturnType<typeof implementationSnapshot>>;
      try {
        if (
          previous &&
          (reply.driver !== previous.draft.driver ||
            spec.items.some(
              (item, i) => item.kind === 'check' && !isDeepStrictEqual(previous!.draft.bindings[i], reply.bindings[i]),
            ))
        )
          throw new FlowError(
            'CHECK_FAILED',
            'Repair cannot replace an expected outcome binding. Request a new review.',
          );
        candidate = await saveDraft(ws, spec, reply);
        pair = await implementationSnapshot(ws.root, candidate.plan, candidate.planFile);
        if (candidate.plan.driver === 'maestro' && options.validateDraft) {
          const { source, injection } = pair;
          const { header, commands } = validateMaestro(source, candidate.plan.items);
          try {
            await options.validateDraft({ source, injection, header, commands });
          } catch (error) {
            throw new FlowError('INVALID_BINDING', error instanceof Error ? error.message : String(error));
          }
        }
      } catch (error) {
        if (
          reply?.driver !== 'maestro' ||
          !(error instanceof FlowError) ||
          error.code !== 'INVALID_BINDING' ||
          attempt >= maxAttempts
        )
          throw error;
        validation = {
          draft: clean(reply),
          error: redact(error.message).replaceAll(ws.root, '<workspace>').slice(0, 1000),
        };
        progress(`Attempt ${attempt} rejected before execution. ${validation.error}`);
        attempt++;
        continue;
      }
      validation = undefined;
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
      if (result.passed) {
        progress(`Verified ${plan.items.length} of ${plan.items.length} items on attempt ${attempt}.`);
        verifiedPlans.set(input, hash);
        return planFile;
      }

      const failed = result.items.find((item) => item.status === 'failed');
      const message = redact(failed?.error || result.error || 'The verification run failed.');
      if (result.items.some((item, i) => item.status === 'failed' && plan.items[i]?.kind === 'check'))
        throw new FlowError('CHECK_FAILED', 'Expected outcome failed. ' + message);
      if (result.repairable === false || !failed || attempt >= maxAttempts)
        throw new FlowError('VERIFICATION_FAILED', `Verification failed on attempt ${attempt}. ${message}`);
      progress(`Attempt ${attempt} failed. ${message}`, failed.id);
      previous = { draft, result: clean(result) };
      attempt++;
    }
  };
}
