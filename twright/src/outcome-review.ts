import { randomUUID } from 'node:crypto';
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { digest, driverSchema, readJson, redactor, relative } from './agent-plan.js';
import { FlowError, type Workspace } from './model.js';
import { assertionSchema, proofItem, validateOutcomes } from './outcomes.js';
import { ensureParent, suitePlan } from './suite-files.js';
import { loadWorkspace } from './workspace.js';

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const proofSchema = z.strictObject({
  checks: z.array(proofItem.extend({ assertion: assertionSchema })).min(1),
  verifierHash: hash.optional(),
});
export type CheckProof = z.infer<typeof proofSchema>;
const reviewSchema = z.strictObject({
  flow: z.string(),
  outcomes: z.array(z.string()).min(1),
  revision: z.string(),
  sourceHash: hash.optional(),
  source: z.string().optional(),
  proof: proofSchema.optional(),
});
type Review = z.infer<typeof reviewSchema>;

export function outcomeRevision(flow: string, outcomes: string[], sourceHash?: string, proof?: CheckProof) {
  return digest(JSON.stringify({ flow, outcomes, sourceHash, proof }));
}

export function reviewFile(ws: Workspace, flow: string, proposal = false) {
  const name = relative(path.resolve(ws.root, ws.config.flowsDir), path.resolve(ws.root, flow));
  return ws.projectDir + (proposal ? '/proposals/' : '/reviews/') + name.replace(/\.flow\.md$/, '.json');
}

function current(ws: Workspace, name: string) {
  const flow = relative(ws.root, name);
  const doc = ws.flows.find((d) => d.path === path.resolve(ws.root, flow));
  if (!doc) throw new FlowError('FLOW_NOT_FOUND', flow);
  const outcomes = doc.sections['expected outcome']!.map(({ text }) => text);
  return { flow, outcomes, doc };
}

function validateCoverage(proof: CheckProof, outcomes: string[], steps: number) {
  if (validateOutcomes(outcomes).some(Boolean))
    throw new FlowError(
      'INVALID_PLAN',
      'Use plain outcomes with a separate proof. Remove conflicting inline assertions.',
    );
  const seen = new Set<string>();
  const covered = new Set<number>();
  for (const check of proof.checks) {
    if (seen.has(check.id)) throw new FlowError('INVALID_PLAN', 'Duplicate check id: ' + check.id);
    seen.add(check.id);
    if (check.afterStep && check.afterStep > steps) throw new FlowError('INVALID_PLAN', 'Unknown step for ' + check.id);
    if (new Set(check.outcomes).size !== check.outcomes.length || check.outcomes.some((n) => n > outcomes.length))
      throw new FlowError('INVALID_PLAN', 'Unknown or repeated outcome for ' + check.id);
    for (const n of check.outcomes) covered.add(n);
    if ('check' in check.assertion && !proof.verifierHash)
      throw new FlowError('INVALID_PLAN', 'Pin the trusted verifierHash for ' + check.id);
  }
  if (covered.size !== outcomes.length)
    throw new FlowError('INVALID_PLAN', 'Map every expected outcome to an independent check.');
}

