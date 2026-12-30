#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { applyHeaded, parseCliArgs } from './cli-args.js';
import { diffLocks } from './diff.js';
import { recoverE2ELocks } from './e2e-lock.js';
import { e2eLockStatus } from './e2e-status.js';
import { assertFresh, getLock, migrateLegacyLocks, readLocks, recoverLocks } from './lock.js';
import { FlowError } from './model.js';
import { checkHost, hostFlags, loadChecks } from './outcome-host.js';
import type { Mode } from './runner.js';
import { loadWorkspace, workspaceConfig } from './workspace.js';

const execFileAsync = promisify(execFile);

async function openWatch(url: string) {
  const [command, ...args] =
    process.platform === 'darwin'
      ? ['open', url]
      : process.platform === 'win32'
        ? ['rundll32', 'url.dll,FileProtocolHandler', url]
        : ['xdg-open', url];
  try {
    await execFileAsync(command, args);
  } catch {
    process.stderr.write('Could not open the browser automatically. Open the Watch URL above.\n');
  }
}

const help = `Twright

Usage: twright <command>

  github --help         Plan and run a GitHub PR or manual check with Cursor
  agent --help          Author, validate and run driver-native plans
  init                  Create a starter workspace
  validate              Validate Markdown and configuration
  review <flow> [--approve revision]   Review or explicitly approve the exact expected outcomes
  watch [--checks trusted.mjs] [--checks-hash sha256] [--author cursor] [--author codex] [--author claude] [--driver native|playwright|e2e|maestro] [--mode strict|heal] [--headed]
  watch <flow> [--mode strict|heal] [--headed]
  watch <file.plan.json> [--headed]   Review and run a trusted web plan
  run [flow] [--mode strict|heal|record|off] [--headed]
  lock status           Show lock coverage and drift
  lock diff             Compare locks with Git HEAD
  lock recover          Complete an interrupted lock update
  lock migrate          Migrate legacy generation locks
  mcp [--checks trusted.mjs] [--checks-hash sha256]   Start the MCP stdio server

Traces are recorded by default and can contain secrets.
Use --headed to open a visible browser for the application under test.
`;

