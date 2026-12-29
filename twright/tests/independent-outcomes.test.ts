import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAgentPlanner, type SaveInput } from '../src/agent-author.js';
import { agentSpec, digest, validatePlan } from '../src/agent-plan.js';
import { runPlan } from '../src/agent-run.js';
import { createVerifiedPlanner, verifiedPlans } from '../src/agent-verify.js';
import { loadChecks } from '../src/outcome-host.js';
import { approveOutcomes, reviewOutcomes } from '../src/outcome-review.js';
import { validateOutcomes } from '../src/outcomes.js';
import { publishPlan, runSuite } from '../src/suite.js';
import { loadWorkspace } from '../src/workspace.js';

let root: string;
const flow = 'twright/flows/checkout.flow.md';
const file = (p: string) => path.join(root, p);
const guard = 'The receipt is approved. \x60{"selector":"#receipt","visible":"Approved"}\x60';
const ledger = 'One payment settled. \x60{"check":"ledger","args":{"count":1}}\x60';
const content = (expectation: string) =>
  '---\nname: Checkout\n---\n## Steps\n1. Pay.\n## Expected Outcome\n- ' +
  expectation +
  '\n## Teardown\n- Release the session.\n';
const write = (name: string, value: string) => writeFile(file(name), value);

async function input(expectation: string): Promise<SaveInput> {
  const source = content(expectation);
  await write(flow, source);
  const ws = await loadWorkspace(root);
  return { root, flow, content: source, items: agentSpec(ws, flow).items, log: vi.fn(), action: vi.fn() };
}
const driver = (html: string) =>
  [
    'export async function pay({page}){await page.setContent(' + JSON.stringify(html) + ');return "submitted";}',
    // Simulate an author that incorrectly accepts the observed failure.
    'export async function accept({page}){const text=await page.innerText("body");return text.includes("Declined")?"expected decline":"passed";}',
    'export async function release({page}){await page.setContent("<h1>Signed out</h1>");return "released";}',
  ].join('\n');
function draft(items: SaveInput['items'], html: string) {
  return {
    driver: 'playwright' as const,
    source: driver(html),
    bindings: items.map(({ id, section }) => ({
      id,
      use: section === 'steps' ? 'pay' : section === 'teardown' ? 'release' : 'accept',
    })),
  };
}
async function generate(expectation: string, html: string, paired = false) {
  const saved = await input(expectation);
  const path = await createAgentPlanner(({ spec }) => ({
    ...draft(spec.items, html),
    ...(paired ? { injection: 'export const status = 503;' } : {}),
  }))(saved);
  await publishPlan(await loadWorkspace(root), flow, 'playwright', path);
  return path;
}
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'independent-outcome-'));
  await mkdir(file('twright/flows'), { recursive: true });
  await write('twright/config.yaml', 'target: {baseUrl: https://example.test}');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('overrules a generated failure-as-success check, then still verifies delivery and releases its session', async () => {
  const events: string[] = [];
  await generate(guard + '\n- ' + ledger, '<h1>Approved</h1><div id="receipt">Declined</div>', true);
  const run = await runSuite({
    root,
    driver: 'playwright',
    observe() {
      events.push('observe');
      return { charges: 1 };
    },
    withWeb() {
      events.push('start');
      return {
        verify() {
          events.push('verify');
        },
        stop() {
          events.push('stop');
        },
      };
    },
    checks: {
      async ledger({ args, observations, page }) {
        expect(await page.innerText('body')).toBe('Signed out');
        expect(args).toEqual({ count: 1 });
        expect(observations).toEqual({ charges: 1 });
        events.push('ledger');
        return 'One settled payment';
      },
    },
  });
  expect(run.passed).toBe(false);
  expect(events).toEqual(['observe', 'start', 'verify', 'stop', 'ledger']);
  const record = JSON.parse(await readFile(file(run.results[0]!.evidenceFile!), 'utf8'));
  expect(record.items.map((i: { status: string }) => i.status)).toEqual(['passed', 'failed', 'passed', 'passed']);
  expect(record.items[1]).toMatchObject({
    evidence: 'expected decline',
    outcome: { status: 'failed', expected: { selector: '#receipt', visible: 'Approved' }, observed: 'Declined' },
  });
  expect(record.items[2].outcome).toMatchObject({ status: 'passed', observed: 'One settled payment' });
  expect(record.error).toMatch(/Approved.*Declined/);
}, 30000);

