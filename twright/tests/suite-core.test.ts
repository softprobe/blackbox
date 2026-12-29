import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { digest } from '../src/agent-plan.js';
import {
  createCase,
  createSuiteAuthor,
  driverContract,
  forkCase,
  listCases,
  publishPlan,
  runSuite,
  type SuiteAuthor,
  saveCase,
  selectCases,
  suitePlan,
} from '../src/suite.js';
import { loadWorkspace } from '../src/workspace.js';
import { approveFixture } from './approved-fixture.js';

const content = '---\nname: Status\n---\n## Steps\n1. Inspect\n## Expected Outcome\n- Ready\n';
const config = 'target:\n  baseUrl: https://example.test\n';
const flow = 'twright/flows/billing/checkout/status.flow.md';
const second = 'twright/flows/orders/status.flow.md';
const source =
  "export async function inspect({page}) { await page.setContent('<h1>Ready</h1>'); return page.innerText('h1'); }";
const injection = "throw Error('Only the host can interpret this'); export function handle(ctx:unknown){return 503}";
let root: string;
const file = (name: string) => path.join(root, name);

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'twright-suite-'));
  await mkdir(file('twright'));
  await writeFile(file('twright/config.yaml'), config);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { force: true, recursive: true });
});

function input(flow: string, driver: 'playwright' | 'e2e' = 'playwright'): Parameters<SuiteAuthor>[0] {
  return { root, flow, content, driver, contract: driverContract(driver), items: [], log: vi.fn(), action: vi.fn() };
}

const author = createSuiteAuthor(({ spec, driver }) => {
  if (driver === 'maestro') throw new Error('Web only');
  return { driver, source, injection, bindings: spec.items.map(({ id }) => ({ id, use: 'inspect' })) };
});

it('keeps a stable case path across edits and forks only the Markdown', async () => {
  const empty = await loadWorkspace(root);
  expect(listCases(empty)).toEqual([]);
  await expect(runSuite({ root, driver: 'playwright' })).rejects.toThrow('No test cases');
  await createCase(empty, flow, content);
  await approveFixture(root, flow, content);
  await expect(createCase(empty, flow, content)).rejects.toMatchObject({ code: 'EEXIST' });
  const ws = await loadWorkspace(root);
  const rev = digest(content);
  await publishPlan(ws, flow, 'playwright', await author(input(flow)));
  await forkCase(ws, flow, second, rev);
  await expect(readFile(file(suitePlan(ws, second, 'playwright')))).rejects.toMatchObject({ code: 'ENOENT' });
  const current = await loadWorkspace(root);
  expect(listCases(current).map((item) => item.flow)).toEqual([flow, second]);
  expect(selectCases(current, 'twright/flows/billing')).toEqual([{ flow, name: 'Status', revision: rev }]);
  expect(() => selectCases(current, 'twright/flows/bill')).toThrow('No test cases');
  expect(suitePlan(current, flow, 'e2e')).toBe('twright/plans/billing/checkout/status/e2e.plan.json');
  const changed = content.replace('Inspect', 'Open');
  await expect(saveCase(ws, flow, 'invalid', rev)).rejects.toThrow('name is required');
  await saveCase(ws, flow, changed, rev);
  await expect(forkCase(ws, flow, second, rev)).rejects.toThrow('Reload');
  await expect(saveCase(ws, flow, content, rev)).rejects.toThrow('Reload');
  expect(await readFile(file(flow), 'utf8')).toBe(changed);
  expect(await readFile(file(second), 'utf8')).toBe(content);
  const suite = await runSuite({ root, driver: 'playwright' });
  expect(suite.passed).toBe(false);
  expect(suite.results.map((result) => result.passed)).toEqual([false, false]);
  expect(suite.results[0]?.error).not.toContain('withWeb');
});

it('derives plan paths from the configured legacy root', async () => {
  await rm(file('twright/config.yaml'));
  await writeFile(file('twright.config.yaml'), 'flowsDir: ./specs\n' + config);
  const ws = await loadWorkspace(root);
  await createCase(ws, 'specs/order/status.flow.md', content);
  expect(suitePlan(ws, 'specs/order/status.flow.md', 'maestro')).toBe('twright/plans/order/status/maestro.plan.json');
  expect(listCases(await loadWorkspace(root))[0]?.flow).toBe('specs/order/status.flow.md');
});

