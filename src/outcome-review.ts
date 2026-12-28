import { randomUUID } from 'node:crypto';
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { digest, driverSchema, readJson, redactor, relative } from './agent-plan.js';
import { FlowError, type Workspace } from './model.js';
import { validateOutcomes } from './outcomes.js';
import { ensureParent, suitePlan } from './suite-files.js';
import { loadWorkspace } from './workspace.js';

const reviewSchema = z.strictObject({ flow: z.string(), outcomes: z.array(z.string()).min(1), revision: z.string() });
type Review = z.infer<typeof reviewSchema>;

export function outcomeRevision(flow: string, outcomes: string[]) {
  return digest(JSON.stringify({ flow, outcomes }));
}

function reviewFile(ws: Workspace, flow: string) {
  const name = relative(path.resolve(ws.root, ws.config.flowsDir), path.resolve(ws.root, flow));
  return 'uwright/reviews/' + name.replace(/\.flow\.md$/, '.json');
}

function current(ws: Workspace, name: string) {
  const flow = relative(ws.root, name);
  const doc = ws.flows.find((d) => d.path === path.resolve(ws.root, flow));
  if (!doc) throw new FlowError('FLOW_NOT_FOUND', flow);
  const outcomes = doc.sections['expected outcome']!.map(({ text }) => text);
  return { flow, outcomes, revision: outcomeRevision(flow, outcomes) };
}

async function existing(ws: Workspace, flow: string): Promise<Review | undefined> {
  try {
    const file = await ensureParent(ws.root, reviewFile(ws, flow), false);
    if (!(await lstat(file)).isFile()) throw new FlowError('INVALID_PATH', 'Expected a regular review file.');
    const review = reviewSchema.parse(JSON.parse(await readFile(file, 'utf8')));
    if (review.flow !== flow || review.revision !== outcomeRevision(flow, review.outcomes))
      throw new FlowError('INVALID_PLAN', 'The outcome review is invalid. Restore it from version control.');
    return review;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function reviewOutcomes(ws: Workspace, name: string) {
  const proposal = current(ws, name);
  const { flow, outcomes, revision } = proposal;
  const assertions = validateOutcomes(outcomes);
  const previous = await existing(ws, flow);
  let before = previous?.outcomes;
  // Upgrades may have a reviewed plan but no review record yet.
  if (!previous) {
    for (const driver of driverSchema.options) {
      const file = suitePlan(ws, flow, driver);
      try {
        const plan = await readJson(ws.root, file);
        if (plan.flow !== flow || !Array.isArray(plan.items)) continue;
        before = plan.items.filter((i: { kind: string }) => i.kind === 'check').map((i: { text: string }) => i.text);
        if (before && outcomeRevision(flow, before) !== revision) break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
  const changed = !!before && outcomeRevision(flow, before) !== revision;
  const reason = changed
    ? 'Expected outcomes changed.'
    : !previous && !assertions.every(Boolean)
      ? 'These outcomes rely on driver assertions alone.'
      : undefined;
  return { ...proposal, before, changed, required: !!reason, reason };
}

export async function requireOutcomeReview(ws: Workspace, flow: string, generate = false) {
  const review = await reviewOutcomes(ws, flow);
  if (review.changed || (generate && review.required))
    throw new FlowError(
      'OUTCOME_REVIEW_REQUIRED',
      review.reason + ' Review the goals in Watch or use uwright review ' + review.flow + ' before proceeding.',
    );
  return review;
}

async function store(ws: Workspace, review: Review, replace: boolean) {
  const { flow } = review;
  const source = JSON.stringify(review, null, 2) + '\n';
  if (redactor(ws)(source) !== source)
    throw new FlowError('INVALID_BINDING', 'Remove declared secret values from expected outcomes.');
  const file = await ensureParent(ws.root, reviewFile(ws, flow));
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

// An author can only pin the starting contract. Replacing it is a separate
// reviewer operation bound to the exact flow and ordered outcomes.
export async function pinOutcomes(ws: Workspace, flow: string) {
  const review = current(ws, flow);
  await requireOutcomeReview(ws, flow, true);
  await store(ws, review, false);
}

export async function approveOutcomes(ws: Workspace, flow: string, revision: string) {
  const fresh = await loadWorkspace(ws.root);
  const review = current(fresh, flow);
  if (review.revision !== revision) throw new FlowError('STALE_PLAN', 'Expected outcomes changed. Review them again.');
  validateOutcomes(review.outcomes);
  await store(fresh, review, true);
}
