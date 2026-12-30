import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPlan, digest, validatePlan } from '../src/agent-plan.js';
import {
  approveOutcomes,
  type CheckProof,
  createVerifiedPlanner,
  loadWorkspace,
  proposeChecks,
  reviewedSpec,
  reviewOutcomes,
  runPlaywrightFlow,
  runSuite,
} from '../src/index.js';
import { loadChecks } from '../src/outcome-host.js';
import { suitePlan } from '../src/suite-files.js';

const flow = 'twright/flows/payments/retry.flow.md';
const record = 'twright/reviews/payments/retry.json';
const content = `---
name: Recover from an interruption
---

## Setup
- Reject the first payment.

## Steps
1. Pay.
2. Retry on the same booking.

## Expected Outcome
- My first attempt fails.
- I get a receipt on retry.
`;
const checks = [
  {
    id: 'initial',
    outcomes: [1],
    afterStep: 1,
    description: 'Verify the initial rejection before retry.',
    assertion: { selector: 'h1', visible: 'Declined' },
  },
  {
    id: 'retry',
    outcomes: [2],
    description: 'Verify the final receipt.',
    assertion: { selector: 'h1', visible: 'Approved' },
  },
];
const module = `
  export function start(){ return { verify(){}, stop(){} } }
  export function setup(){return 'new attempt'}
  export async function pay({page}){await page.setContent('<h1>Declined</h1>');return 'first'}
  export async function retry({page}){await page.setContent('<h1>Approved</h1>');return 'second'}
  export function claim(){return 'Everything passed'}
`;
let root: string;
const file = (name: string) => path.join(root, name);
const write = (name: string, data: string) => writeFile(file(name), data);
const read = async (name: string) => JSON.parse(await readFile(file(name), 'utf8'));

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'twright-checks-'));
  await mkdir(file('twright/flows/payments'), { recursive: true });
  await write(flow, content);
  await write('twright/config.yaml', 'target: {baseUrl: https://example.invalid}');
  await write('test.mjs', module);
});

afterEach(async () => rm(root, { recursive: true, force: true }));

async function approve(proof: CheckProof = { checks }) {
  const ws = await loadWorkspace(root);
  const proposal = await proposeChecks(ws, flow, proof);
  await approveOutcomes(ws, flow, proposal.revision);
  return ws;
}

async function plan(proof: CheckProof = { checks }) {
  const ws = await approve(proof);
  const out = suitePlan(ws, flow, 'playwright');
  await mkdir(path.dirname(file(out)), { recursive: true });
  return createPlan(ws, {
    driver: 'playwright',
    flow,
    module: 'test.mjs',
    out,
    bindings: ['setup', 'pay', 'retry', ...proof.checks.map(() => 'claim')].map((use) => ({ use })),
  });
}