async function init() {
  const existingConfig = await workspaceConfig(process.cwd());
  if (existingConfig && existingConfig.file !== 'twright/config.yaml')
    throw new FlowError(
      'CONFIG_ERROR',
      `An existing ${existingConfig.file} workspace was found. Run twright validate to use it in place.`,
    );
  await mkdir('twright/flows', { recursive: true });
  const files: Record<string, string> = {
    'twright/config.yaml': `version: "2"\ntarget:\n  platform: web\n  baseUrl: https://demoair.softprobe.ai/\n  browser: chromium\n  headless: true\n`,
    'twright/flows/flight-search.flow.md': `---\nname: Search London to Paris flights\n---\n\n## Steps\n1. Open the flight search home page at \`/\`.\n2. Select \`London Heathrow (LHR)\` as the departure airport and \`Paris Charles de Gaulle (CDG)\` as the arrival airport. Keep the default departure date.\n3. Click the Search button.\n\n## Expected Outcome\n- The flight search results page shows at least one button named \`Select →\`.\n`,
  };
  const ignorePath = 'twright/.gitignore';
  const ignore = [
    '/local/',
    '/locks/**/.write-lock/',
    '/locks/**/.transaction/',
    '/locks/**/*.tmp-*',
    '/locks/generations/',
  ];
  let existing = '';
  try {
    existing = await readFile(ignorePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const lines = new Set(existing.split(/\r?\n/));
  const missing = ignore.filter((line) => !lines.has(line));
  if (missing.length) {
    await writeFile(
      ignorePath,
      existing + (existing && !existing.endsWith('\n') ? '\n' : '') + missing.join('\n') + '\n',
    );
    process.stdout.write(`Updated ${ignorePath}\n`);
  }
  for (const [file, content] of Object.entries(files)) {
    try {
      await writeFile(file, content, { flag: 'wx' });
      process.stdout.write(`Created ${file}\n`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      process.stdout.write(`Kept ${file}\n`);
    }
  }
  process.stdout.write(
    'Commit twright/ and review generated recordings for sensitive data. Local files are ignored.\n',
  );
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd || cmd === '--help' || cmd === '-h') {
    process.stdout.write(help);
    return;
  }
  if (cmd === 'runtime') {
    process.stdout.write(fileURLToPath(new URL('./index.js', import.meta.url)) + '\n');
    return;
  }
  if (cmd === 'github') {
    await (await import('./github.js')).runGithub(args);
    return;
  }
  if (cmd === 'agent') {
    const { runAgentCli } = await import('./agent-cli.js');
    await runAgentCli(args);
    return;
  }
  if (cmd === 'init') {
    await init();
    return;
  }
  if (cmd === 'mcp') {
    const { startMcp } = await import('./mcp.js');
    const { values } = parseArgs({ args, options: hostFlags });
    const host = await checkHost(process.cwd(), values);
    await startMcp(host ? ['--checks', host.path, '--checks-hash', host.hash] : []);
    return;
  }
  const ws = await loadWorkspace();
  if (cmd === 'review') {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { approve: { type: 'string' } },
    });
    const flow = positionals[0];
    if (!flow || positionals.length !== 1)
      throw new FlowError('CONFIG_ERROR', 'Use twright review <flow> [--approve revision].');
    const { reviewOutcomes, approveOutcomes } = await import('./outcome-review.js');
    const { redactor } = await import('./agent-plan.js');
    if (values.approve !== undefined) await approveOutcomes(ws, flow, values.approve);
    process.stdout.write(redactor(ws)(JSON.stringify(await reviewOutcomes(ws, flow), null, 2)) + '\n');
    return;
  }
  if (cmd === 'watch') {
    const parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        ...hostFlags,
        author: { type: 'string', multiple: true },
        driver: { type: 'string' },
        mode: { type: 'string' },
        headed: { type: 'boolean' },
      },
    });
    const [selected] = parsed.positionals;
    const { driver, author, mode: modeArg, headed = false } = parsed.values;
    const modeSpecified = modeArg !== undefined;
    if (parsed.positionals.length > 1 || (selected && (author || driver)))
      throw new FlowError('CONFIG_ERROR', 'Use coding agents and driver selection with suite Watch.');
    if (!selected) {
      const { watchSuite } = await import('./suite-watch.js');
      const { driverSchema } = await import('./agent-plan.js');
      if (modeSpecified && modeArg !== 'heal' && modeArg !== 'strict')
        throw new FlowError('CONFIG_ERROR', 'Watch mode must be heal or strict');
      const { url } = await watchSuite({
        ...(await loadChecks(ws.root, parsed.values)),
        driver: driver === undefined || driver === 'native' ? driver : driverSchema.parse(driver),
        mode: modeArg,
        authors: author ? await (await import('./suite-authors.js')).cliAuthors(author) : undefined,
        headed,
      });
      process.stdout.write(
        `Watch: ${url}\nReview the selected cases and code before starting. Press Ctrl-C to stop the watch server.\n`,
      );
      await openWatch(url);
      return;
    }
    if (selected.endsWith('.plan.json')) {
      if (modeSpecified) throw new FlowError('CONFIG_ERROR', 'The --mode option is only for Markdown Watch.');
      const { watchAgentPlan } = await import('./agent-watch.js');
      const { url } = await watchAgentPlan({ plan: selected, headed, ...(await loadChecks(ws.root, parsed.values)) });
      process.stdout.write(
        `Watch: ${url}\nReview the generated code before starting. Press Ctrl-C to stop the watch server.\n`,
      );
      await openWatch(url);
      return;
    }
    if (parsed.values.checks || parsed.values['checks-hash'])
      throw new FlowError('CONFIG_ERROR', 'Use registered checks with a suite or reviewed agent plan.');
    const { runE2E } = await import('./e2e-runner.js');
    const { Watch } = await import('./watch.js');
    const mode = modeSpecified ? modeArg : 'heal';
    if (mode !== 'heal' && mode !== 'strict') throw new FlowError('CONFIG_ERROR', 'Watch mode must be heal or strict');
    applyHeaded(ws.config, headed);
    const flow = ws.flows.find((f) => f.path === path.resolve(selected ?? '') || f.frontmatter.name === selected);
    if (!flow) throw new FlowError('FLOW_NOT_FOUND', 'Specify a flow to watch');
    if (ws.config.execution.runtime !== 'e2e')
      throw new FlowError('UNSUPPORTED_RUNTIME', 'Watch requires execution.runtime: e2e');
    const watch = new Watch(flow.path, flow.frontmatter.name ?? path.basename(flow.path), ws.config.ai, {
      root: ws.root,
      flow: path.relative(ws.root, flow.path).split(path.sep).join('/'),
    });
    watch.setRerun(async () => {
      const updated = await loadWorkspace();
      applyHeaded(updated.config, headed);
      const next = updated.flows.find((f) => f.path === flow.path);
      if (!next) throw new FlowError('FLOW_NOT_FOUND', 'Flow no longer exists');
      await runE2E(updated, next, mode, watch);
    });
    const url = await watch.start();
    process.stdout.write(
      `Watch: ${url}\nOpening your browser. Review the plan and select Start test. Press Ctrl-C to stop the watch server.\n`,
    );
    await openWatch(url);
    await runE2E(ws, flow, mode, watch).catch((error) => watch.fail(error));
    return;
  }
  if (cmd === 'validate') {
    process.stdout.write(
      `Validated ${ws.flows.length} flows and ${ws.skills.length} skills. Natural-language references are checked during compilation.\n`,
    );
    return;
  }
  if (cmd === 'run') {
    const { headed, modeSpecified, mode: modeArg, selected } = parseCliArgs(args);
    const candidate = modeSpecified ? modeArg : ws.config.execution.mode;
    if (!candidate || !['strict', 'heal', 'record', 'off'].includes(candidate))
      throw new FlowError('CONFIG_ERROR', 'Invalid execution mode');
    applyHeaded(ws.config, headed);
    const flows = selected
      ? ws.flows.filter((f) => f.path === path.resolve(selected) || f.frontmatter.name === selected)
      : ws.flows;
    if (!flows.length) throw new FlowError('FLOW_NOT_FOUND', 'No flows matched');
    process.stdout.write(`Running ${flows.length} flow${flows.length === 1 ? '' : 's'} · ${candidate} mode\n`);
    let passed = 0;
    let modelCalls = 0;
    let compilerCalls = 0;
    let navigationModelCalls = 0;
    let judgments = 0;
    for (const [index, flow] of flows.entries()) {
      const name = path.relative(ws.root, flow.path);
      process.stdout.write(`[${index + 1}/${flows.length}] ${name}\n`);
      try {
        if (ws.config.execution.runtime === 'e2e') {
          const { runE2E } = await import('./e2e-runner.js');
          const result = await runE2E(ws, flow, candidate, undefined, {
            step: (text, status) => {
              if (status === 'running') return;
              process.stdout.write(`  ${status === 'passed' ? '✓' : '✗'} ${text}\n`);
            },
          });
          compilerCalls += result.compilerCalls;
          navigationModelCalls += result.navigationModelCalls;
          judgments += result.judgments;
          process.stdout.write(
            `  PASS · ${result.compilerCalls} compiler · ${result.navigationModelCalls} navigation · ${result.judgments} checks\n`,
          );
          process.stdout.write(`  Report: ${result.viewer}\n  Log: ${result.logFile}\n  Trace: ${result.tracePath}\n`);
        } else {
          const { Runner } = await import('./runner.js');
          const result = await new Runner(ws, candidate as Mode).run(flow);
          modelCalls += result.modelCalls;
          process.stdout.write(`  PASS · ${result.modelCalls} model calls\n`);
          process.stdout.write(`  Log: ${result.logFile}\n  Trace: ${result.tracePath}\n`);
        }
        passed++;
      } catch (error) {
        const failure = error instanceof FlowError ? error : undefined;
        const outcome = failure?.artifacts?.outcome;
        process.stdout.write(
          `  ${outcome?.verdict === 'inconclusive' ? 'INCONCLUSIVE' : 'FAIL'} · ${passed} passed · ${flows.length - passed - 1} not run\n`,
        );
        if (outcome) process.stdout.write(`  ${outcome.summary} ${outcome.guidance}\n`);
        if (failure?.artifacts?.reportFile) process.stdout.write(`  Report: ${failure.artifacts.reportFile}\n`);
        if (failure?.artifacts?.logFile) process.stdout.write(`  Log: ${failure.artifacts.logFile}\n`);
        if (failure?.artifacts?.traceFile) process.stdout.write(`  Trace: ${failure.artifacts.traceFile}\n`);
        if (failure?.artifacts?.stats) {
          compilerCalls += failure.artifacts.stats.compilerCalls ?? 0;
          navigationModelCalls += failure.artifacts.stats.navigationModelCalls ?? 0;
          judgments += failure.artifacts.stats.judgments ?? 0;
          modelCalls += failure.artifacts.stats.modelCalls ?? 0;
        }
        process.stdout.write(
          `\nRESULTS · ${passed} passed · ${outcome?.verdict === 'inconclusive' ? '1 inconclusive' : '1 failed'} · ${flows.length - passed - 1} not run\n`,
        );
        process.stdout.write(
          ws.config.execution.runtime === 'e2e'
            ? `STATS · ${compilerCalls} compiler · ${navigationModelCalls} navigation · ${judgments} checks\n`
            : `STATS · ${modelCalls} model calls\n`,
        );
        throw error;
      }
    }
    process.stdout.write(
      `\nRESULTS · ${passed} passed · 0 failed · 0 not run\n` +
        (ws.config.execution.runtime === 'e2e'
          ? `STATS · ${compilerCalls} compiler · ${navigationModelCalls} navigation · ${judgments} checks\n`
          : `STATS · ${modelCalls} model calls\n`),
    );
    return;
  }
  if (cmd === 'lock') {
    if (args[0] === 'recover') {
      await recoverLocks(ws);
      await recoverE2ELocks(ws);
      process.stdout.write('Lock recovery complete.\n');
      return;
    }
    if (args[0] === 'migrate') {
      await migrateLegacyLocks(ws);
      process.stdout.write('Legacy locks migrated.\n');
      return;
    }
    if (args[0] === 'diff') {
      process.stdout.write(JSON.stringify(await diffLocks(ws), null, 2) + '\n');
      return;
    }
    if (ws.config.execution.runtime === 'e2e') {
      for (const doc of ws.flows) {
        const status = await e2eLockStatus(ws, doc);
        process.stdout.write(`${path.relative(ws.root, doc.path)} ${status}\n`);
      }
      return;
    }
    const locks = await readLocks(ws);
    for (const doc of ws.flows) {
      let status = 'fresh';
      try {
        assertFresh(ws, getLock(ws, locks, doc), doc);
      } catch (e) {
        status = e instanceof FlowError ? e.code : 'invalid';
      }
      process.stdout.write(`${path.relative(ws.root, doc.path)} ${status}\n`);
    }
    return;
  }
  throw new FlowError('UNKNOWN_COMMAND', `Unknown command ${cmd}`);
}
main().catch((e) => {
  const error = e instanceof FlowError ? e : new FlowError('ERROR', String(e), 1);
  process.stderr.write(`${error.code}: ${error.message}\n`);
  process.exitCode = error.exitCode;
});
