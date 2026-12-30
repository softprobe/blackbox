import { command as executable, prefix } from './cli-command.mjs';
import {approveOutcomes,outcomeRevision} from '../dist/outcome-review.js';
import { loadWorkspace } from '../dist/workspace.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

// Run with "maestro" to include the locally installed Maestro web CLI.
const drivers = process.argv[2] === 'maestro' ? ['maestro'] : ['playwright', 'e2e'];
const root = await mkdtemp(path.join(tmpdir(), 'twright-native-'));

const flow = 'twright/flows/status.flow.md';
let healthy = true;
const server = createServer((_request, response) => {
  response.setHeader('content-type', 'text/html');
  const text = healthy ? 'Ready' : 'Offline';
  response.end(`<button onclick="document.body.innerHTML='<h1>${text}</h1>'">Inspect</button>`);
});

async function command(expected, ...args) {
  const result = await promisify(execFile)(executable, [...prefix, 'agent', ...args], {
    cwd: root, timeout: 120000,
  }).catch(error => error);
  assert.equal(result.code ?? 0, expected, result.stderr || result.stdout);
  return result.stdout ? JSON.parse(result.stdout) : result.stderr;
}

const write = (file, contents) => writeFile(path.join(root, file), contents);
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  await mkdir(path.join(root, 'twright/flows'), { recursive: true });
  await write('twright/config.yaml', 'target: { baseUrl: ' + url + ' }');
  await write(flow, '---\nname: Status\n---\n## Steps\n1. Inspect the status.\n## Expected Outcome\n- The heading shows Ready.');
  await approveOutcomes(await loadWorkspace(root),flow,outcomeRevision(flow,['The heading shows Ready.']));
  await write('status.yaml', `url: ${url}\n---\n- launchApp\n- tapOn: Inspect\n- assertVisible: Ready\n`);
  await write('status.mts', `
    import assert from 'node:assert/strict'
    import {writeFile} from 'node:fs/promises'
    export async function start({context, state, runDir}){
      state.events = []
      context.on('response', response => state.events.push(response.status()))
      return {
        beforeStep({kind}) { state.events.push(kind) },
        verify(){ assert.ok(state.events.includes(200)); state.events.push('verified') },
        async stop(){ await writeFile(runDir+'/stopped.json', JSON.stringify(state.events)) }
      }
    }
    export async function inspect({page, session}){
      if (session) {
        await session.app.open('/')
        await session.screen.getByText('Inspect').tap()
      } else {
        await page.goto('/')
        await page.getByRole('button').click()
      }
      return page.url()
    }
    export async function heading({page, session}, {expected}){
      const text: string = session ? await session.screen.tree() : await page.innerText('h1')
      assert.ok(text.includes(expected), 'Observed '+text+' instead of '+expected)
      return text
    }
  `);
  await write('yaml.json', '[{"commands":2},{"commands":1}]');
  await write('js.json', '[{"use":"inspect"},{"use":"heading","args":{"expected":"Ready"}}]');
  const injection = 'status.injection.ts';
  const pair = 'paired.plan.json';
  const policy = 'export function handle(attempt: number) { return attempt === 1 ? 503 : 200; }';
  await write(injection, policy);
  const { plan } = await command(0, 'plan', flow, '--driver', 'maestro', '--module', 'status.yaml',
    '--injection', injection, '--bindings', 'yaml.json', '--out', pair);
  assert.equal(plan.injection, injection);
  assert.equal((await command(0, 'validate', pair)).valid, true);
  assert.match((await command(1, 'run', pair)).results[0].error, /requires a withMaestro host/);
  await write(injection, policy.replace('503', '401'));
  const [change] = (await command(0, 'diff', pair)).changes;
  assert.equal(change.key, injection);
  assert.equal(change.before, plan.dependencies.find(entry => entry.source === injection).hash);
  assert.notEqual(change.before, change.after);
  assert.match(await command(3, 'validate', pair), /STALE_PLAN/);
  for (const driver of drivers) {
    const maestro = driver === 'maestro';
    await command(0, 'plan', flow, '--driver', driver, '--module', maestro ? 'status.yaml' : 'status.mts',
      '--bindings', maestro ? 'yaml.json' : 'js.json', '--out', driver + '.plan.json');
  }
  const plans = drivers.map(d => d + '.plan.json');
  assert.equal((await command(0, 'validate', ...plans)).plans.length, drivers.length);
  const paths = new Set();
  for (healthy of [true, false]) {
    const result = await command(healthy ? 0 : 1, 'run', ...plans);
    assert.equal(result.passed, healthy);
    assert.equal(result.results.length, drivers.length);
    for (const run of result.results) {
      assert.equal(run.passed, healthy, JSON.stringify(run));
      assert.deepEqual(run.items.map(item => item.status), ['passed', healthy ? 'passed' : 'failed'], JSON.stringify(run));
      assert.ok(run.items[0].evidence);
      if (healthy) assert.ok(run.items[1].evidence);
      else assert.ok(run.items[1].error);
      assert.ok(!paths.has(run.evidenceFile));
      paths.add(run.evidenceFile);
      const file = path.join(root, run.evidenceFile);
      assert.deepEqual(JSON.parse(await readFile(file)), run);
      if (run.driver !== 'maestro') {
        assert.ok((await readFile(path.join(root, run.traceFile))).length);
        const events = JSON.parse(await readFile(path.join(path.dirname(file), 'stopped.json')));
        assert.equal(events.includes('verified'), healthy);
        assert.deepEqual(events.filter(e => typeof e === 'string' && e !== 'verified'), ['action', 'check']);
      }
      console.log(run.driver, run.items[1].status, run.items[1].evidence || run.items[1].error);
    }
  }
  if (drivers.includes('playwright')) {
    const cleanupFlow = 'twright/flows/cleanup.flow.md';
    await write(cleanupFlow, '---\nname: Cleanup\nsecrets: [TEST_AGENT_TOKEN]\n---\n## Steps\n1. Run tool.\n## Expected Outcome\n- Result.\n## Teardown\n- Release.');
  await approveOutcomes(await loadWorkspace(root),cleanupFlow,outcomeRevision(cleanupFlow,['Result.']));
    process.env.TEST_AGENT_TOKEN = 'private-credential';
    await write('cleanup.mjs', `
      import {execFileSync} from 'node:child_process'
      export function start() {
        return {
          verify() { throw Error('verify must be skipped') },
          stop() { throw Error('stop failed ' + process.env.TEST_AGENT_TOKEN) }
        }
      }
      export function tool() { execFileSync(process.execPath, ['-e', 'process.exit(1)']); return 'success' }
      export function check() { return 'success' }
      export function release() { return 'released' }
    `);
    await write('cleanup.json', '[{"use":"tool"},{"use":"check"},{"use":"release"}]');
    await command(0, 'plan', cleanupFlow, '--driver', 'playwright', '--module', 'cleanup.mjs',
      '--bindings', 'cleanup.json', '--out', 'cleanup.plan.json');
    const [failure] = (await command(1, 'run', 'cleanup.plan.json')).results;
    assert.deepEqual(failure.items.map(item => item.status), ['failed', 'skipped', 'passed']);
    assert.match(failure.error, /Command failed.*Cleanup also failed.*stop failed/s);
    const saved = await readFile(path.join(root, failure.evidenceFile), 'utf8');
    assert.ok(!saved.includes(process.env.TEST_AGENT_TOKEN));
    assert.ok(saved.includes('[REDACTED:TEST_AGENT_TOKEN]'));
  }
  await write('twright/flows/CONTEXT.md', 'Only check the status page.');
  for (const plan of plans) assert.match(await command(3, 'run', plan), /STALE_PLAN/);
} finally {
  server.close();
  await rm(root, {recursive:true, force:true});
}
