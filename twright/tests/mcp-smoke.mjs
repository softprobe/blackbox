import {approveOutcomes,outcomeRevision} from '../dist/outcome-review.js';
import { loadWorkspace } from '../dist/workspace.js';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const dir = await mkdtemp(path.join(tmpdir(), 'twright-mcp-'));
const cli = path.resolve('dist/cli.js');
const server = createServer((_req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end('<h1>Inspection ready</h1><button>Continue</button>');
});
let listening = false;
let connected = false;
const client = new Client({ name: 'smoke', version: '1.0' });
try {
  execFileSync(process.execPath, [cli, 'init'], { cwd: dir });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  listening = true;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not start the local MCP inspection page.');
  await writeFile(
    path.join(dir, 'twright/config.yaml'),
    `version: "2"\ntarget:\n  platform: web\n  baseUrl: http://127.0.0.1:${address.port}\n  browser: chromium\n  headless: true\n`,
  );

  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Twright smoke'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'twright-smoke@example.test'], { cwd: dir });
  execFileSync('git', ['add', 'twright'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'Create smoke workspace'], { cwd: dir });

  await writeFile(path.join(dir,'reviewed.mjs'),"export const checks={caption:async({page})=>page.innerText('h1')};");
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp','--checks','reviewed.mjs'], cwd: dir, stderr: 'pipe' });
  await client.connect(transport);
  connected = true;
  const { name, version } = JSON.parse(await readFile('package.json', 'utf8'));
  assert.deepEqual(client.getServerVersion(), { name, version });
  const tools = await client.listTools();
  assert.ok(tools.tools.every((tool) => tool.name.startsWith('twright_')));
  const names = tools.tools.map((tool) => tool.name);
  for (const name of [
    'twright_get_catalog',
    'twright_validate',
    'twright_run',
    'twright_diff_lock',
    'twright_inspect_screen',
  ]) {
    if (!names.includes(name)) throw new Error(`Missing ${name}`);
  }

  const catalog = await client.callTool({ name: 'twright_get_catalog', arguments: {} });
  if (catalog.isError || !JSON.parse(catalog.content[0].text).flows.length)
    throw new Error(`Catalog tool failed: ${JSON.stringify(catalog)}`);
  const validation = await client.callTool({ name: 'twright_validate', arguments: {} });
  if (validation.isError || !JSON.parse(validation.content[0].text).valid)
    throw new Error(`Validation tool failed: ${JSON.stringify(validation)}`);
  const diff = await client.callTool({ name: 'twright_diff_lock', arguments: {} });
  if (diff.isError || JSON.parse(diff.content[0].text).length !== 0)
    throw new Error(`Lock diff tool failed: ${JSON.stringify(diff)}`);
  const run = await client.callTool({
    name: 'twright_run',
    arguments: { flowPath: 'Search London to Paris flights', mode: 'strict' },
  });
  if (!run.isError || !run.content.some((item) => item.text.includes('No execution plan for twright/flows/flight-search.flow.md')))
    throw new Error(`Run tool did not report the missing lock: ${JSON.stringify(run)}`);
  const inspection = await client.callTool({ name: 'twright_inspect_screen', arguments: { urlOrDeepLink: '/' } });
  if (inspection.isError || !JSON.parse(inspection.content[0].text).treeText.includes('Inspection ready'))
    throw new Error(`Screen inspection failed: ${JSON.stringify(inspection)}`);

  async function agent(name, args = {}, failed = false) {
    const response = await client.callTool({ name: 'twright_agent_' + name, arguments: args });
    assert.equal(!!response.isError, failed, JSON.stringify(response));
    return JSON.parse(response.content[0].text);
  }
  const flow = 'twright/flows/inspection.flow.md';
  const module = 'inspection.mjs';
  const bindings = 'inspection.json';
  const plan = 'inspection.plan.json';
  await writeFile(path.join(dir, flow), '---\nname: Inspection\n---\n## Steps\n1. Open the app.\n## Expected Outcome\n- Inspection ready.');
  await approveOutcomes(await loadWorkspace(dir),flow,outcomeRevision(flow,['Inspection ready.']));
  await writeFile(path.join(dir, bindings), '[{"use":"open"},{"use":"inspect"}]');
  await writeFile(path.join(dir, module), `
    import assert from 'node:assert/strict';
    export async function open({page}) { await page.goto('/'); return page.url(); }
    export async function inspect({page}) {
      const text = await page.innerText('h1');
      assert.equal(text, 'Inspection ready');
      return text;
    }
  `);
  assert.deepEqual((await agent('drivers')).map(d => d.driver), ['playwright', 'e2e', 'maestro']);
  assert.deepEqual((await agent('spec', {flow})).items.map(i => i.kind), ['action', 'check']);
  const input = {flow, module, bindings, driver: 'playwright'};
  await agent('plan', input);
  const [reviewed] = (await agent('suite', {scope: flow, driver: input.driver})).results;
  assert.ok(reviewed.passed);
  assert.equal((await agent('evidence', {evidenceFile: reviewed.evidenceFile})).planHash, reviewed.planHash);
  await agent('plan', {...input, out: plan});
  assert.ok((await agent('validate', {plans: [plan]})).valid);
  assert.deepEqual((await agent('diff', {plan})).changes, []);
  const runResult = await agent('run', {plans: [plan]});
  const [first] = runResult.results;
  assert.ok(first.passed);
  assert.equal(first.items[1].evidence, 'Inspection ready');
  assert.deepEqual(await agent('evidence', {evidenceFile: first.evidenceFile}), first);

  const proposed = 'twright/flows/heading.flow.md';
  await writeFile(path.join(dir, proposed), '---\nname: Heading\n---\n## Steps\n1. Open the app.\n## Expected Outcome\n- Inspection ready.');
  await writeFile(path.join(dir, 'proposal.json'), JSON.stringify({
    checks: [{id:'heading', outcomes:[1], description:'Read the visible heading.', assertion:{selector:'h1', visible:'Inspection ready'}}],
  }));
  const review = await agent('propose', {flow:proposed, proof:'proposal.json'});
  assert.equal(review.required,true);
  assert.equal(names.some(name=>name.includes('approve')),false);
  execFileSync(process.execPath,[cli,'review',proposed,'--approve',review.revision],{cwd:dir});
  const spec=await agent('spec',{flow:proposed});
  assert.equal(spec.reviewRevision,review.revision);
  await agent('plan',{...input,flow:proposed});
  const [proven] = (await agent('suite',{scope:proposed,driver:'playwright'})).results;
  assert.ok(proven.passed);
  assert.equal((await agent('evidence',{evidenceFile:proven.evidenceFile})).items[1].outcome.observed,'Inspection ready');

  const independent='twright/flows/independent.flow.md';
  await writeFile(path.join(dir,independent),'---\nname: Independent\n---\n## Steps\n1. Open the app.\n## Expected Outcome\n- Read the heading. \x60{"check":"caption"}\x60');
  await agent('plan',{...input,flow:independent});
  const checked=(await agent('suite',{scope:independent,driver:'playwright'})).results[0];
  assert.ok(checked.passed);
  const verified=await agent('evidence',{evidenceFile:checked.evidenceFile});
  assert.equal(verified.items[1].outcome.observed,'Inspection ready');

  // Replace the module in the same server session. Never reuse cached imports
  // or the previous passing verdict, even with the same module and export names.
  await writeFile(path.join(dir, module), `
    export async function open({page}) { await page.goto('/'); return page.url(); }
    export function inspect() {}
  `);
  const next = 'changed.plan.json';
  await agent('plan', {...input, out: next});
  assert.ok((await agent('diff', {plan: next, previous: plan})).changes.some(change => change.key === module));
  const [second] = (await agent('run', {plans: [next]}, true)).results;
  assert.ok(!second.passed);
  assert.match(second.items[1].error, /missing observation/);
  assert.notEqual(second.evidenceFile, first.evidenceFile);

  const mobile = {flow, module: 'inspection.yaml', injection: 'inspection.injection.ts', bindings, driver: 'maestro', out: 'mobile.plan.json'};
  await writeFile(path.join(dir, mobile.module), 'appId: test.app\n---\n- launchApp\n- assertVisible: Inspection ready');
  await writeFile(path.join(dir, mobile.injection), 'export function handle(): number { return 200; }');
  await writeFile(path.join(dir, bindings), '[{"commands":1},{"commands":1}]');
  assert.equal((await agent('plan', mobile)).plan.injection, mobile.injection);
  assert.ok((await agent('validate', {plans: [mobile.out]})).valid);
  assert.match((await agent('run', {plans: [mobile.out]}, true)).results[0].error, /requires a withMaestro host/);
  await rm(path.join(dir, mobile.injection));
  assert.equal((await agent('diff', {plan: mobile.out})).changes[0].after, null);

  process.stdout.write(`MCP connected, validated, and exercised ${names.length} tools.\n`);
} finally {
  if (connected) await client.close();
  if (listening) await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
}
