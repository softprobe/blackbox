import { access } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createPlan, diffPlan, driverSchema, readJson, redactor, reviewedSpec, validatePlan } from './agent-plan.js';
import { FlowError, type Workspace } from './model.js';
import { hostFlags, loadChecks } from './outcome-host.js';
import { proposeChecks } from './outcome-review.js';
import { driverContract, runSuite, suitePlan } from './suite.js';
import { ensureParent } from './suite-files.js';
import { loadWorkspace } from './workspace.js';

export const agentHelp = `twright agent <command>
  drivers
  spec <flow>
  propose <flow> --proof <proof.json>
  plan <flow> --driver playwright|e2e|maestro --module <file> [--injection <file.injection.ts>] --bindings <json> [--out <new.plan.json>]
  suite [case-or-folder] --driver playwright|e2e|maestro [--checks trusted.mjs] [--checks-hash sha256]
  validate <plan...>
  diff <plan> [previous-plan]
  run <trusted-plan...> [--video] [--checks trusted.mjs] [--checks-hash sha256]
  evidence <evidence.json>
Execution runs trusted native code with your account's permissions.
`;

async function drivers() {
  const paths = (process.env.PATH ?? '').split(path.delimiter);
  const installed = await Promise.any(paths.map((dir) => access(path.join(dir, 'maestro'), 1))).then(
    () => true,
    () => false,
  );
  return driverSchema.options.map((driver) => ({
    ...driverContract(driver),
    installed: driver !== 'maestro' || installed,
  }));
}

async function agentCommand(ws: Workspace, args: string[]) {
  const [command, ...rest] = args;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options:
      command === 'propose'
        ? { proof: { type: 'string' } }
        : command === 'plan'
          ? {
              driver: { type: 'string' },
              module: { type: 'string' },
              injection: { type: 'string' },
              bindings: { type: 'string' },
              out: { type: 'string' },
            }
          : command === 'suite'
            ? { driver: { type: 'string' }, ...hostFlags }
            : command === 'run'
              ? { ...hostFlags, video: { type: 'boolean' } }
              : {},
  });
  const [file, previous] = positionals;
  if (command === 'suite' && positionals.length <= 1) {
    return runSuite({
      ...(await loadChecks(ws.root, values)),
      root: ws.root,
      scope: file,
      driver: driverSchema.parse(values.driver),
    });
  }
  if (!file) throw new FlowError('CONFIG_ERROR', agentHelp);
  if (command === 'run' || command === 'validate') {
    const plans = await Promise.all(positionals.map((p) => validatePlan(ws, p)));
    if (command === 'validate')
      return { valid: true, plans: plans.map(({ flow, driver, items }) => ({ flow, driver, items: items.length })) };
    if (values.video && plans.some((p) => p.driver !== 'playwright'))
      throw new FlowError('CONFIG_ERROR', '--video requires Playwright plans.');
    const options = await loadChecks(ws.root, values);
    const { runPlan } = await import('./agent-run.js');
    const results = [];
    for (const [i, plan] of plans.entries())
      results.push(
        await runPlan(ws, plan, undefined, '', { ...options, video: values.video === true, planFile: positionals[i] }),
      );
    return { passed: results.every((r) => r.passed), results };
  }
  if (command === 'diff' && positionals.length <= 2) return diffPlan(ws, file, previous);
  if (positionals.length !== 1) throw new FlowError('CONFIG_ERROR', agentHelp);
  if (command === 'spec') return reviewedSpec(ws, file);
  if (command === 'propose' && typeof values.proof === 'string')
    return proposeChecks(ws, file, await readJson(ws.root, values.proof));
  if (command === 'evidence' && path.basename(file) === 'evidence.json') {
    const result = await readJson(ws.root, file);
    if (!Array.isArray(result?.items) || typeof result.passed !== 'boolean' || !result.planHash)
      throw new FlowError('INVALID_PATH', 'Expected an agent evidence file');
    return result;
  }
  if (command === 'plan') {
    const { driver, module, injection, bindings, out } = values;
    if (typeof module === 'string' && typeof bindings === 'string') {
      const selected = driverSchema.parse(driver);
      const destination = typeof out === 'string' ? out : suitePlan(ws, file, selected);
      if (out === undefined) await ensureParent(ws.root, destination);
      return createPlan(ws, {
        flow: file,
        driver: selected,
        module,
        injection: typeof injection === 'string' ? injection : undefined,
        bindings,
        out: destination,
      });
    }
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
    if ((args[0] === 'run' || args[0] === 'suite') && !data.passed) process.exitCode = 1;
  } catch (error) {
    const failure = error instanceof FlowError ? error : new FlowError('INVALID_PLAN', String(error));
    throw new FlowError(failure.code, redact(failure.message), failure.exitCode);
  }
}