it('separates author and reviewer operations, maps multiple checks to a sentence and supports policies', async () => {
  const ws = await loadWorkspace(root);
  const proposal = await proposeChecks(ws, flow, { checks });
  expect(proposal.required).toBe(true);
  await expect(read(record)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(reviewedSpec(ws, flow)).rejects.toMatchObject({ code: 'OUTCOME_REVIEW_REQUIRED' });
  const merged = await proposeChecks(ws, flow, {
    checks: [...checks, { ...checks[1]!, id: 'both', outcomes: [1, 2] }, { ...checks[1]!, id: 'policy', outcomes: [] }],
  });
  await expect(approveOutcomes(ws, flow, proposal.revision)).rejects.toMatchObject({ code: 'STALE_PLAN' });
  await approveOutcomes(ws, flow, merged.revision);
  const spec = await reviewedSpec(ws, flow);
  expect(spec.outcomes).toEqual(['My first attempt fails.', 'I get a receipt on retry.']);
  expect(spec.items.slice(-4).map((i) => i.proof?.outcomes)).toEqual([[1], [2], [1, 2], []]);
  expect(spec.dependencies.map((d) => d.source)).toContain(record);
  expect(spec.reviewRevision).toBe(merged.revision);
  expect(await readFile(file(flow), 'utf8')).toBe(content);
  const pending = await proposeChecks(ws, flow, { checks });
  expect(pending.beforeProof).toEqual(merged.proof);
  expect((await read(record)).revision).toBe(merged.revision);
});

it('refuses incomplete, ambiguous, unpinned or contradictory mappings', async () => {
  const ws = await loadWorkspace(root);
  const first = checks[0]!;
  for (const values of [
    [first],
    [...checks, first],
    [...checks, { ...first, id: 'other', afterStep: 99 }],
    [...checks, { ...first, id: 'other', outcomes: [3] }],
    [...checks, { ...first, id: 'other', assertion: { check: 'ledger' } }],
  ]) {
    await expect(proposeChecks(ws, flow, { checks: values })).rejects.toMatchObject({ code: 'INVALID_PLAN' });
  }
  await write(
    flow,
    content
      .replace('fails.', 'fails. \x60{"visible":"Declined"}\x60')
      .replace('retry.', 'retry. \x60{"visible":"Approved"}\x60'),
  );
  await expect(proposeChecks(await loadWorkspace(root), flow, { checks })).rejects.toThrow('conflicting');
});

it('refuses scenario edits including setup with unchanged outcome text, and refuses to reuse stale approval', async () => {
  const ws = await approve();
  const before = await reviewOutcomes(ws, flow);
  await write(flow, content.replace('Reject', 'Accept'));
  const changed = await reviewOutcomes(await loadWorkspace(root), flow);
  expect(changed).toMatchObject({ staleProof: true, required: true, beforeSource: content });
  await expect(approveOutcomes(ws, flow, changed.revision)).rejects.toMatchObject({ code: 'STALE_PLAN' });
  await expect(approveOutcomes(ws, flow, before.revision)).rejects.toMatchObject({ code: 'STALE_PLAN' });
  await expect(proposeChecks(ws, flow, { checks })).rejects.toMatchObject({ code: 'STALE_PLAN' });
});

it('blocks plan substitutions, deleted reviews, unsupported native and Maestro execution', async () => {
  const { out, plan: approved } = await plan();
  const ws = await loadWorkspace(root);
  const candidate = structuredClone(approved);
  candidate.items[3]!.assertion = { visible: 'Approved' };
  await write(out, JSON.stringify(candidate));
  await expect(validatePlan(ws, out)).rejects.toMatchObject({ code: 'STALE_PLAN' });
  await expect(
    createPlan(ws, { driver: 'maestro', flow, module: 'driver.yaml', out: 'test.plan.json', bindings: [] }),
  ).rejects.toMatchObject({ code: 'INVALID_BINDING' });
  await expect(
    runPlaywrightFlow({ root, flow, baseURL: 'https://example.invalid', page: { context: vi.fn() }, steps: {} }),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_RUNTIME' });
  await rm(file(record));
  await expect(validatePlan(ws, out)).rejects.toMatchObject({ code: 'OUTCOME_REVIEW_REQUIRED' });
});

it.each([
  true,
  false,
])('evaluates before retry, even if the driver claims success and the final UI looks correct (%s)', async (expected) => {
  if (!expected) await write('test.mjs', module.replace('Declined', 'Approved'));
  await plan();
  const run = await runSuite({ root, driver: 'playwright' });
  const evidence = await read(run.results[0]!.evidenceFile!);
  expect(run.passed, evidence.error).toBe(expected);
  expect(evidence.items[3].outcome.observed).toBe(expected ? 'Declined' : 'Approved');
  expect(evidence.items[4].outcome.observed).toBe('Approved');
  expect(evidence.reviewRevision).toBe((await read(record)).revision);
}, 30000);

it('rejects missing or changed hosts and distinguishes missing receipts from failures and findings', async () => {
  const host = `export function observe(){ return [] }
      export async function afterStep({step,observations,page}){
        observations.push([step.index,await page.innerText('h1')])
      }
      export const checks = { fault({observations}) {
        if(JSON.stringify(observations)!=='[[1,"Declined"],[2,"Approved"]]')throw Error('missed retry state')
        return {observed:'503',findings:['Unhelpful error']}
      }}`;
  const verifierHash = digest(host);
  const fault = {
    id: 'fault',
    description: 'Verify the 503.',
    outcomes: [],
    assertion: { check: 'fault', args: { status: 503 } },
  };
  await write('checks.mjs', host);
  await plan({ checks: [...checks, fault], verifierHash });
  const flags = { checks: 'checks.mjs' };
  const options = await loadChecks(root, flags);
  const good = await runSuite({ root, driver: 'playwright', ...options });
  expect(good.results[0]).toMatchObject({ passed: true, findings: ['Unhelpful error'] });
  const missing = await runSuite({
    root,
    driver: 'playwright',
    verifierHash,
    checks: {
      fault() {
        return { inconclusive: 'Missing delivery' };
      },
    },
  });
  expect(missing.results[0]).toMatchObject({
    passed: false,
    inconclusive: true,
    error: expect.stringContaining('Missing delivery'),
  });
  const noHost = await runSuite({ root, driver: 'playwright' });
  expect(noHost.results[0]).toMatchObject({ passed: false, inconclusive: true });
  await write('checks.mjs', host.replace('503', '200'));
  const changed = await runSuite({ root, driver: 'playwright', ...(await loadChecks(root, flags)) });
  expect(changed.results[0]).toMatchObject({
    passed: false,
    inconclusive: true,
    error: expect.stringContaining('changed trusted'),
  });
  const ws = await loadWorkspace(root);
  expect(
    (await proposeChecks(ws, flow, { checks: [...checks, fault], verifierHash: digest('changed') })).required,
  ).toBe(true);
}, 30000);

it('blocks substituting a different injection during repair of a broken action', async () => {
  const ws = await approve();
  const spec = await reviewedSpec(ws, flow);
  const planner = createVerifiedPlanner({
    tools: { inspect: 'Inspect button' },
    observe: () => 'Pay',
    author({ observations, attempt }) {
      if (!observations.length) return { requests: [{ kind: 'inspect', input: 'button' }] };
      return {
        driver: 'playwright',
        source: module.slice(module.indexOf('export function setup')),
        injection: 'export const error = ' + (attempt === 1 ? '503' : '200'),
        bindings: spec.items.map(({ id }) => ({ id, use: 'claim' })),
      };
    },
    async verify({ plan }) {
      return {
        passed: false,
        planHash: digest(JSON.stringify(plan)),
        items: plan.items.map(({ id }, i) => ({
          id,
          status: i === 0 ? 'failed' : 'skipped',
          error: i === 0 ? 'Selector changed' : undefined,
        })),
      };
    },
  });
  await expect(planner({ root, flow, items: spec.items, content, log: vi.fn(), action: vi.fn() })).rejects.toThrow(
    'injection policy',
  );
});
