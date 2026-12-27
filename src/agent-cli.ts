import { access } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { agentSpec, createPlan, diffPlan, driverSchema, readJson, redactor, validatePlan } from './agent-plan.js';
import { FlowError, type Workspace } from './model.js';
import { loadWorkspace } from './workspace.js';

export const agentHelp = `uwright agent <command>
  drivers
  spec <flow>
  plan <flow> --driver playwright|e2e|maestro --module <file> [--injection <file.injection.ts>] --bindings <json> --out <new.plan.json>
  validate <plan...>
  diff <plan> [previous-plan]
  run <trusted-plan...>
  evidence <evidence.json>
Execution runs trusted native code with your account's permissions.
`;

async function drivers() {
  const paths = (process.env.PATH ?? '').split(path.delimiter);
  const installed = await Promise.any(paths.map((dir) => access(path.join(dir, 'maestro'), 1))).then(
    () => true,
    () => false,
  );
  const web = {
    installed: true,
    module: 'ES module',
    binding: { use: 'exportName', args: {} },
    lifecycle: ['start', 'beforeStep', 'verify', 'stop'],
    requires: 'Configured Playwright browser (downloaded on first use)',
    evidence: 'throw on failure and return a nonempty observed string',
  };
  const fixtures = ['page', 'state', 'baseURL', 'runDir'];
  return [
    { ...web, driver: 'playwright', fixtures },
    { ...web, driver: 'e2e', fixtures: [...fixtures, 'session.app', 'session.screen'] },
    {
      driver: 'maestro',
      installed,
      module: 'native YAML',
      injection: 'Optional .injection.ts file. Paired plans require a withMaestro host.',
      binding: { commands: 1 },
      requires: 'Maestro CLI with --test-output-dir and a device or web browser',
      evidence: 'commands.json',
    },
  ];
}

async function agentCommand(ws: Workspace, args: string[]) {
  const [command, ...rest] = args;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options:
      command === 'plan'
        ? {
            driver: { type: 'string' },
            module: { type: 'string' },
            injection: { type: 'string' },
            bindings: { type: 'string' },
            out: { type: 'string' },
          }
        : {},
  });
  const [file, previous] = positionals;
  if (!file) throw new FlowError('CONFIG_ERROR', agentHelp);
  if (command === 'run' || command === 'validate') {
    const plans = await Promise.all(positionals.map((p) => validatePlan(ws, p)));
    if (command === 'validate')
      return { valid: true, plans: plans.map(({ flow, driver, items }) => ({ flow, driver, items: items.length })) };
    const { runPlan } = await import('./agent-run.js');
    const results = [];
    for (const plan of plans) results.push(await runPlan(ws, plan));
    return { passed: results.every((r) => r.passed), results };
  }
  if (command === 'diff' && positionals.length <= 2) return diffPlan(ws, file, previous);
  if (positionals.length !== 1) throw new FlowError('CONFIG_ERROR', agentHelp);
  if (command === 'spec') return agentSpec(ws, file);
  if (command === 'evidence' && path.basename(file) === 'evidence.json') {
    const result = await readJson(ws.root, file);
    if (!Array.isArray(result?.items) || typeof result.passed !== 'boolean' || !result.planHash)
      throw new FlowError('INVALID_PATH', 'Expected an agent evidence file');
    return result;
  }
  if (command === 'plan') {
    const { driver, module, injection, bindings, out } = values;
    if (typeof module === 'string' && typeof bindings === 'string' && typeof out === 'string')
      return createPlan(ws, {
        flow: file,
        driver: driverSchema.parse(driver),
        module,
        injection: typeof injection === 'string' ? injection : undefined,
        bindings,
        out,
      });
  }
  throw new FlowError('CONFIG_ERROR', agentHelp);
}

export async function runAgentCli(args: string[]) {
  if (!args.length || args[0] === '--help') return process.stdout.write(agentHelp);
  if (args[0] === 'drivers' && args.length === 1)
    return process.stdout.write(JSON.stringify(await drivers(), null, 2) + '\n');
  const ws = await loadWorkspace();
  const redact = redactor(ws);
  try {
    const data = await agentCommand(ws, args);
    process.stdout.write(JSON.stringify(data, (_, v) => (typeof v === 'string' ? redact(v) : v), 2) + '\n');
    if (args[0] === 'run' && !data.passed) process.exitCode = 1;
  } catch (error) {
    const failure = error instanceof FlowError ? error : new FlowError('INVALID_PLAN', String(error));
    throw new FlowError(failure.code, redact(failure.message), failure.exitCode);
  }
}
