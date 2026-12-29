import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (!process.env.OPENAI_API_KEY) throw new Error('Set OPENAI_API_KEY before running this live verification');
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const root = await mkdtemp(path.join(tmpdir(), 'uwright-live-heal-'));
let variant = 'original';
let clicks = 0;
const server = createServer((request, response) => {
  if (request.method === 'POST' && request.url === '/approve') {
    clicks++;
    response.writeHead(200, { 'Content-Type': 'text/plain' });
    response.end('Submitted');
    return;
  }
  const label = variant === 'original' ? 'Approve' : 'Confirm approval';
  const policy = variant === 'broken' ? 'Denied' : 'Allowed';
  response.writeHead(200, { 'Content-Type': 'text/html' });
  response.end(`<!doctype html><html><body><h1>Approval</h1><p>Approval policy: ${policy}</p><button>${label}</button><p role="status">Pending</p><script>document.querySelector('button').onclick=async()=>{document.querySelector('[role=status]').textContent=await (await fetch('/approve',{method:'POST'})).text()}</script></body></html>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
if (!address || typeof address === 'string') throw new Error('Fixture server did not start');

function run(mode) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'run', 'flows/approval.flow.md', '--mode', mode], { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, output }));
  });
}
function requireResult(result, expected, label) {
  if (expected ? result.code !== 0 : result.code === 0) throw new Error(`${label} produced exit ${result.code}:\n${result.output}`);
  process.stdout.write(`${label}: ${expected ? 'passed' : 'failed as expected'}\n`);
}
async function lockSnapshot() {
  const directory = path.join(root, '.uwright/lock/e2e/approval.flow.md.recordings');
  const names = (await readdir(directory)).filter(name => name.endsWith('.json')).sort();
  return JSON.stringify(await Promise.all(names.map(async name => [name, await readFile(path.join(directory, name), 'utf8')])));
}
try {
  await mkdir(path.join(root, 'flows'));
  await writeFile(path.join(root, 'uwright.config.yaml'), `version: "2"\ntarget:\n  baseUrl: http://127.0.0.1:${address.port}\n  browser: chromium\n  headless: true\nai:\n  provider: openai\n  compilerModel: gpt-6-luna\n  explorerModel: gpt-6-luna\n  judgeModel: gpt-6-luna\nexecution:\n  runtime: e2e\n  mode: heal\n`);
  await writeFile(path.join(root, 'flows/approval.flow.md'), '---\nname: Approve request\n---\n## Steps\n1. Click the button to approve the request.\n## Expected Outcome\n- The submission status reads "Submitted".\n- The approval policy reads "Allowed".\n');
  requireResult(await run('heal'), true, 'Record original UI');
  let replay = await run('strict');
  requireResult(replay, true, 'Replay original UI');
  if (!replay.output.includes('0 compiler calls, 0 navigation calls')) throw new Error('Strict replay used navigation or compilation');
  const before = await lockSnapshot();
  variant = 'renamed';
  const previousClicks = clicks;
  const stale = await run('strict');
  requireResult(stale, false, 'Reject changed control in strict mode');
  if (clicks !== previousClicks) throw new Error('Strict stale replay changed the fixture');
  if (await lockSnapshot() !== before) throw new Error('Strict stale replay changed the lock');
  requireResult(await run('heal'), true, 'Heal renamed control');
  if (await lockSnapshot() === before) throw new Error('Healing did not update the lock');
  replay = await run('strict');
  requireResult(replay, true, 'Replay healed UI');
  if (!replay.output.includes('0 compiler calls, 0 navigation calls')) throw new Error('Healed strict replay used navigation or compilation');
  variant = 'broken';
  const accepted = await lockSnapshot();
  const negative = await run('strict');
  requireResult(negative, false, 'Reject broken outcome');
  if (!negative.output.includes('ASSERTION_FAILED')) throw new Error(`Expected a failed assertion:\n${negative.output}`);
  if (await lockSnapshot() !== accepted) throw new Error('Failed assertion changed the lock');
} finally {
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
