import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createAgentPlanner, createVerifiedPlanner, runFlow, runPlaywrightFlow, watchAgentPlan } from '../dist/index.js';
import { command, prefix } from './cli-command.mjs';

const root = await mkdtemp(path.join(tmpdir(), 'twright-cli-smoke-'));
function run(args, expected = 0) {
  const result = spawnSync(command, [...prefix, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, CI: 'true' } });
  if (result.error || result.status !== expected) throw new Error(`${command} failed: ${result.error ?? result.stderr}`);
  return result.stdout + result.stderr;
}
try {
  assert.match(run(['--help']), /Usage: twright <command>/);
  run(['init']);
  run(['validate']);
  const unexpected = () => assert.fail('Opening Watch must not invoke an author, observer or verifier');
  const onSave = createAgentPlanner(unexpected);
  const flow = 'twright/flows/flight-search.flow.md';
  const viewer = await watchAgentPlan({ root, flow, onSave });
  await viewer.close();
  const verifyOnSave = createVerifiedPlanner({ author: unexpected, tools: { page: 'Read a page' }, observe: unexpected, verify: unexpected });
  const verified = await watchAgentPlan({ root, flow, onSave: verifyOnSave });
  await verified.close();
  const start = () => assert.fail('Invalid modes and bindings must fail before startup');
  await assert.rejects(runFlow({ root, flow, start, mode: 'typo' }), { code: 'UNSUPPORTED_MODE' });
  await assert.rejects(runPlaywrightFlow({ root, flow, start, steps: {} }), { code: 'INVALID_BINDING' });
  const result = run(['run', '--mode', 'strict'], 3);
  if (!result.includes('LOCK_MISSING_IN_STRICT_MODE')) throw new Error(`Expected a missing lock after starting the engine: ${result}`);
  for (const message of [
    'Running 1 flow',
    '[1/1] twright/flows/flight-search.flow.md',
    '  INCONCLUSIVE · 0 passed · 0 not run',
    'app result is unknown',
    'Report:',
    'Log:',
    'LOCK_MISSING_IN_STRICT_MODE',
  ]) {
    if (!result.includes(message)) throw new Error(`Expected ${message} in run output: ${result}`);
  }
  console.log('Twright CLI starts its browser engine and validates the starter workspace.');
} finally {
  await rm(root, { recursive: true, force: true });
}
