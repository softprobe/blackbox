import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { validatePlan } from '../src/agent-plan.js';
import { driverContract, type SuiteAuthor } from '../src/suite.js';
import { cliAuthors } from '../src/suite-authors.js';
import { loadWorkspace } from '../src/workspace.js';
import { approveFixture } from './approved-fixture.js';

const flow = 'twright/flows/orders.flow.md';
const content = '---\nname: Orders\n---\n## Steps\n1. Open orders.\n## Expected Outcome\n- Payment complete.\n';
let root: string;
const file = (name: string) => path.join(root, name);
const clients = cliAuthors(['codex', 'claude']);
function input(driver: 'playwright' | 'maestro' | 'e2e'): Parameters<SuiteAuthor>[0] {
  return { root, flow, content, driver, contract: driverContract(driver), items: [], log: vi.fn(), action: vi.fn() };
}
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'twright-cli-test-'));
  await mkdir(file('twright/flows'), { recursive: true });
  await mkdir(file('bin'));
  await writeFile(file('twright/config.yaml'), 'target:\n  baseUrl: https://example.test\n');
  await writeFile(file(flow), content);
  await approveFixture(root, flow, content);
  await writeFile(file('twright/flows/CONTEXT.md'), 'The payment status appears in the heading.');
  vi.stubEnv('PATH', file('bin'));
  vi.stubEnv('PRIVATE_DATA', 'private-test-value');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { force: true, recursive: true });
});

async function install(command: string, body: string) {
  await writeFile(file('bin/' + command), '#!' + process.execPath + '\n' + body, { mode: 0o700 });
}

const cli = [
  "const assert=require('node:assert/strict');",
  "const fs=require('node:fs');",
  'const args=process.argv.slice(2);',
  'assert(!process.env.PRIVATE_DATA);',
  "const prompt=fs.readFileSync(0,'utf8');",
  "const data=JSON.parse(prompt.trim().split('\\n').at(-1));",
  'assert.match(data.contexts[0].source,/payment status/);',
  "assert(!args.join(' ').includes(data.markdown));",
  "const native=data.contract.driver==='maestro';",
  "const policy='export function decide(){return 503}';",
  "const yaml='appId: org.example\\n---\\n- launchApp\\n- assertVisible: Payment complete\\n';",
  'const js="throw Error(\'never run during generation\'); export function check(){}";',
  "const result={source:native?yaml:js,injection:policy,problem:'',bindings:data.items.map(({id})=>native?{id,commands:1}:{id,use:'check'})};",
  "if(args.includes('exec')){",
  " assert(args.includes('--ephemeral')&&args.includes('--ignore-user-config')&&args.includes('shell_tool')&&args.includes('read-only'));",
  " assert.equal(JSON.parse(fs.readFileSync('schema.json','utf8')).additionalProperties,false);",
  ' console.log(JSON.stringify(result));',
  '}else{',
  " assert(args.includes('--safe-mode')&&args.includes('--no-session-persistence')&&args.includes('dontAsk'));",
  " assert.equal(args[args.indexOf('--output-format')+1],'stream-json');",
  " console.log(JSON.stringify({type:'system',subtype:'init'}));",
  " assert.equal(args[args.indexOf('--tools')+1],'');",
  " assert.equal(JSON.parse(args[args.indexOf('--json-schema')+1]).additionalProperties,false);",
  ' console.log(JSON.stringify({type:"result",structured_output:result}));',
  '}',
].join('\n');

it('uses the same ordered driver contract across independent command clients', async () => {
  await install('codex', cli);
  await install('claude', cli);
  const ws = await loadWorkspace(root);
  for (const author of Object.values(clients)) {
    for (const driver of ['maestro', 'playwright', 'e2e'] as const) {
      const selection = input(driver);
      const candidate = await author(selection);
      const plan = await validatePlan(ws, candidate);
      expect(plan.driver).toEqual(driver);
      expect(plan.items).toHaveLength(2);
      expect(await readFile(file(plan.injection!), 'utf8')).toContain('decide');
      expect(selection.log).toHaveBeenCalledOnce();
    }
  }
}, 30000);

it('fails explicitly on unsupported, missing, unsuccessful or malformed clients', async () => {
  expect(() => cliAuthors(['unknown'])).toThrow('Choose');
  expect(cliAuthors([])).toEqual({});
  const generate = () => clients.Codex!(input('playwright'));
  await expect(generate()).rejects.toThrow('CLI is missing');
  await install('codex', "console.error('private details'); process.exit(1);");
  await expect(generate()).rejects.toThrow('Codex CLI failed. Check your CLI version and sign-in.');
  await install('codex', "console.log('not JSON')");
  await expect(generate()).rejects.toThrow('invalid JSON');
  await install('codex', 'console.log(JSON.stringify({passed:true}))');
  await expect(generate()).rejects.toThrow('invalid draft');
  expect((await readdir(root)).sort()).toEqual(['bin', 'twright']);
}, 30000);

