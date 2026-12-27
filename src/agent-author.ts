import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { agentSpec, commandSchema, createPlan, handlerSchema, redactor, validatePlan } from './agent-plan.js';
import type { AgentWatchOptions } from './agent-watch.js';
import { FlowError, type Workspace } from './model.js';
import { loadWorkspace } from './workspace.js';

const draftSchema = z.discriminatedUnion('driver', [
  z.strictObject({
    driver: z.enum(['playwright', 'e2e']),
    source: z.string().min(1),
    bindings: z.array(handlerSchema.extend({ id: z.string() })),
  }),
  z.strictObject({
    driver: z.literal('maestro'),
    source: z.string().min(1),
    bindings: z.array(commandSchema.extend({ id: z.string() })),
  }),
]);
export type SaveInput = Parameters<NonNullable<AgentWatchOptions['onSave']>>[0];
export type Draft = z.infer<typeof draftSchema>;
export type AgentGenerator = (input: SaveInput & { spec: ReturnType<typeof agentSpec> }) => Draft | Promise<Draft>;

export async function prepare({ root, flow, content }: SaveInput) {
  const ws = await loadWorkspace(root);
  const spec = agentSpec(ws, flow);
  if (spec.source !== content) throw new FlowError('STALE_PLAN', 'Markdown changed before generation. Save again.');
  const redact = redactor(ws);
  if ([...spec.contexts, ...spec.skills].some(({ source }) => source !== redact(source)) || content !== redact(content))
    throw new FlowError('INVALID_BINDING', 'Remove declared secret values from the Markdown and project context.');

  return { ws, spec, redact };
}

export async function saveDraft(ws: Workspace, spec: ReturnType<typeof agentSpec>, value: Draft) {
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
  if (source !== redact(source))
    throw new FlowError('INVALID_BINDING', 'Remove declared secret values from the generated module.');

  const name = 'uwright-' + randomUUID();
  const module = name + (driver === 'maestro' ? '.yaml' : '.mjs');
  const out = name + '.plan.json';
  await writeFile(path.join(root, module), source, { flag: 'wx', mode: 0o600 });
  let created = false;
  try {
    await createPlan(ws, { flow, driver, module, out, bindings: bindings.map(({ id, ...binding }) => binding) });
    created = true;
    // The source or context may have changed while the agent was working.
    const plan = await validatePlan(await loadWorkspace(root), out);
    return { planFile: out, plan, draft: draft.data };
  } catch (error) {
    await rm(path.join(root, module), { force: true });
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
