import { existsSync } from 'node:fs';
import path from 'node:path';
import type { MaestroOptions } from './agent-maestro.js';
import type { AgentWatchOptions } from './agent-watch.js';
import { type FlowStep, type StartFlow, withCleanup, withLifecycle } from './lifecycle.js';
import { FlowError, projectDirs } from './model.js';
import { requireOutcomeReview } from './outcome-review.js';
import { validateOutcomes } from './outcomes.js';
import { loadWorkspace, parseDocument, validateDocument } from './workspace.js';

export type { OutcomeChecks, OutcomeInput, OutcomeOptions, OutcomeResult } from './outcomes.js';
export { loadWorkspace };
export { reviewedSpec } from './agent-plan.js';
export type { WebHost } from './agent-run.js';
export { approveOutcomes, type CheckProof, proposeChecks, reviewOutcomes } from './outcome-review.js';
export { forkSession, type SessionForkOptions } from './session-fork.js';
export {
  createSuiteAuthor,
  createVerifiedSuiteAuthor,
  type DriverContract,
  driverContract,
  type RunSuiteOptions,
  runSuite,
  type SuiteAuthor,
  type SuiteDriver,
} from './suite.js';
export type { SuiteWatchOptions } from './suite-watch.js';
export async function watchSuite(options: import('./suite-watch.js').SuiteWatchOptions = {}) {
  const { watchSuite: start } = await import('./suite-watch.js');
  return start(options);
}

export { type AgentGenerator, createAgentPlanner, type Draft } from './agent-author.js';
export { createVerifiedPlanner, type VerifiedPlannerOptions } from './agent-verify.js';
export type { AgentWatchOptions } from './agent-watch.js';
export type { FlowContext, FlowLifecycle, FlowStep, StartFlow } from './lifecycle.js';
export { FlowError } from './model.js';

type FlowOptions = {
  root?: string;
  flow: string;
};

export type { MaestroOptions, MaestroSource } from './agent-maestro.js';
export async function runMaestroPlan(options: MaestroOptions & { root?: string; planFile: string }) {
  const runner = await import('./agent-run.js');
  return runner.runMaestroPlan(options);
}

export async function watchAgentPlan(options: AgentWatchOptions) {
  const watch = await import('./agent-watch.js');
  return watch.watchAgentPlan(options);
}

export async function runFlow(options: FlowOptions & { mode: 'heal' | 'strict'; start?: StartFlow }) {
  const root = path.resolve(options.root ?? '.');
  const ws = await loadWorkspace(root);
  const file = path.resolve(root, options.flow);
  const flow = ws.flows.find((doc) => doc.path === file);
  if (!flow) throw new FlowError('FLOW_NOT_FOUND', `Flow not found in workspace: ${options.flow}`);
  if (ws.config.execution.runtime !== 'e2e')
    throw new FlowError('UNSUPPORTED_RUNTIME', 'runFlow requires the e2e runtime');
  const { runE2E } = await import('./e2e-runner.js');
  return runE2E(ws, flow, options.mode, undefined, undefined, options.start);
}

// Infer the caller's Page and BrowserContext together. The test suite can use a
// different Playwright version from the managed web runtime.
export async function runPlaywrightFlow<P, C>(
  options: FlowOptions & {
    baseURL: string;
    page: P & { context(): C };
    start?: StartFlow<P, C>;
    steps: Record<string, (step: FlowStep<P>) => void | Promise<void>>;
  },
) {
  const { page, baseURL, steps, start } = options;
  const root = path.resolve(options.root ?? '.');
  const file = path.resolve(root, options.flow);
  const flow = path.relative(root, file).split(path.sep).join('/');
  if (!flow.endsWith('.flow.md')) throw new FlowError('FLOW_NOT_FOUND', 'Expected a .flow.md file');
  const doc = await parseDocument(file);
  validateDocument(doc);
  const tracked = projectDirs.some((dir) =>
    ['reviews', 'proposals'].some((folder) => existsSync(path.join(root, dir, folder))),
  );
  if (
    (tracked && (await requireOutcomeReview(await loadWorkspace(root), flow)).proof) ||
    validateOutcomes(doc.sections['expected outcome']!.map((item) => item.text)).some(Boolean)
  )
    throw new FlowError('UNSUPPORTED_RUNTIME', 'Use a reviewed Playwright plan for independent web outcome checks.');
  const bindings = new Map(Object.entries(steps));
  const plan = (['setup', 'steps', 'expected outcome', 'teardown'] as const).flatMap((section) =>
    (doc.sections[section] ?? []).map(({ line, text }, index) => {
      const id = `${flow}:${line}`;
      const run = bindings.get(text);
      if (typeof run !== 'function')
        throw new FlowError('INVALID_BINDING', `${id}: missing or repeated binding: ${text}`);
      bindings.delete(text);
      const step: FlowStep<P> = {
        page,
        flow,
        source: flow,
        section,
        index: index + 1,
        line,
        text,
        id,
        kind: section === 'expected outcome' ? 'check' : 'action',
      };
      return { step: Object.freeze(step), run };
    }),
  );
  if (bindings.size)
    throw new FlowError('INVALID_BINDING', `${flow}: unused bindings: ${[...bindings.keys()].join(', ')}`);
  await withLifecycle<P, C>(
    start,
    { root, flow, baseURL, context: page.context() },
    () => page,
    async (hooks) => {
      async function execute(teardown: boolean) {
        for (const { step, run } of plan) {
          if ((step.section === 'teardown') !== teardown) continue;
          await hooks?.beforeStep?.(step);
          await run(step);
        }
      }
      await withCleanup(
        () => execute(false),
        () => execute(true),
      );
    },
  );
}
