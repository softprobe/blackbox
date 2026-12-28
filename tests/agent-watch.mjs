import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { watchAgentPlan } from '../dist/index.js';
import { createPlan } from '../dist/agent-plan.js';
import { approveOutcomes, outcomeRevision } from '../dist/outcome-review.js';
import { loadWorkspace } from '../dist/workspace.js';

const root = await mkdtemp(path.join(tmpdir(), 'uwright-watch-plan-'));
const flow = 'uwright/flows/status.flow.md';
const markdown = '---\nname: Status\nsecrets: [WATCH_SECRET]\n---\n## Steps\n1. Open the status page.\n## Expected Outcome\n- Ready.';
const write = (file, content) => writeFile(path.join(root, file), content);
const read = (file) => readFile(path.join(root, file), 'utf8');
const command = (url, type, input = {}) => fetch(url + 'command', {
  method: 'POST', headers: { origin: new URL(url).origin }, body: JSON.stringify({ type, ...input }),
});

async function snapshot(url) {
  const response = await fetch(url + 'events');
  const reader = response.body.getReader();
  try {
    let data = '';
    const decoder = new TextDecoder();
    while (!data.includes('\n\n')) {
      const { value, done } = await reader.read();
      assert.ok(!done);
      data += decoder.decode(value, { stream: true });
    }
    return JSON.parse(data.split('\n')[0].slice(6));
  } finally {
    await reader.cancel();
  }
}