it('distinguishes missing app information and rejects an out-of-order binding without publishing', async () => {
  const reply = async (problem: string) => {
    const data = {
      problem,
      source: 'export function open(){}',
      injection: '',
      bindings: [
        { id: 'invalid', use: 'open' },
        { id: 'other', use: 'open' },
      ],
    };
    await install(
      'claude',
      'console.log(JSON.stringify(' + JSON.stringify({ type: 'result', structured_output: data }) + '))',
    );
    await clients['Claude Code']!(input('e2e'));
  };
  await expect(reply('Missing screen description')).rejects.toThrow('Missing screen description');
  await expect(reply('')).rejects.toThrow('Keep Markdown order.');
  expect((await readdir(root)).sort()).toEqual(['bin', 'twright']);
}, 30000);

it('stops rejected provider attempts immediately and never falls back to Codex', async () => {
  await install('codex', cli);
  await install(
    'claude',
    [
      "console.log(JSON.stringify({type:'system',subtype:'api_retry',error_status:403,error:'authentication_failed',message:'private error'}));",
      'process.exitCode = 1;',
    ].join('\n'),
  );
  await expect(clients['Claude Code']!(input('playwright'))).rejects.toThrow(
    /^Claude Code provider denied access \(HTTP 403\)\. Check sign-in and model permissions\.$/,
  );
  expect((await readdir(root)).sort()).toEqual(['bin', 'twright']);
});

it('proposes exact browser evidence without executing code or approving checks', async () => {
  const { agentSpec } = await import('../src/agent-plan.js');
  const spec = agentSpec(await loadWorkspace(root), flow);
  const reply = JSON.stringify({
    problem: '',
    checks: [{ outcome: 1, afterStep: 1, visible: 'Payment complete', selector: 'h1' }],
  });
  for (const name of ['codex', 'claude']) {
    await install(
      name,
      [
        "const assert=require('node:assert/strict');",
        "const text=require('node:fs').readFileSync(0,'utf8');",
        'assert.match(text,/Never claim success or approval/);',
        'assert.match(text,/payment status/);',
        'assert(!process.env.PRIVATE_DATA);',
        'const result=' + reply + ';',
        "console.log(JSON.stringify(process.argv.includes('exec') ? result : {type:'result', structured_output:result}));",
      ].join('\n'),
    );
  }
  for (const client of Object.values(clients)) {
    const proof = await client.propose!(spec);
    expect(proof.checks).toEqual([
      {
        id: 'visible-1',
        outcomes: [1],
        afterStep: 1,
        description: expect.stringContaining('Payment complete'),
        assertion: { visible: 'Payment complete', selector: 'h1' },
      },
    ]);
  }
  await install('codex', "console.log(JSON.stringify({checks:[],problem:'Needs payment records'}))");
  await expect(clients.Codex!.propose!(spec)).rejects.toThrow('Needs payment records');
  expect((await readdir(root)).sort()).toEqual(['bin', 'twright']);
});

it('runs Cursor in an isolated read-only directory and requires a successful structured reply', async () => {
  const cursor = cliAuthors(['cursor']).Cursor!;
  await install(
    'cursor-agent',
    `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    assert.equal(args[args.indexOf('--mode')+1], 'ask');
    assert.equal(args[args.indexOf('--sandbox')+1], 'enabled');
    assert(!args.includes('--force'));
    assert.equal(process.env.PRIVATE_DATA, undefined);
    assert.deepEqual(fs.readdirSync('.'), []);
    const prompt = fs.readFileSync(0,'utf8');
    const data = JSON.parse(prompt.trim().split('\\n').at(-1));
    const result = JSON.stringify({source:'export function open(){}', injection:'', problem:'', bindings:data.items.map(i=>({id:i.id,use:'open'}))});
    console.log(JSON.stringify({type:'result',is_error:false,result}));
  `,
  );
  const candidate = await cursor(input('playwright'));
  expect((await validatePlan(await loadWorkspace(root), candidate)).items).toHaveLength(2);
  await install('cursor-agent', "console.log(JSON.stringify({type:'result',is_error:true,result:'private details'}))");
  await expect(cursor(input('playwright'))).rejects.toThrow('Cursor returned invalid JSON');
});

it('classifies a Cursor startup error without revealing diagnostic contents', async () => {
  await install('cursor-agent', "console.error('Invalid API key: private details'); process.exit(1)");
  await expect(cliAuthors(['cursor']).Cursor!(input('playwright'))).rejects.toMatchObject({
    message: 'Cursor CLI failed (authentication, exit 1).',
  });
});
