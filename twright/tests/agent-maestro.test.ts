import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  createAgentPlanner,
  createVerifiedPlanner,
  type MaestroOptions,
  runMaestroPlan,
  watchAgentPlan,
} from '../src/index.js';
import { approveFixture } from './approved-fixture.js';

const flow = 'twright/flows/pump.flow.md';
const content = '---\nname: Pump\n---\n## Steps\n1. Start the pump.\n## Expected Outcome\n- Status is On.\n';
const device = 'sim-1955';
const injection = `import type { Context } from '@test/pump';
throw new Error('The planner must never import generated TypeScript');
export function handle(ctx: Context): number { return ctx.attempt === 1 ? 503 : 200; }
`;
const draft = (items: { id: string }[], label = 'Start') => ({
  driver: 'maestro' as const,
  source: `appId: test.pump
---
- launchApp
- tapOn: ${label}
- assertVisible: "On"
`,
  injection,
  bindings: items.map(({ id }, i) => ({ id, commands: i ? 1 : 2 })),
});
let root: string;
// CLI test double. The record shape mirrors Maestro's native commands.json.
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'twright-maestro-'));
  await mkdir(path.join(root, 'twright/flows'), { recursive: true });
  await writeFile(path.join(root, flow), content);
  await writeFile(path.join(root, 'twright/config.yaml'), 'target: {baseUrl: https://example.test}');
  await approveFixture(root, flow, content);
  await writeFile(
    path.join(root, 'maestro'),
    `#!${process.execPath}
const fs = require('node:fs')
const [flag,device,mode,key,dir,file] = process.argv.slice(2)
if(flag!=='--device'||device!=='sim-1955'||mode!=='test'||key!=='--test-output-dir') process.exit(2)
const source=fs.readFileSync(file,'utf8')
const broken=source.includes('tapOn: Old')
const rows=['defineVariablesCommand','applyConfigurationCommand','launchAppCommand','tapOnElement','assertConditionCommand']
  .map((key,i)=>({command:{[key]:{optional:false}},metadata:{depth:0,status:'COMPLETED',sequenceNumber:i}}))
if (broken) {
  rows.pop()
  rows[3].metadata.status='FAILED'
  rows[3].metadata.error={message:'Old control absent'}
  process.exitCode=1
}
if(source.includes('tapOn: Optional'))rows[3].command.tapOnElement.optional=true
if(source.includes('tapOn: Wrong'))rows[4].command={tapOnElement:{}}
if(source.includes('tapOn: Missing'))rows.pop()
if(source.includes('tapOn: Skipped'))rows[4].metadata.status='SKIPPED'
if(source.includes('tapOn: Duplicate'))rows[4].metadata.sequenceNumber=3
if(source.includes('tapOn: Exit'))process.exitCode=1
fs.mkdirSync(dir,{recursive:true})
fs.writeFileSync(dir+'/commands.json',JSON.stringify(rows))
`,
    { mode: 0o700 },
  );
  vi.stubEnv('PATH', root + path.delimiter + process.env.PATH);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('requires manual correction after a native failure, then reviews and replays the same Maestro pair', async () => {
  const runs = new Set<string>();
  let closed = 0;
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const frameData = await page.screenshot({ type: 'jpeg' });
  const withMaestro: MaestroOptions['withMaestro'] = async (ctx, run) => {
    expect(ctx.device).toBe(device);
    expect(ctx.header.appId).toBe('test.pump');
    expect(ctx.header.env).toBeUndefined();
    expect(ctx.injection).toBe(injection);
    expect(ctx.plan.injection).toBe(ctx.plan.module.replace('.yaml', '.injection.ts'));
    expect(await readFile(path.join(root, ctx.plan.injection!), 'utf8')).toBe(injection);
    expect(ctx.commands).toHaveLength(3);
    expect(ctx.source).toBe(await readFile(path.join(root, ctx.plan.module), 'utf8'));
    expect(ctx.signal.aborted).toBe(false);
    runs.add(ctx.runDir);
    try {
      ctx.frame(frameData);
      ctx.frame(Buffer.alloc(0));
      ctx.log('Ready for a native run');
      await run();
      expect(await readFile(path.join(ctx.runDir, 'flow.yaml'), 'utf8')).toBe(ctx.source);
    } finally {
      closed++;
    }
  };
  let label = 'Old';
  const onSave = createVerifiedPlanner({
    tools: { controls: 'Read the controls' },
    observe: () => ['Start'],
    author: ({ spec, observations, previous }) => {
      if (!observations.length) return { requests: [{ kind: 'controls', input: '' }] };
      expect(previous).toBeUndefined();
      return draft(spec.items, label);
    },
    verify: ({ planFile }) => runMaestroPlan({ root, planFile, device, withMaestro }),
  });
  const watch = await watchAgentPlan({ root, flow, device, withMaestro, onSave });
  try {
    await page.goto(watch.url);
    await page.getByRole('tab', { name: 'Markdown' }).click();
    await page.getByRole('button', { name: 'Save Markdown' }).click();
    await expect.poll(() => page.locator('#status').textContent(), { timeout: 10000 }).toBe('Plan failed');
    expect(await page.locator('#empty-plan').textContent()).toContain(
      'Automatic repair requires independent outcome checks',
    );
    expect(await page.locator('#empty-plan').textContent()).toContain('Old control absent');
    expect(runs.size).toBe(1);
    label = 'Start';
    await page.getByRole('button', { name: 'Save Markdown' }).click();
    await expect.poll(() => page.locator('#status').textContent(), { timeout: 10000 }).toBe('Ready');
    expect(await page.locator('#outcome-note').isVisible()).toBe(true);
    await page.getByRole('tab', { name: 'Generated Code' }).click();
    await expect.poll(() => page.locator('#code-plan').textContent()).toContain('2 commands');
    await page.getByRole('button', { name: 'Arex injection TS' }).click();
    expect(await page.locator('#code-source').textContent()).toBe(injection);
    await page.getByRole('button', { name: 'Maestro YAML' }).click();
    expect(await page.locator('#code-source').textContent()).toBe(draft([]).source);
    await page.locator('#start').click();
    await expect.poll(() => page.locator('#status').textContent(), { timeout: 8000 }).toBe('passed');
    expect(await page.locator('#pause').isVisible()).toBe(false);
    expect(await page.locator('#video').isVisible()).toBe(true);
    expect(await page.locator('#plan').textContent()).toContain('1 command passed · 1 assertion');
    expect(await page.locator('#video').getAttribute('src')).toContain(frameData.toString('base64').slice(0, 32));
    await page.locator('#rerun').click();
    await expect.poll(() => closed).toBe(4);
    await expect.poll(() => page.locator('#status').textContent()).toBe('passed');
    expect(runs.size).toBe(4);
    const payload = await (await fetch(watch.url + 'generated')).json();
    await writeFile(path.join(root, payload.plan.injection), injection + '// changed');
    await page.locator('#rerun').click();
    await expect.poll(() => page.locator('#status').textContent()).toBe('Plan failed');
    expect(runs.size).toBe(4);
  } finally {
    await browser.close();
    await watch.close();
  }
}, 30000);

