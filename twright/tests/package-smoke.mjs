import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('..', import.meta.url));
const root = await mkdtemp(path.join(tmpdir(), 'uwright-package-smoke-'));
function run(command, args, cwd, expected = 0) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', env: { ...process.env, CI: 'true' } });
  if (result.error || result.status !== expected) throw new Error(`${command} failed: ${result.error ?? result.stderr}`);
  return result.stdout + result.stderr;
}
try {
  run('npm', ['pack', '--pack-destination', root], project);
  const version = JSON.parse(await readFile(path.join(project, 'package.json'), 'utf8')).version;
  await writeFile(path.join(root, 'package.json'), '{"private":true}');
  run('npm', ['install', '--ignore-scripts', path.join(root, `uwright-${version}.tgz`)], root);
  const cli = path.join(root, 'node_modules', 'uwright', 'dist', 'cli.js');
  run(process.execPath, [cli, 'init'], root);
  run(process.execPath, [cli, 'validate'], root);
  run(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { createAgentPlanner, createVerifiedPlanner, runFlow, runPlaywrightFlow, watchAgentPlan } from 'uwright';
    import { author, generate } from 'uwright/examples/codex-author.mjs';
    const onSave = createAgentPlanner(generate);
    const flow = 'uwright/flows/flight-search.flow.md';
    const viewer = await watchAgentPlan({ flow, onSave });
    await viewer.close();
    const unexpected = () => assert.fail('Opening Watch must not trigger observations or verification');
    const verifyOnSave = createVerifiedPlanner({ author, tools: { page: 'Read a page' }, observe: unexpected, verify: unexpected });
    const verified = await watchAgentPlan({ flow, onSave: verifyOnSave });
    await verified.close();
    const start = () => assert.fail('Invalid modes and bindings must fail before startup');
    await assert.rejects(runFlow({ flow, start, mode: 'typo' }), { code: 'UNSUPPORTED_MODE' });
    await assert.rejects(runPlaywrightFlow({ flow, start, steps: {} }), { code: 'INVALID_BINDING' });
  `], root);
  await readFile(path.join(root, 'node_modules', 'uwright', 'dist', 'index.d.ts'));
  console.log('Installed Node runners reject an invalid mode and stale Markdown bindings before startup.');
  const result = run('npx', ['--no-install', 'uwright', 'run', '--mode', 'strict'], root, 3);
  if (!result.includes('LOCK_MISSING_IN_STRICT_MODE')) throw new Error(`Expected a missing lock after starting the engine: ${result}`);
  for (const message of [
    'Running 1 flow',
    '[1/1] uwright/flows/flight-search.flow.md',
    '  INCONCLUSIVE · 0 passed · 0 not run',
    'app result is unknown',
    'Report:',
    'Log:',
    'LOCK_MISSING_IN_STRICT_MODE',
  ]) {
    if (!result.includes(message)) throw new Error(`Expected ${message} in run output: ${result}`);
  }
  console.log('Installed package starts its browser engine and validates the starter workspace.');
} finally {
  await rm(root, { recursive: true, force: true });
}
