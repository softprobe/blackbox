import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  commandSchema,
  createPlan,
  digest,
  handlerSchema,
  redactor,
  reviewedSpec,
  validatePlan,
} from './agent-plan.js';
import type { AgentWatchOptions } from './agent-watch.js';
import { FlowError, type Workspace } from './model.js';
import { requireOutcomeReview } from './outcome-review.js';
import { loadWorkspace } from './workspace.js';

const draftSchema = z.discriminatedUnion('driver', [
  z.strictObject({
    driver: z.enum(['playwright', 'e2e']),
    injection: z.string().min(1).optional(),
    source: z.string().min(1),
    bindings: z.array(handlerSchema.extend({ id: z.string() })),
  }),
  z.strictObject({
    driver: z.literal('maestro'),
    injection: z.string().min(1).optional(),
    source: z.string().min(1),
    bindings: z.array(commandSchema.extend({ id: z.string() })),
  }),
]);
export type SaveInput = Parameters<NonNullable<AgentWatchOptions['onSave']>>[0];
export type Draft = z.infer<typeof draftSchema>;
export type AgentGenerator = (
  input: SaveInput & { spec: Awaited<ReturnType<typeof reviewedSpec>> },
) => Draft | Promise<Draft>;

export async function prepare({ root, flow, content }: SaveInput) {
  const ws = await loadWorkspace(root);
  const spec = await reviewedSpec(ws, flow);
  if (spec.source !== content) throw new FlowError('STALE_PLAN', 'Markdown changed before generation. Save again.');
  const redact = redactor(ws);
  if ([...spec.contexts, ...spec.skills].some(({ source }) => source !== redact(source)) || content !== redact(content))
    throw new FlowError('INVALID_BINDING', 'Remove declared secret values from the Markdown and project context.');

  await requireOutcomeReview(ws, flow, true);
  return { ws, spec, redact };
}

export async function saveDraft(ws: Workspace, spec: Awaited<ReturnType<typeof reviewedSpec>>, value: Draft) {
  const { root } = ws;
  const { flow } = spec;
  const redact = redactor(ws);
  const draft = draftSchema.safeParse(value);
  if (!draft.success)
    throw new FlowError(
      'INVALID_BINDING',
      'Return a web driver with named handlers or Maestro YAML with ordered command counts.',
    );
  const { driver, source, bindings } = draft.data;
  if (bindings.length !== spec.items.length)
    throw new FlowError('INVALID_BINDING', 'Expected one binding per Markdown item.');
  for (const [index, item] of spec.items.entries())
    if (bindings[index]?.id !== item.id)
      throw new FlowError('INVALID_BINDING', `Expected ${item.id} at binding ${index + 1}. Keep Markdown order.`);
  const policy = draft.data.injection;
  if (source !== redact(source) || (policy && policy !== redact(policy)))
    throw new FlowError('INVALID_BINDING', 'Remove declared secret values from the generated module.');

  const name = 'twright-' + randomUUID();
  const module = name + (driver === 'maestro' ? '.yaml' : '.mjs');
  const out = name + '.plan.json';
  let injection: string | undefined;
  await writeFile(path.join(root, module), source, { flag: 'wx', mode: 0o600 });
  let created = false;
  try {
    if (policy) {
      const file = name + '.injection.ts';
      await writeFile(path.join(root, file), policy, { flag: 'wx', mode: 0o600 });
      injection = file;
    }
    await createPlan(ws, {
      flow,
      driver,
      module,
      injection,
      out,
      bindings: bindings.map(({ id, ...binding }) => binding),
    });
    created = true;
    // The source or context may have changed while the agent was working.
    const plan = await validatePlan(await loadWorkspace(root), out);
    if (plan.reviewRevision !== spec.reviewRevision)
      throw new FlowError('STALE_PLAN', 'The approved checks changed during generation.');
    if (driver === 'maestro' || policy) {
      const hash = (file: string) => plan.dependencies.find(({ source }) => source === file)?.hash;
      if (
        plan.module !== module ||
        plan.injection !== injection ||
        hash(module) !== digest(source) ||
        (injection && policy && hash(injection) !== digest(policy))
      )
        throw new FlowError('STALE_PLAN', 'Source changed during generation.');
    }
    return { planFile: out, plan, draft: draft.data };
  } catch (error) {
    await rm(path.join(root, module), { force: true });
    if (injection) await rm(path.join(root, injection), { force: true });
    if (created) await rm(path.join(root, out), { force: true });
    throw error;
  }
}

export function createAgentPlanner(generate: AgentGenerator) {
  return async (input: SaveInput) => {
    const { ws, spec } = await prepare(input);
    const value = await generate({ ...input, spec: structuredClone(spec) });
    return (await saveDraft(ws, spec, value)).planFile;
  };
}