it('rejects path escapes through missing or symlinked parents and invalid revisions', async () => {
  const ws = await loadWorkspace(root);
  await mkdir(file('elsewhere'));
  await mkdir(file('twright/flows'));
  await symlink(file('elsewhere'), file('twright/flows/link'));
  for (const name of ['link/a/b', '../outside', '../../x', 'a/../../x', '..', '.', 'a\\b', 'a//b'])
    await expect(createCase(ws, 'twright/flows/' + name + '.flow.md', content)).rejects.toThrow();
  await createCase(ws, flow, content);
  await approveFixture(root, flow, content);
  const candidate = await author(input(flow));
  await expect(publishPlan(ws, flow, 'playwright', candidate, 'wrong')).rejects.toThrow('after verification');
  await expect(publishPlan(ws, second, 'playwright', candidate)).rejects.toThrow('different case');
  await symlink(file('elsewhere'), file('twright/plans'));
  await expect(publishPlan(ws, flow, 'playwright', candidate)).rejects.toThrow('directory');
  expect(await readdir(file('elsewhere'))).toEqual([]);
  await writeFile(file('twright/config.yaml'), 'flowsDir: ../\n' + config);
  await expect(loadWorkspace(root)).rejects.toThrow('inside the workspace');
});

it('never saves declared secrets or overwrites redacted content', async () => {
  vi.stubEnv('SUITE_TOKEN', 'secret-value-42');
  const secret = content
    .replace('name: Status', 'name: Status\nsecrets: [SUITE_TOKEN]')
    .replace('Inspect', 'secret-value-42');
  await expect(createCase(await loadWorkspace(root), flow, secret)).rejects.toThrow('secret values');
  await mkdir(path.dirname(file(flow)), { recursive: true });
  await writeFile(file(flow), secret);
  const ws = await loadWorkspace(root);
  await expect(saveCase(ws, flow, content, digest(secret))).rejects.toThrow('secret values');
  await expect(forkCase(ws, flow, second, digest(secret))).rejects.toThrow('secret values');
  expect(await readFile(file(flow), 'utf8')).toBe(secret);
});

it('allows one author to generate distinct plans and rejects a mismatched driver', async () => {
  await createCase(await loadWorkspace(root), flow, content);
  await approveFixture(root, flow, content);
  const ws = await loadWorkspace(root);
  for (const driver of ['e2e', 'playwright'] as const) {
    const target = await publishPlan(ws, flow, driver, await author(input(flow, driver)));
    expect(JSON.parse(await readFile(file(target), 'utf8')).driver).toBe(driver);
  }
  const wrong = createSuiteAuthor(() => ({ driver: 'e2e', source, bindings: [] }));
  await expect(wrong(input(flow))).rejects.toThrow('Expected an implementation for playwright');
});

it('runs paired plans in fresh browsers, always tears down, and records per-case evidence', async () => {
  const ws = await loadWorkspace(root);
  for (const item of [flow, second]) {
    await createCase(ws, item, content);
    await approveFixture(root, item, content);
    await publishPlan(ws, item, 'playwright', await author(input(item)));
  }
  const unhosted = await runSuite({ root, driver: 'playwright', scope: flow });
  expect(unhosted.results[0]?.error).toContain('withWeb');
  const events: string[] = [];
  const contexts = new Set();
  const suite = await runSuite({
    root,
    driver: 'playwright',
    withWeb(input) {
      expect(input.source).toEqual(source);
      expect(input.injection).toEqual(injection);
      contexts.add(input.context);
      events.push(input.flow);
      return {
        beforeStep(step) {
          events.push(step.kind);
        },
        verify() {
          events.push('verify');
          if (input.flow === flow) throw Error('injection mismatch');
        },
        stop() {
          events.push('stop');
        },
      };
    },
  });
  expect(contexts.size).toEqual(2);
  expect(events).toEqual([flow, 'action', 'check', 'verify', 'stop', second, 'action', 'check', 'verify', 'stop']);
  expect(suite.passed).toBe(false);
  expect(suite.results[0]?.error).toContain('injection mismatch');
  expect(suite.results[1]?.passed).toBe(true);
  for (const result of suite.results) {
    const evidence = JSON.parse(await readFile(file(result.evidenceFile!), 'utf8'));
    expect(evidence).toMatchObject({ flow: result.flow, planHash: result.planHash, passed: result.passed });
    expect(evidence.items.map((item: { evidence: string }) => item.evidence)).toEqual(['Ready', 'Ready']);
  }
  const changed = await runSuite({
    root,
    driver: 'playwright',
    withWeb() {
      return {
        verify() {},
        stop() {
          return writeFile(file('twright/config.yaml'), config.replace('example', 'other'));
        },
      };
    },
  });
  expect(changed.results[1]?.error).toContain('Runtime configuration changed');
}, 30000);
