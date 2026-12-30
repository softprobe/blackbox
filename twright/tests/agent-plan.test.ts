import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { agentSpec, createPlan, diffPlan, implementationSnapshot, validatePlan } from '../src/agent-plan.js';
import { loadWorkspace } from '../src/workspace.js';
import { approveFixture } from './approved-fixture.js';

const flow = 'twright/flows/status.flow.md';
const out = 'status.plan.json';
const moduleFile = 'status.mjs';
const bindings = 'bindings.json';
const steps =
  '---\nname: Status\n---\n## Setup\n- Start\n## Steps\n1. Inspect\n2. Inspect\n## Expected Outcome\n- Ready\n## Teardown\n- End\n';
const options = { flow, out, module: moduleFile, driver: 'playwright' as const, bindings };
const entries = Array.from({ length: 5 }, (_, n) => ({ use: 'run', args: { n } }));
let root: string;
const write = (name: string, content: string) => writeFile(path.join(root, name), content);

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'twright-agent-'));
  await mkdir(path.join(root, 'twright/flows/assets'), { recursive: true });
  await write('twright/config.yaml', 'target: {baseUrl: https://example.test}');
  await write(flow, steps);
  await approveFixture(root, flow, steps);
  await write('twright/flows/CONTEXT.md', 'Read the active heading');
  await write('twright/flows/assets/data.txt', 'example');
  await write(moduleFile, "import './helper.mjs'; throw new Error('must not execute'); export async function run() {}");
  await write('helper.mjs', 'export const expected = 1;');
  await write(bindings, JSON.stringify(entries));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('includes inherited context and disambiguates repeated steps by source line without executing imports', async () => {
  const ws = await loadWorkspace(root);
  const spec = agentSpec(ws, flow);
  expect(spec.contexts).toEqual([{ path: 'twright/flows/CONTEXT.md', source: 'Read the active heading' }]);
  const { plan } = await createPlan(ws, options);
  expect(plan.items.map((i) => i.id)).toEqual([5, 7, 8, 10, 12].map((line) => flow + ':' + line));
  expect(plan.items[3]?.kind).toBe('check');
  expect(await validatePlan(ws, out)).toEqual(plan);
  expect((await diffPlan(ws, out)).changes).toEqual([]);
  await expect(createPlan(ws, options)).rejects.toMatchObject({ code: 'EEXIST' });
});

it.each([
  flow,
  'twright/flows/CONTEXT.md',
  'twright/flows/assets/data.txt',
  moduleFile,
  'helper.mjs',
])('rejects stale %s', async (file) => {
  await createPlan(await loadWorkspace(root), options);
  await write(file, (await readFile(path.join(root, file), 'utf8')) + '\n');
  const ws = await loadWorkspace(root);
  await expect(validatePlan(ws, out)).rejects.toMatchObject({ code: 'STALE_PLAN' });
  expect((await diffPlan(ws, out)).changes.map((c) => c.key)).toContain(file);
});

it('requires full coverage, exported handlers and exact item identity', async () => {
  const ws = await loadWorkspace(root);
  const { plan } = await createPlan(ws, options);
  for (const slots of [entries.slice(1), [...entries, entries[0]], entries.map(() => ({ use: 'missing' }))]) {
    await write(bindings, JSON.stringify(slots));
    await expect(createPlan(ws, options)).rejects.toMatchObject({ code: 'INVALID_BINDING' });
  }
  plan.items[3]!.kind = 'action';
  await write(out, JSON.stringify(plan));
  await expect(validatePlan(ws, out)).rejects.toMatchObject({ code: 'STALE_PLAN' });
  plan.items.splice(3, 1);
  await write(out, JSON.stringify(plan));
  await expect(validatePlan(ws, out)).rejects.toMatchObject({ code: 'INVALID_BINDING' });
});

it('compares changed assertions and native arguments between reviewed versions', async () => {
  await createPlan(await loadWorkspace(root), options);
  await write(flow, steps.replace('Ready', 'Available'));
  await approveFixture(root, flow, steps.replace('Ready', 'Available'));
  await write(
    bindings,
    JSON.stringify(entries.map((v, i) => (i === 3 ? { ...v, args: { expected: 'Available' } } : v))),
  );
  const ws = await loadWorkspace(root);
  await createPlan(ws, { ...options, out: 'next.plan.json' });
  expect((await diffPlan(ws, 'next.plan.json', out)).changes).toContainEqual(
    expect.objectContaining({
      key: 'item 4',
      before: expect.objectContaining({ text: 'Ready' }),
      after: expect.objectContaining({ text: 'Available', binding: { use: 'run', args: { expected: 'Available' } } }),
    }),
  );
});

