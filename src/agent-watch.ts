import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import path from 'node:path';
import type { SaveInput } from './agent-author.js';
import type { MaestroOptions } from './agent-maestro.js';
import { type AgentPlan, agentSpec, digest, redactor, relative, type SourceFile, validatePlan } from './agent-plan.js';
import { runPlan } from './agent-run.js';
import { verifiedPlans } from './agent-verify.js';
import { FlowError, type Workspace } from './model.js';
import { Watch } from './watch.js';
import { loadWorkspace } from './workspace.js';

export type AgentWatchOptions = MaestroOptions & {
  root?: string;
  flow?: string;
  plan?: string;
  headed?: boolean;
  onSave?(input: {
    root: string;
    flow: string;
    content: string;
    items: ReturnType<typeof agentSpec>['items'];
    log(text: string): void;
    action(detail: string, id?: string): void;
  }): string | void | Promise<string | void>;
};

// Isolate the handler module graph on each run. Querying the entry alone
// would still leave stale transitive ESM imports in Node's module cache.
async function execute(ws: Workspace, plan: AgentPlan, watch: Watch, options: MaestroOptions & { planFile: string }) {
  const revision = '?uwright=' + randomUUID();
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      if (!context.parentURL?.endsWith(revision) || !specifier.startsWith('.')) return result;
      return { ...result, url: result.url + revision };
    },
  });
  try {
    const result = await runPlan(ws, plan, watch, revision, options);
    watch.evidence(result.evidenceFile);
    if (watch.signal.aborted) watch.done('stopped');
    else if (!result.passed) watch.fail(new Error(result.error));
    else watch.done('passed');
  } finally {
    hooks.deregister();
  }
}

async function load(ws: Workspace, file: string, flow?: string) {
  const files: SourceFile[] = [];
  const plan = await validatePlan(ws, file, files);
  if (flow && plan.flow !== flow) throw new FlowError('INVALID_PLAN', 'The plan belongs to a different flow.');
  return { plan, files, file };
}

export async function watchAgentPlan(options: AgentWatchOptions) {
  const root = path.resolve(options.root ?? '.');
  const workspace = await loadWorkspace(root);
  const selected = options.flow ? relative(root, options.flow) : undefined;
  let reviewed = options.plan ? await load(workspace, options.plan, selected) : undefined;
  const flow = reviewed?.plan.flow ?? selected;
  if (!flow) throw new FlowError('FLOW_NOT_FOUND', 'Supply a Markdown flow or a plan to watch.');
  const spec = agentSpec(workspace, flow);
  const watch = new Watch(path.join(root, flow), spec.frontmatter.name!, workspace.config.ai);
  watch.setRedactor(redactor(workspace));
  const waiting = 'Waiting for a validated plan for this Markdown.';
  watch.waiting('waiting', waiting, spec.items);
  if (reviewed) watch.review(reviewed.plan, reviewed.files);

  const refresh = async () => {
    const ws = await loadWorkspace(root);
    watch.setRedactor(redactor(ws));
    const { frontmatter, items } = agentSpec(ws, flow);
    watch.title = frontmatter.name!;
    return { ws, items };
  };

  async function validate(file: string, verifiedHash?: string) {
    const { ws } = await refresh();
    const next = await load(ws, file, flow);
    if (verifiedHash && digest(JSON.stringify(next.plan)) !== verifiedHash)
      throw new FlowError('STALE_PLAN', 'The plan changed after verification.');
    reviewed = next;
    watch.review(reviewed.plan, reviewed.files, !!verifiedHash);
  }

  async function loadPlan(file: string) {
    if (watch.active) throw new FlowError('RUN_ACTIVE', 'Wait for this run to finish before replacing its plan.');
    reviewed = undefined;
    watch.waiting('preparing', 'Validating the plan…');
    try {
      await validate(file);
    } catch (error) {
      watch.waiting('failed', error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  watch.setPlanSave(async (content) => {
    reviewed = undefined;
    const { items } = await refresh();
    if (!options.onSave) return watch.waiting('waiting', waiting, items);
    watch.waiting('preparing', 'Preparing your test plan…', items);
    const input: SaveInput = {
      root,
      flow,
      content,
      items,
      log: (text) => watch.log(text),
      action: (detail, id) => watch.action(detail, id),
    };
    const file = await options.onSave(input);
    if (file) await validate(file, verifiedPlans.get(input));
    else if (!reviewed) watch.waiting('waiting', waiting, items);
  });

  watch.setRerun(async () => {
    if (!reviewed) throw new FlowError('STALE_PLAN', waiting);
    let ws: Workspace;
    try {
      ({ ws } = await refresh());
      const current = await validatePlan(ws, reviewed.file);
      if (digest(JSON.stringify(current)) !== digest(JSON.stringify(reviewed.plan)))
        throw new FlowError('STALE_PLAN', 'The plan changed after review.');
    } catch (error) {
      reviewed = undefined;
      watch.waiting('failed', 'Plan out of date. Regenerate and review the plan before starting.');
      watch.log(error instanceof Error ? error.message : String(error));
      return;
    }
    if (options.headed) ws.config.target.headless = false;
    await execute(ws, reviewed.plan, watch, { ...options, planFile: reviewed.file });
  });
  return { url: await watch.start(), loadPlan, close: () => watch.close() };
}
