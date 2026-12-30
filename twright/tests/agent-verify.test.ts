import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { digest } from '../src/agent-plan.js';
import { runPlan } from '../src/agent-run.js';
import { createVerifiedPlanner, type VerifiedPlannerOptions, watchAgentPlan } from '../src/index.js';
import { loadWorkspace } from '../src/workspace.js';
import { approveFixture } from './approved-fixture.js';

const flow = 'twright/flows/garden.flow.md';
const content =
  '---\nname: Garden\nsecrets: [GARDEN_SECRET]\n---\n## Steps\n1. Water the garden.\n## Expected Outcome\n- The soil is wet. \x60{"selector":"output","visible":"Wet"}\x60\n';
const source = `
import assert from 'node:assert/strict'
export async function water({ page }, name) {
  await page.goto('/garden')
  await page.getByRole('button',{name,exact:true}).click({timeout:500})
  return 'Clicked ' + name
}
export async function soil({ page }) {
  const actual = await page.innerText('output')
  assert.equal(actual,'Wet')
  return actual
}
`;
const tools = { page: 'Inspect the garden panel', requirements: 'Read product requirements' };
type Turn = Parameters<VerifiedPlannerOptions['author']>[0];
const visit = { kind: 'page', input: '/garden' };
const draft = (spec: Turn['spec'], name: string) => ({
  driver: 'playwright' as const,
  source,
  bindings: [
    { id: spec.items[0]!.id, use: 'water', args: name },
    { id: spec.items[1]!.id, use: 'soil' },
  ],
});
let root: string;
const write = (file: string, text: string) => writeFile(path.join(root, file), text);
beforeEach(async () => {
  vi.stubEnv('GARDEN_SECRET', 'secret-garden-token');
  root = await mkdtemp(path.join(tmpdir(), 'twright-verify-'));
  await mkdir(path.join(root, 'twright/flows'), { recursive: true });
  await write(flow, content);
  await write('twright/config.yaml', 'target: {baseUrl: https://example.test}');
  await approveFixture(root, flow, content);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('explores, runs, re-inspects a renamed control and stops on a genuine failed expectation', async () => {
  let label = 'Water now',
    soil = 'Wet';
  const app = createServer((req, res) => {
    if (req.url !== '/garden') return res.writeHead(404).end();
    res.setHeader('content-type', 'text/html');
    res.end(
      `<button onclick="document.querySelector('output').textContent='${soil}'">${label}</button><output>Dry</output>`,
    );
  }).listen(0, '127.0.0.1');
  await once(app, 'listening');
  const address = app.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
  const base = 'http://127.0.0.1:' + address.port;
  await write('twright/config.yaml', 'target: {baseUrl: ' + base + '}');
  const browser = await chromium.launch();
  const probe = await browser.newPage();
  const runs: string[] = [];
  const onSave = createVerifiedPlanner({
    tools,
    async observe({ kind, input }) {
      if (kind === 'requirements') return 'Wet secret-garden-token';
      expect(input).toBe('/garden');
      await probe.goto(base + input);
      const observed = await probe.getByRole('button').innerText();
      label = 'Irrigate';
      return observed;
    },
    author({ spec, observations, previous }) {
      if (!observations.length) return { requests: [visit, { kind: 'requirements', input: 'watering' }] };
      expect(observations[1]?.result).toBe('Wet [REDACTED:GARDEN_SECRET]');
      if (previous && observations.length === 2) {
        expect(previous.draft.bindings[0]?.args).toBe('Water now');
        expect(previous.result.items[0]?.error).toContain('Water now');
        expect(previous.result.diagnostics).toContain('[REDACTED:GARDEN_SECRET]');
        return { requests: [visit] };
      }
      return draft(spec, String(observations.filter((o) => o.kind === 'page').at(-1)?.result));
    },
    async verify({ plan, planFile }) {
      // The only executable here is the fixed, trusted fixture above.
      runs.push(planFile);
      const result = await runPlan(await loadWorkspace(root), plan);
      const evidence = JSON.parse(await readFile(path.join(root, result.evidenceFile), 'utf8'));
      return { ...evidence, repairable: true, diagnostics: 'secret-garden-token' };
    },
  });
  const watch = await watchAgentPlan({ root, flow, onSave });
  try {
    const page = await browser.newPage();
    await page.goto(watch.url);
    await page.getByRole('tab', { name: 'Markdown' }).click();
    const save = page.getByRole('button', { name: 'Save Markdown' });
    await save.click();
    await expect.poll(() => page.locator('#status').textContent(), { timeout: 20000 }).toBe('Verified');
    expect(new Set(runs).size).toBe(2);
    expect(await page.locator('#logs').textContent()).toContain('Repairing');
    const code = await (await fetch(watch.url + 'generated')).json();
    expect(code.plan.items[0].binding.args).toBe('Irrigate');
    expect(code.plan.items[1].binding.use).toBe('soil');
    expect(await page.locator('#start').isEnabled()).toBe(true);

    soil = 'Dry';
    await save.click();
    await expect.poll(() => page.locator('#status').textContent(), { timeout: 15000 }).toBe('Plan failed');
    expect(await page.locator('#empty-plan').textContent()).toContain('Expected outcome failed');
    expect(await page.locator('#empty-plan').textContent()).toContain('Dry');
    expect(await page.locator('#start').isDisabled()).toBe(true);
    expect((await fetch(watch.url + 'generated')).status).toBe(404);
    expect(runs).toHaveLength(3);
  } finally {
    await browser.close();
    await watch.close();
    app.close();
  }
}, 45000);

it('bounds calls, checks tool scope and refuses evidence for stale or incomplete runs', async () => {
  const input = { root, flow, content, items: [], log: vi.fn(), action: vi.fn() };
  const observe = vi.fn(() => 'Irrigate');
  const basic: VerifiedPlannerOptions = {
    tools,
    observe,
    author: ({ spec, observations }) => (observations.length ? draft(spec, 'Irrigate') : { requests: [visit] }),
    async verify({ plan }) {
      return {
        passed: true,
        planHash: digest(JSON.stringify(plan)),
        items: plan.items.map(({ id, assertion }) => ({
          id,
          status: 'passed',
          evidence: 'Observed',
          ...(assertion ? { outcome: { status: 'passed', expected: assertion, observed: 'Wet' } } : {}),
        })),
      };
    },
  };
  const run = (options: Partial<VerifiedPlannerOptions>) =>
    createVerifiedPlanner({ ...basic, ...options })({ ...input });
  await expect(run({ author: ({ spec }) => draft(spec, 'Guess') })).rejects.toThrow('Inspect the application');
  await expect(run({ author: () => ({ requests: [visit, { kind: 'shell', input: 'ignored' }] }) })).rejects.toThrow(
    'unavailable',
  );
  expect(observe).not.toHaveBeenCalled();
  await expect(run({ maxObservations: 1, author: () => ({ requests: [visit] }) })).rejects.toThrow('budget');
  expect(observe).toHaveBeenCalledTimes(1);
  await expect(run({ verify: async (r) => ({ ...(await basic.verify(r)), planHash: 'old' }) })).rejects.toThrow(
    'plan hash',
  );
  for (const issue of ['missing', 'skipped', 'empty', 'id']) {
    await expect(
      run({
        verify: async (r) => {
          const result = await basic.verify(r);
          if (issue === 'missing') result.items.pop();
          if (issue === 'skipped') result.items[0]!.status = 'skipped';
          if (issue === 'empty') result.items[0]!.evidence = ' ';
          if (issue === 'id') result.items.reverse();
          return result;
        },
      }),
    ).rejects.toThrow('ordered evidence');
  }
  const fail: VerifiedPlannerOptions['verify'] = async (r) => {
    const data = await basic.verify(r);
    return {
      ...data,
      passed: false,
      items: data.items.map(({ id }, i) => ({ id, status: i ? 'skipped' : 'failed', error: 'unavailable control' })),
    };
  };
  const verify = vi.fn(fail);
  await expect(run({ maxAttempts: 2, verify })).rejects.toThrow('attempt 2');
  expect(verify).toHaveBeenCalledTimes(2);
  await expect(run({ verify: async (r) => ({ ...(await fail(r)), repairable: false }) })).rejects.toThrow('attempt 1');
  await expect(
    run({
      verify: async (r) => {
        await write(flow, content.replace('wet', 'dry'));
        await write(flow, content);
        return basic.verify(r);
      },
    }),
  ).rejects.toThrow('changed during execution');
  await expect(
    run({
      verify: async (r) => {
        await write(flow, content.replace('wet', 'dry'));
        return basic.verify(r);
      },
    }),
  ).rejects.toThrow('dependencies changed');
});