async function create(label = 'Start') {
  return createAgentPlanner(({ spec }) => draft(spec.items, label))({
    root,
    flow,
    content,
    items: [],
    action: vi.fn(),
    log: vi.fn(),
  });
}

it('requires one authorized run, successful receipts and cleanup for an injected flow', async () => {
  const planFile = await create();
  const run = (withMaestro?: MaestroOptions['withMaestro']) => runMaestroPlan({ root, planFile, device, withMaestro });
  expect((await run()).error).toContain('requires a withMaestro host');
  expect((await run(async () => {})).passed).toBe(false);
  expect(
    (
      await run(async () => {
        throw new Error('Wrong app ID');
      })
    ).error,
  ).toContain('Wrong app ID');
  const repeated = await run(async (_, execute) => {
    await execute();
    await execute();
  });
  expect(repeated.passed).toBe(false);
  const receipt = await run(async (_, execute) => {
    await execute();
    throw new Error('Missing independent receipt');
  });
  expect(receipt.error).toContain('Missing independent receipt');
  expect(JSON.parse(await readFile(path.join(root, receipt.evidenceFile), 'utf8')).passed).toBe(false);
  const stale = await run(async (ctx, execute) => {
    await writeFile(path.join(root, ctx.plan.module), draft([], 'Edited').source);
    await execute();
  });
  expect(stale.error).toContain('changed');
  expect(await readdir(path.dirname(path.join(root, stale.evidenceFile)))).toEqual(['evidence.json']);
});

it('cannot swallow missing, optional, incorrect or skipped native evidence or a nonzero CLI exit', async () => {
  for (const label of ['Optional', 'Missing', 'Wrong', 'Skipped', 'Duplicate', 'Exit', 'Old']) {
    const planFile = await create(label);
    const result = await runMaestroPlan({
      root,
      planFile,
      device,
      withMaestro: async (_, run) => {
        await run().catch(() => {});
      },
    });
    expect(result.passed, label).toBe(false);
    expect(result.error).toBeTruthy();
  }
}, 15000);

