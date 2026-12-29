import path from 'node:path';
import { createAgentPlanner, type Draft, type SaveInput } from './agent-author.js';
import type { MaestroOptions } from './agent-maestro.js';
import { type AgentPlan, digest, driverSchema, redactor, type reviewedSpec, validatePlan } from './agent-plan.js';
import type { WebHost } from './agent-run.js';
import { createVerifiedPlanner, type VerifiedPlannerOptions } from './agent-verify.js';
import { FlowError } from './model.js';
import type { OutcomeOptions } from './outcomes.js';
import { selectCases, suitePlan } from './suite-files.js';
import { loadWorkspace } from './workspace.js';

export { createCase, forkCase, listCases, publishPlan, saveCase, selectCases, suitePlan } from './suite-files.js';

type Driver = AgentPlan['driver'];
export type SuiteDriver = 'native' | Driver;
export type DriverContract = {
  driver: Driver;
  label: string;
  module: string;
  binding: object;
  fixtures: string[];
  evidence: string;
  requires: string;
  injection: string;
  lifecycle?: string[];
};

const web = {
  module: 'ES module',
  binding: { use: 'exportName', args: {} },
  lifecycle: ['start', 'beforeStep', 'verify', 'stop'],
  requires: 'Configured Playwright browser (downloaded on first use)',
  evidence: 'throw on failure and return a nonempty observed string',
  fixtures: ['page', 'state', 'baseURL', 'runDir'],
  injection: 'Optional .injection.ts file. Paired plans require a withWeb host instead of an exported start function.',
};

const contracts: Record<Driver, DriverContract> = {
  playwright: { ...web, driver: 'playwright', label: 'Playwright' },
  e2e: { ...web, driver: 'e2e', label: 'e2e-inc/e2e', fixtures: [...web.fixtures, 'session.app', 'session.screen'] },
  maestro: {
    driver: 'maestro',
    label: 'Maestro',
    module: 'native YAML',
    injection: 'Optional .injection.ts file. Paired plans require a withMaestro host.',
    binding: { commands: 1 },
    fixtures: [],
    requires: 'Maestro CLI with --test-output-dir and a device or web browser',
    evidence: 'commands.json',
  },
};

export const suiteDrivers: { id: SuiteDriver; label: string }[] = [
  { id: 'native', label: 'Built-in compiler' },
  ...driverSchema.options.map((id) => ({ id, label: contracts[id].label })),
];

export function driverContract(driver: Driver): DriverContract {
  return structuredClone(contracts[driverSchema.parse(driver)]);
}

type Target = { driver: Driver; contract: DriverContract };
export type SuiteAuthor = (input: SaveInput & Target) => string | Promise<string>;

function requireDriver(driver: Driver, draft: Draft) {
  if (draft?.driver !== driver)
    throw new FlowError('INVALID_BINDING', 'Expected an implementation for ' + driver + '.');
  return draft;
}

export function createSuiteAuthor(
  generate: (input: Target & { spec: Awaited<ReturnType<typeof reviewedSpec>> }) => Draft | Promise<Draft>,
): SuiteAuthor {
  return (input) =>
    createAgentPlanner(async ({ spec }) =>
      requireDriver(input.driver, await generate({ spec, driver: input.driver, contract: input.contract })),
    )(input);
}

type Author = VerifiedPlannerOptions['author'];
export function createVerifiedSuiteAuthor(
  options: Omit<VerifiedPlannerOptions, 'author'> & {
    author(turn: Parameters<Author>[0] & Target): ReturnType<Author>;
  },
): SuiteAuthor {
  return (input) =>
    createVerifiedPlanner({
      ...options,
      async author(turn) {
        const reply = await options.author({
          ...turn,
          driver: input.driver,
          contract: structuredClone(input.contract),
        });
        return 'requests' in reply ? reply : requireDriver(input.driver, reply);
      },
    })(input);
}

export type RunSuiteOptions = MaestroOptions &
  OutcomeOptions & {
    root?: string;
    scope?: string;
    driver: Driver;
    headed?: boolean;
    withWeb?: WebHost;
    onResult?: (flow: string, passed: boolean, inconclusive?: boolean) => void;
  };

export async function runSuite(options: RunSuiteOptions) {
  const root = path.resolve(options.root ?? '.');
  const ws = await loadWorkspace(root);
  const { driver, signal } = options;
  driverSchema.parse(driver);
  const cases = selectCases(ws, options.scope);
  const { runFresh } = await import('./agent-run.js');
  const results: {
    flow: string;
    passed: boolean;
    error?: string;
    evidenceFile?: string;
    planHash?: string;
    inconclusive?: boolean;
    findings?: string[];
  }[] = [];
  const redact = redactor(ws);
  // Pin the selection before the first handler runs. Recheck each case just
  // before launch, including files which a previous case could have changed.
  const queue = await Promise.all(
    cases.map(async ({ flow }) => {
      const planFile = suitePlan(ws, flow, driver);
      try {
        const plan = await validatePlan(ws, planFile);
        if (plan.flow !== flow || plan.driver !== driver)
          throw new FlowError('INVALID_PLAN', 'Expected ' + driver + ' for ' + flow);
        return { flow, planFile, hash: digest(JSON.stringify(plan)) };
      } catch (error) {
        return { flow, planFile, error };
      }
    }),
  );
  for (const entry of queue) {
    const { flow, planFile } = entry;
    try {
      signal?.throwIfAborted();
      if ('error' in entry) throw entry.error;
      const current = await loadWorkspace(root);
      if (JSON.stringify(current.config) !== JSON.stringify(ws.config))
        throw new FlowError('STALE_PLAN', 'Runtime configuration changed during the suite.');
      const plan = await validatePlan(current, planFile);
      if (entry.hash !== digest(JSON.stringify(plan)))
        throw new FlowError('STALE_PLAN', planFile + ' changed during the suite.');
      if (options.headed) current.config.target.headless = false;
      const run = await runFresh(current, plan, undefined, { ...options, planFile });
      const findings = run.items.flatMap((item) => item.outcome?.findings ?? []);
      results.push({
        flow,
        inconclusive: run.inconclusive,
        ...(findings.length ? { findings } : {}),
        passed: run.passed,
        error: run.error,
        evidenceFile: run.evidenceFile,
        planHash: run.planHash,
      });
    } catch (error) {
      results.push({
        flow,
        passed: false,
        inconclusive: true,
        error: redact(error instanceof Error ? error.message : String(error)),
      });
    }
    const last = results.at(-1)!;
    options.onResult?.(flow, last.passed, last.inconclusive);
  }
  return { passed: results.every((result) => result.passed), results };
}