it.each([
  ['Not Approved', false],
  ['Approved pending review', false],
  ['<span hidden>Approved</span>Declined', false],
  ['<span style="opacity:0">Approved</span>', false],
  ['  Approved  ', true],
] as const)(
  'requires exact visible text on the outcome screen for %s',
  async (html, expected) => {
    const saved = await input('Payment status. \x60{"visible":"Approved"}\x60');
    const candidate = await createAgentPlanner(({ spec }) => draft(spec.items, '<h1>' + html + '</h1>'))(saved);
    const ws = await loadWorkspace(root);
    const result = await runPlan(ws, await validatePlan(ws, candidate));
    expect(result.passed, result.error).toBe(expected);
    expect(result.items[1]?.outcome?.status).toBe(expected ? 'passed' : 'failed');
  },
  30000,
);

it('refuses missing project checks, an unpinned replacement and an empty result', async () => {
  await generate(ledger, '<p>Approved</p>');
  expect((await runSuite({ root, driver: 'playwright' })).results[0]?.error).toContain(
    'Missing trusted outcome check ledger',
  );
  const source = 'export const checks = {ledger() {return ""}}';
  await write('trusted.mjs', source);
  const flags = { checks: 'trusted.mjs', 'checks-hash': digest(source) };
  const options = await loadChecks(root, flags);
  expect((await runSuite({ root, driver: 'playwright', ...options })).results[0]?.error).toContain(
    'did not return an observation',
  );
  await write('trusted.mjs', 'throw new Error("must never run")');
  await expect(loadChecks(root, flags)).rejects.toThrow('checks changed');
}, 30000);

it('protects guarded goals across fresh plans, tampering and mismatched approvals', async () => {
  const plan = await generate(guard, '<div id="receipt">Approved</div>');
  const changed = guard.replaceAll('Approved', 'Declined');
  const turns = vi.fn();
  const save = await input(changed);
  await expect(createAgentPlanner(turns)(save)).rejects.toMatchObject({ code: 'OUTCOME_REVIEW_REQUIRED' });
  expect(turns).not.toHaveBeenCalled();
  const ws = await loadWorkspace(root);
  const review = await reviewOutcomes(ws, flow);
  expect(review).toMatchObject({ before: [guard], outcomes: [changed], required: true });
  await expect(validatePlan(ws, plan)).rejects.toMatchObject({ code: 'STALE_PLAN' });
  await input(guard);
  await expect(approveOutcomes(ws, flow, review.revision)).rejects.toMatchObject({ code: 'STALE_PLAN' });
  const body = JSON.parse(await readFile(file(plan), 'utf8'));
  body.items[1].assertion.visible = 'Declined';
  await write(plan, JSON.stringify(body));
  await expect(validatePlan(await loadWorkspace(root), plan)).rejects.toMatchObject({ code: 'STALE_PLAN' });
});

it('requires a separate explicit review before a prose-only author turn and labels its result', async () => {
  const saved = await input('A receipt appears.');
  const generate = vi.fn(() => draft(saved.items, '<span>Receipt</span>'));
  const author = createAgentPlanner(generate);
  await expect(author(saved)).rejects.toMatchObject({ code: 'OUTCOME_REVIEW_REQUIRED' });
  expect(generate).not.toHaveBeenCalled();
  expect(await readdir(root)).toEqual(['twright']);
  const ws = await loadWorkspace(root);
  const review = await reviewOutcomes(ws, flow);
  await approveOutcomes(ws, flow, review.revision);
  const candidate = await author(saved);
  const run = await runPlan(ws, await validatePlan(ws, candidate));
  expect(run.items[1]?.outcome).toEqual({ status: 'unreviewed', expected: null });
}, 30000);