async function existing(ws: Workspace, flow: string, proposal = false): Promise<Review | undefined> {
  try {
    const file = await ensureParent(ws.root, reviewFile(ws, flow, proposal), false);
    if (!(await lstat(file)).isFile()) throw new FlowError('INVALID_PATH', 'Expected a regular review file.');
    const review = reviewSchema.parse(JSON.parse(await readFile(file, 'utf8')));
    const { sourceHash, source, proof } = review;
    if (
      review.flow !== flow ||
      review.revision !== outcomeRevision(flow, review.outcomes, sourceHash, proof) ||
      (proof
        ? source === undefined || digest(source) !== sourceHash
        : proposal || sourceHash !== undefined || source !== undefined)
    )
      throw new FlowError('INVALID_PLAN', 'The outcome review is invalid. Restore it from version control.');
    return review;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function reviewOutcomes(ws: Workspace, name: string) {
  const { flow, outcomes, doc } = current(ws, name);
  const assertions = validateOutcomes(outcomes);
  const previous = await existing(ws, flow);
  const proposal = await existing(ws, flow, true);
  const mapping = proposal ?? previous;
  const proof = mapping?.proof;
  const sourceHash = proof ? digest(doc.source) : undefined;
  const revision = outcomeRevision(flow, outcomes, sourceHash, proof);
  const staleProof = !!proof && revision !== mapping?.revision;
  if (proof && !staleProof) validateCoverage(proof, outcomes, doc.sections.steps!.length);
  let before = previous?.outcomes;
  // Older inline plans may predate review records.
  if (!previous) {
    for (const driver of driverSchema.options) {
      const file = suitePlan(ws, flow, driver);
      try {
        const plan = await readJson(ws.root, file);
        if (plan.flow !== flow || !Array.isArray(plan.items)) continue;
        if (plan.reviewRevision && !proposal)
          throw new FlowError('OUTCOME_REVIEW_REQUIRED', 'Restore the approved proof or propose new checks.');
        before = plan.items.filter((i: { kind: string }) => i.kind === 'check').map((i: { text: string }) => i.text);
        if (before && outcomeRevision(flow, before) !== revision) break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
  const changed =
    staleProof ||
    (previous ? previous.revision !== revision : !!proof || (!!before && outcomeRevision(flow, before) !== revision));
  const reason = staleProof
    ? 'Scenario changed. Propose checks for the current Markdown before approving.'
    : changed
      ? proof
        ? 'Review the proposed checks.'
        : 'Expected outcomes changed.'
      : !previous && !assertions.every(Boolean)
        ? 'These outcomes rely on driver assertions alone.'
        : undefined;
  return {
    flow,
    outcomes,
    revision,
    sourceHash,
    proof,
    source: proof ? doc.source : undefined,
    before,
    beforeSource: previous?.source,
    beforeProof: previous?.proof,
    changed,
    required: !!reason,
    reason,
    staleProof,
  };
}

export async function requireOutcomeReview(ws: Workspace, flow: string, generate = false) {
  const review = await reviewOutcomes(ws, flow);
  if (review.changed || (generate && review.required))
    throw new FlowError(
      'OUTCOME_REVIEW_REQUIRED',
      review.reason + ' Review the goals in Watch or use twright review ' + review.flow + ' before proceeding.',
    );
  return review;
}

async function store(ws: Workspace, review: Review, replace: boolean, proposal = false) {
  const { flow } = review;
  const source = JSON.stringify(review, null, 2) + '\n';
  if (redactor(ws)(source) !== source)
    throw new FlowError('INVALID_BINDING', 'Remove declared secret values from expected outcomes.');
  const file = await ensureParent(ws.root, reviewFile(ws, flow, proposal));
  if (!replace) {
    try {
      await writeFile(file, source, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== 'EEXIST' ||
        (await existing(ws, flow))?.revision !== review.revision
      )
        throw error;
    }
    return;
  }
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, source, { flag: 'wx', mode: 0o600 });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function proposeChecks(ws: Workspace, name: string, value: CheckProof) {
  const { flow, outcomes, doc } = current(ws, name);
  const proof = proofSchema.parse(value);
  validateCoverage(proof, outcomes, doc.sections.steps!.length);
  const source = doc.source;
  if (source !== (await readFile(doc.path, 'utf8')))
    throw new FlowError('STALE_PLAN', 'Markdown changed during proposal.');
  const sourceHash = digest(source);
  const revision = outcomeRevision(flow, outcomes, sourceHash, proof);
  await store(ws, { flow, outcomes, sourceHash, source, proof, revision }, true, true);
  return reviewOutcomes(ws, flow);
}

// An author can only pin the starting inline contract. Replacing it or
// accepting any separate proof requires an explicit reviewer operation.
export async function pinOutcomes(ws: Workspace, flow: string) {
  const { outcomes, revision, proof } = await requireOutcomeReview(ws, flow, true);
  if (!proof) await store(ws, { flow, outcomes, revision }, false);
}

export async function approveOutcomes(ws: Workspace, flow: string, revision: string) {
  const fresh = await loadWorkspace(ws.root);
  const review = await reviewOutcomes(fresh, flow);
  if (review.staleProof || review.revision !== revision)
    throw new FlowError('STALE_PLAN', 'Expected outcomes changed. Review them again.');
  const { outcomes, sourceHash, source, proof } = review;
  await store(fresh, { flow: review.flow, outcomes, sourceHash, source, proof, revision }, true);
  if (proof && (await existing(fresh, review.flow, true))?.revision === revision)
    await rm(await ensureParent(fresh.root, reviewFile(fresh, review.flow, true), false), { force: true });
}