it('requires manual review of invalid counts and rejected host policy before any device use', async () => {
  const verify = vi.fn(async ({ planFile }: { planFile: string }) =>
    runMaestroPlan({ root, planFile, device, withMaestro: async (_, run) => run() }),
  );
  let inputKind = 'counts';
  const planner = createVerifiedPlanner({
    tools: { controls: 'Read permitted controls' },
    observe: () => ['Start'],
    author({ spec, observations, attempt }) {
      expect(attempt).toBe(1);
      if (!observations.length) return { requests: [{ kind: 'controls', input: '' }] };
      const plan = draft(spec.items, inputKind === 'policy' ? 'Unsafe' : 'Start');
      if (inputKind === 'counts') plan.bindings[0]!.commands = 1;
      return plan;
    },
    validateDraft({ header, commands, injection: policy }) {
      expect(policy).toBe(injection);
      expect(header.appId).toBe('test.pump');
      if (JSON.stringify(commands).includes('Unsafe')) throw new Error('Use observed controls');
    },
    verify,
  });
  const run = () => planner({ root, flow, content, items: [], log: vi.fn(), action: vi.fn() });
  await expect(run()).rejects.toThrow(/native assertion.*Review the Maestro draft/);
  inputKind = 'policy';
  await expect(run()).rejects.toThrow(/Use observed controls.*Review the Maestro draft/);
  expect(verify).not.toHaveBeenCalled();
  inputKind = 'corrected';
  const file = await run();
  expect(file).toMatch(/\.plan\.json$/);
  expect(verify).toHaveBeenCalledTimes(1);
});

it('accepts pure Maestro with no host and rejects embedded or invalid policies', async () => {
  const save = (policy?: string, header = 'appId: test.pump') =>
    createAgentPlanner(({ spec }) => {
      const plan = draft(spec.items);
      return { ...plan, injection: policy, source: plan.source.replace('appId: test.pump', header) };
    })({ root, flow, content, items: [], action: vi.fn(), log: vi.fn() });
  await expect(save(undefined, 'appId: test.pump\nenv:\n  AREX: "{}"')).rejects.toThrow('separate .injection.ts');
  await expect(save('{"delay":1}')).rejects.toThrow('TypeScript injection module');
  const planFile = await save();
  const plan = JSON.parse(await readFile(path.join(root, planFile), 'utf8'));
  expect(plan.injection).toBeUndefined();
  expect((await runMaestroPlan({ root, planFile, device })).passed).toBe(true);
});

it('rejects a changed, removed or swapped policy before entering the host', async () => {
  const planFile = await create();
  const file = path.join(root, planFile);
  const plan = JSON.parse(await readFile(file, 'utf8'));
  const policy = path.join(root, plan.injection);
  const withMaestro = vi.fn();
  const run = () => runMaestroPlan({ root, planFile, device, withMaestro });
  await rm(policy);
  await expect(run()).rejects.toThrow('Missing injection file');
  await writeFile(policy, injection.replace('503', '400'));
  await expect(run()).rejects.toThrow('changed');
  await writeFile(path.join(root, 'other.injection.ts'), injection);
  await writeFile(file, JSON.stringify({ ...plan, injection: 'other.injection.ts' }));
  await expect(run()).rejects.toThrow('changed');
  await writeFile(file, JSON.stringify({ ...plan, injection: undefined }));
  await expect(run()).rejects.toThrow('changed');
  expect(withMaestro).not.toHaveBeenCalled();
});

it.each(['module', 'injection'] as const)('rejects a temporary edit to the %s during execution', async (key) => {
  const planFile = await create();
  const result = await runMaestroPlan({
    root,
    planFile,
    device,
    async withMaestro({ plan }, run) {
      await run();
      const file = path.join(root, plan[key]!);
      const original = await readFile(file, 'utf8');
      await writeFile(file, 'replacement');
      await writeFile(file, original);
    },
  });
  expect(result.passed).toBe(false);
  expect(result.error).toContain('changed during execution');
  expect(JSON.parse(await readFile(path.join(root, result.evidenceFile), 'utf8')).passed).toBe(false);
});

it('invalidates the reviewed pair if the policy changes during preflight', async () => {
  const verify = vi.fn();
  const planner = createVerifiedPlanner({
    tools: { controls: 'Read permitted controls' },
    observe: () => ['Start'],
    author: ({ spec, observations }) =>
      observations.length ? draft(spec.items) : { requests: [{ kind: 'controls', input: '' }] },
    async validateDraft() {
      const file = (await readdir(root)).find((name) => name.endsWith('.injection.ts'))!;
      await writeFile(path.join(root, file), injection + '// edited');
    },
    verify,
  });
  await expect(planner({ root, flow, content, items: [], action: vi.fn(), log: vi.fn() })).rejects.toThrow('changed');
  expect(verify).not.toHaveBeenCalled();
});