it('rejects a malformed, partial or unsupported guard instead of treating it as prose', async () => {
  for (const value of [
    '\x60{"visible":""}\x60',
    '\x60{"visible":"yes"}',
    '\x60{"visible":"yes","optional":true}\x60',
    '\x60{"check":1}\x60',
  ])
    expect(() => validateOutcomes([value])).toThrow('valid inline JSON');
  expect(() => validateOutcomes([guard, 'Unchecked'])).toThrow('every Expected Outcome');
  const saved = await input(guard);
  await expect(
    createAgentPlanner(({ spec }) => ({
      driver: 'maestro',
      source: 'url: https://example.test\n---\n- launchApp',
      bindings: spec.items.map(({ id }) => ({ id, commands: 1 })),
    }))(saved),
  ).rejects.toThrow('Playwright or e2e');
});

it.each([
  'fabricated',
  'weakened',
  'mismatch',
])('stops %s verification even when the author reports success', async (mode) => {
  const saved = await input(guard);
  const author = vi.fn();
  const verify = vi.fn();
  const planner = createVerifiedPlanner({
    tools: { inspect: 'Observe page' },
    observe: () => ({ text: 'Declined' }),
    author,
    verify,
  });
  author.mockImplementation(({ spec, observations, previous }) => {
    if (!observations.length) return { requests: [{ kind: 'inspect', input: '' }] };
    spec.items[1].assertion.visible = 'Declined';
    const next = draft(spec.items, '<div id="receipt">Declined</div>');
    if (previous) next.bindings[1]!.use = 'pay';
    return next;
  });
  verify.mockImplementation(async ({ plan, planFile }) => {
    if (mode === 'mismatch') return runPlan(await loadWorkspace(root), plan, undefined, '', { planFile });
    return {
      planHash: digest(JSON.stringify(plan)),
      passed: mode === 'fabricated',
      items: saved.items.map(({ id }, i) =>
        mode === 'fabricated'
          ? { id, status: 'passed', evidence: 'looks good' }
          : { id, status: i ? 'skipped' : 'failed', error: 'invalid selector' },
      ),
    };
  });
  await expect(planner(saved)).rejects.toMatchObject({
    code: mode === 'fabricated' ? 'INVALID_EVIDENCE' : 'CHECK_FAILED',
  });
  expect(verify).toHaveBeenCalledOnce();
  expect(author).toHaveBeenCalledTimes(mode === 'weakened' ? 3 : 2);
}, 30000);

it('keeps skipped outcomes separate from a failed setup', async () => {
  await generate(guard + '\n- ' + ledger, '<h1>Approved</h1>', true);
  const check = vi.fn();
  const run = await runSuite({
    root,
    driver: 'playwright',
    withWeb() {
      throw Error('Service unavailable during setup');
    },
    checks: { ledger: check },
  });
  expect(run.passed).toBe(false);
  expect(run.results[0]?.error).toBe('Service unavailable during setup');
  expect(check).not.toHaveBeenCalled();
  const record = JSON.parse(await readFile(file(run.results[0]!.evidenceFile!), 'utf8'));
  expect(record.items.every((item: { status: string }) => item.status === 'skipped')).toBe(true);
}, 30000);