it('rejects path traversal and symlinks to files outside the workspace', async () => {
  const ws = await loadWorkspace(root);
  await symlink(tmpdir(), path.join(root, 'linked'));
  for (const destination of ['../escape.plan.json', 'linked/escape.plan.json'])
    await expect(createPlan(ws, { ...options, out: destination })).rejects.toMatchObject({ code: 'INVALID_PATH' });
});

it('requires a self-contained native Maestro flow with a required assertion for each check', async () => {
  const ws = await loadWorkspace(root);
  const input = { ...options, module: 'status.yaml', driver: 'maestro' as const };
  const yaml =
    'appId: sample.app\n---\n- launchApp\n- tapOn: Inspect\n- tapOn: Inspect\n- assertVisible: Ready\n- stopApp';
  await write(input.module, yaml);
  await write(bindings, JSON.stringify(entries.map(() => ({ commands: 1 }))));
  const { plan } = await createPlan(ws, input);
  expect(await validatePlan(ws, out)).toEqual(plan);
  for (const invalid of [
    yaml + '\n- launchApp',
    yaml.replace('assertVisible', 'tapOn'),
    yaml.replace('assertVisible: Ready', 'assertVisible: {text: Ready, optional: true}'),
    yaml.replace('tapOn: Inspect', 'runFlow: child.yaml'),
  ]) {
    await write(input.module, invalid);
    await expect(validatePlan(ws, out)).rejects.toMatchObject({ code: 'INVALID_BINDING' });
  }
});

it('rejects post-generation driver or binding edits even if both drivers support the callable', async () => {
  const ws = await loadWorkspace(root);
  const { plan } = await createPlan(ws, options);
  for (const edited of [
    { ...plan, driver: 'e2e' },
    { ...plan, items: plan.items.map((item) => ({ ...item, binding: { use: 'run', args: { n: 99 } } })) },
  ]) {
    await write(out, JSON.stringify(edited));
    await expect(validatePlan(ws, out)).rejects.toMatchObject({ code: 'STALE_PLAN' });
    expect((await diffPlan(ws, out)).changes.map((c) => c.key)).toContain('bindingHash');
  }
});

it('refuses to persist declared credentials inside generated plan arguments', async () => {
  await write(flow, steps.replace('name: Status', 'name: Status\nsecrets: [TEST_PLAN_SECRET]'));
  const ws = await loadWorkspace(root);
  const secret = 'sensitive-header-value';
  process.env.TEST_PLAN_SECRET = secret;
  try {
    await write(bindings, JSON.stringify(entries.map((v) => ({ ...v, args: { token: secret } }))));
    await expect(createPlan(ws, options)).rejects.toMatchObject({ code: 'INVALID_BINDING' });
    await expect(readFile(path.join(root, out))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    delete process.env.TEST_PLAN_SECRET;
  }
});

it('pins package dependencies and rejects untrackable imports', async () => {
  const ws = await loadWorkspace(root);
  await write('package-lock.json', '{"version":"1.0"}');
  await createPlan(ws, options);
  await write('package-lock.json', '{"version":"2.0"}');
  await expect(validatePlan(ws, out)).rejects.toMatchObject({ code: 'STALE_PLAN' });
  for (const source of ['await import(someName)', 'import "file:///outside.mjs"']) {
    await write(moduleFile, source + '; export function run(){}');
    await expect(validatePlan(ws, out)).rejects.toMatchObject({ code: 'INVALID_BINDING' });
  }
});

it.each([
  'helper.mjs',
  flow,
  'twright/flows/CONTEXT.md',
  'twright/flows/assets/data.txt',
])('rejects changes to %s between validation, execution and verification', async (name) => {
  const asset = 'twright/flows/assets/fixture.bin';
  await writeFile(path.join(root, asset), Buffer.from([0xff, 0x01]));
  const ws = await loadWorkspace(root);
  await createPlan(ws, options);
  const plan = await validatePlan(ws, out);
  const input = await implementationSnapshot(root, plan, out);
  await input.assertFresh();
  await write(name, 'different');
  await expect(input.assertFresh()).rejects.toMatchObject({ code: 'STALE_PLAN' });
  await expect(implementationSnapshot(root, plan, out)).rejects.toMatchObject({ code: 'STALE_PLAN' });
});

it('reserves the injection module for the host even behind a local import', async () => {
  await write('helper.mjs', "import './policy.injection.ts'");
  await write('policy.injection.ts', 'export const status = 503');
  const ws = await loadWorkspace(root);
  await expect(createPlan(ws, { ...options, injection: 'policy.injection.ts' })).rejects.toThrow('Only the host');
});