async function until(url, expected) {
  const deadline = Date.now() + 30000;
  for (;;) {
    const state = await snapshot(url);
    if (state.status === expected) return state;
    if (Date.now() > deadline || ['failed', 'passed', 'stopped'].includes(state.status)) {
      throw Error('Expected ' + expected + ', received ' + JSON.stringify(state));
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

let number = 0;
async function plan(driver = 'playwright') {
  const out = ++number + '.plan.json';
  await createPlan(await loadWorkspace(root), { driver, flow, module: 'actions.mjs', bindings: 'bindings.json', out });
  return out;
}

async function reviewCli(file) {
  const cli = path.resolve('dist/cli.js');
  const child = spawn(process.execPath, [cli, 'watch', file], { cwd: root, env: { ...process.env, PATH: root } });
  const lines = createInterface({ input: child.stdout });
  try {
    const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(15000) });
    assert.match(line, /^Watch: http:\/\/127\.0\.0\.1:/);
    const url = line.slice(7);
    const response = await fetch(url + 'generated');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const data = await response.json();
    assert.equal(data.plan.flow, flow);
    assert.equal(data.plan.items.length, 2);
    assert.deepEqual(data.files.map(f => f.path), ['actions.mjs', 'check.mjs']);
    assert.ok(data.files[0].content.includes('function start'));
    assert.ok(data.files[1].content.includes('[REDACTED:WATCH_SECRET]'));
    assert.ok(!JSON.stringify(data).includes(process.env.WATCH_SECRET));
    assert.equal((await fetch(new URL('/generated', url))).status, 404);
    assert.equal((await fetch(url + 'generated/../package.json')).status, 403);
    assert.equal((await fetch(url + 'command', { method: 'POST', body: '{"type":"start"}' })).status, 403);
    await assert.rejects(read('imported.txt'), { code: 'ENOENT' });
  } finally {
    lines.close();
    const exit = once(child, 'exit');
    child.kill();
    await exit;
  }
}

const app = createServer((_req, res) => res.end('<h1>Ready</h1>'));
let watch;
try {
  process.env.WATCH_SECRET = 'watch-token-do-not-expose';
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  await mkdir(path.join(root, 'uwright/flows'), { recursive: true });
  await write('uwright/config.yaml', 'target: {baseUrl: http://127.0.0.1:' + app.address().port + '}');
  await write(flow, markdown);
  await approveOutcomes(await loadWorkspace(root), flow, outcomeRevision(flow, ['Ready.']));
  await write('bindings.json', '[{"use":"open"},{"use":"read"}]');
  await write('actions.mjs', `
    import { appendFile, writeFile } from 'node:fs/promises'
    import { expected } from './check.mjs'
    import assert from 'node:assert/strict'
    await appendFile(new URL('imported.txt', import.meta.url), 'loaded\\n')
    export function start({ runDir }) {
      return { verify() {}, stop: () => writeFile(runDir+'/stopped.txt','stopped') }
    }
    export async function open({ page, session }) {
      if (session) await session.app.open('/')
      else await page.goto('/')
      return page.url()
    }
    export async function read({ page }) {
      const value = await page.innerText('h1')
      assert.equal(value, expected)
      return value + ' ' + process.env.WATCH_SECRET
    }
  `);
  await write('check.mjs', "export const expected = 'Ready'; // " + process.env.WATCH_SECRET);
  const first = await plan();
  await reviewCli(first);

  watch = await watchAgentPlan({ root, plan: first });
  const url = watch.url;
  assert.equal((await snapshot(url)).ready, true);
  await write(flow, markdown + '\n');
  await command(url, 'start');
  const invalid = await until(url, 'starting');
  assert.equal(invalid.ready, false);
  assert.equal(invalid.generated, null);
  assert.equal((await fetch(url + 'generated')).status, 404);
  await assert.rejects(read('imported.txt'), { code: 'ENOENT' });
  await write(flow, markdown);
  await watch.loadPlan(first);
  assert.ok((await command(url, 'start')).ok);
  assert.ok((await command(url, 'pause')).ok);
  await until(url, 'paused');
  await assert.rejects(watch.loadPlan(first), { code: 'RUN_ACTIVE' });
  assert.ok((await command(url, 'resume')).ok);
  const done = await until(url, 'passed');
  assert.ok(!JSON.stringify(done).includes(process.env.WATCH_SECRET));
  assert.equal(done.plan[1].detail, 'Ready [REDACTED:WATCH_SECRET]');
  assert.equal(JSON.parse(await read(done.evidenceFile)).passed, true);
  await command(url, 'rerun');
  await command(url, 'pause');
  await until(url, 'paused');
  await command(url, 'stop');
  const stopped = await until(url, 'stopped');
  assert.equal(await read(path.join(path.dirname(stopped.evidenceFile), 'stopped.txt')), 'stopped');
  await write('check.mjs', "export const expected = 'Offline'");
  await command(url, 'rerun');
  assert.equal((await until(url, 'starting')).generated, null);
  assert.equal(await read('imported.txt'), 'loaded\nloaded\n');
  await watch.loadPlan(await plan());
  await command(url, 'start');
  const failure = await until(url, 'failed');
  assert.equal(failure.plan[1].status, 'failed');
  assert.match(failure.plan[1].detail, /Offline/);
  const source = await (await fetch(url + 'source')).json();
  assert.equal((await command(url, 'save', { ...source, content: markdown + '\n' })).status, 200);
  assert.equal((await snapshot(url)).generated, null);
  assert.equal((await command(url, 'start')).status, 409);
  await watch.close();
  watch = undefined;

  await write('check.mjs', "export const expected = 'Ready'");
  watch = await watchAgentPlan({ root, flow, async onSave(input) {
    assert.equal(input.flow, flow);
    assert.equal(input.content, await read(flow));
    input.log('Generating ' + process.env.WATCH_SECRET);
    input.action('Reading the UI', input.items[0].id);
    return plan('e2e');
  } });
  assert.equal((await snapshot(watch.url)).ready, false);
  const current = await (await fetch(watch.url + 'source')).json();
  await command(watch.url, 'save', { ...current, content: markdown });
  const saved = await snapshot(watch.url);
  assert.equal(saved.ready, true);
  assert.equal(saved.logs[0], 'Generating [REDACTED:WATCH_SECRET]');
  assert.equal((await (await fetch(watch.url + 'generated')).json()).plan.driver, 'e2e');
  await command(watch.url, 'start');
  assert.equal((await until(watch.url, 'passed')).plan.length, 2);
  console.log('Watch validates before import, redacts code, runs fresh handlers and records controlled web sessions.');
} finally {
  await watch?.close();
  app.close();
  await rm(root, { recursive: true, force: true });
}
