import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { agentSpec, createPlan, handlerSchema, redactor, validatePlan } from './agent-plan.js';
import type { AgentWatchOptions } from './agent-watch.js';
import { FlowError } from './model.js';
import { loadWorkspace } from './workspace.js';

const draftSchema = z.strictObject({
  driver: z.enum(['playwright', 'e2e']),
  source: z.string().min(1),
  bindings: z.array(handlerSchema.extend({ id: z.string() })),
});
type SaveInput = Parameters<NonNullable<AgentWatchOptions['onSave']>>[0];
type Draft = z.infer<typeof draftSchema>;
export type AgentGenerator = (input: SaveInput & { spec: ReturnType<typeof agentSpec> }) => Draft | Promise<Draft>;

export function createAgentPlanner(generate: AgentGenerator) {
  return async (input: SaveInput) => {
    const { root, flow, content } = input;
    const ws = await loadWorkspace(root);
    const spec = agentSpec(ws, flow);
    if (spec.source !== content) throw new FlowError('STALE_PLAN', 'Markdown changed before generation. Save again.');
    const redact = redactor(ws);
    if (
      [...spec.contexts, ...spec.skills].some(({ source }) => source !== redact(source)) ||
      content !== redact(content)
    )
      throw new FlowError('INVALID_BINDING', 'Remove declared secret values from the Markdown and project context.');

    const draft = draftSchema.safeParse(await generate({ ...input, spec: structuredClone(spec) }));
    if (!draft.success)
      throw new FlowError(
        'INVALID_BINDING',
        'Return a web driver, JavaScript source and ordered bindings with id and use.',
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
    const module = name + '.mjs';
    const out = name + '.plan.json';
    await writeFile(path.join(root, module), source, { flag: 'wx', mode: 0o600 });
    let created = false;
    try {
      await createPlan(ws, { flow, driver, module, out, bindings: bindings.map(({ id, ...binding }) => binding) });
      created = true;
      // The source or context may have changed while the agent was working.
      await validatePlan(await loadWorkspace(root), out);
      return out;
    } catch (error) {
      await rm(path.join(root, module), { force: true });
      if (created) await rm(path.join(root, out), { force: true });
      throw error;
    }
  };
}