it.each([
  'failed-action',
  'unreviewed',
  'missing',
  'invented',
])('never promotes a prose-only %s result or invites a changed handler body', async (mode) => {
  const saved = await input('Payment is Approved.');
  const ws = await loadWorkspace(root);
  await approveOutcomes(ws, flow, (await reviewOutcomes(ws, flow)).revision);
  const author = vi.fn();
  const verify = vi.fn();
  const planner = createVerifiedPlanner({ tools: { screen: 'Inspect' }, observe: () => ['Declined'], author, verify });
  const unchangedBindings = draft(saved.items, '').bindings;
  author.mockImplementation(({ spec, observations, previous }) => {
    if (!observations.length) return { requests: [{ kind: 'screen', input: '' }] };
    const proposal = draft(spec.items, '<h1>Declined</h1>');
    expect(proposal.bindings).toEqual(unchangedBindings);
    if (mode === 'failed-action' && !previous) {
      proposal.source =
        'export async function pay(){throw Error("selector changed")}\nexport async function accept({page}){if(await page.innerText("h1")!=="Approved")throw Error("wrong result");return "Approved"}\nexport function release(){return "released"}';
    }
    return proposal;
  });
  verify.mockImplementation(async ({ plan, planFile }) => {
    const result = await runPlan(ws, plan, undefined, '', { planFile });
    if (mode === 'missing') delete result.items[1].outcome;
    if (mode === 'invented')
      result.items[1].outcome = { status: 'passed', expected: { visible: 'Declined' }, observed: 'Declined' };
    return result;
  });
  if (mode === 'failed-action')
    await expect(planner(saved)).rejects.toThrow(
      /Automatic repair requires independent outcome checks.*selector changed/,
    );
  else if (mode === 'invented') await expect(planner(saved)).rejects.toMatchObject({ code: 'INVALID_EVIDENCE' });
  else {
    const file = await planner(saved);
    expect(file).toMatch(/\.plan\.json$/);
    expect(saved.log).toHaveBeenCalledWith(expect.stringMatching(/passed without independent checks/));
  }
  expect(author).toHaveBeenCalledTimes(2);
  expect(verify).toHaveBeenCalledOnce();
  expect(verifiedPlans.has(saved)).toBe(false);
}, 30000);

it('rejects a positive label verdict that contradicts its own observed value', async () => {
  const saved = await input(guard);
  const planner = createVerifiedPlanner({
    tools: { screen: 'Inspect' },
    observe: () => ['Declined'],
    author: ({ spec, observations }) =>
      observations.length ? draft(spec.items, '<h1>Declined</h1>') : { requests: [{ kind: 'screen', input: '' }] },
    async verify({ plan }) {
      return {
        planHash: digest(JSON.stringify(plan)),
        passed: true,
        items: plan.items.map(({ id, assertion }) => ({
          id,
          status: 'passed',
          evidence: 'success',
          ...(assertion ? { outcome: { status: 'passed', expected: assertion, observed: 'Declined' } } : {}),
        })),
      };
    },
  });
  await expect(planner(saved)).rejects.toMatchObject({ code: 'INVALID_EVIDENCE' });
  expect(verifiedPlans.has(saved)).toBe(false);
});

it('finishes a private Playwright video and records its path even when the assertion fails', async () => {
  const recordings = new Set<string>();
  for (const status of ['Approved', 'Declined']) {
    const planFile = await generate(guard, '<h1 id="receipt">' + status + '</h1>');
    const ws = await loadWorkspace(root);
    const result = await runPlan(ws, await validatePlan(ws, planFile), undefined, '', { video: true });
    expect(result.passed).toBe(status === 'Approved');
    expect(result.videoFile).toMatch(/\/video\.webm$/);
    const evidence = JSON.parse(await readFile(file(result.evidenceFile), 'utf8'));
    expect(evidence.videoFile).toBe(result.videoFile);
    const content = await readFile(file(result.videoFile!));
    expect(content.subarray(0, 4).toString('hex')).toBe('1a45dfa3');
    expect(content.length).toBeGreaterThan(256);
    recordings.add(result.videoFile!);
  }
  expect(recordings.size).toBe(2);
}, 15000);
