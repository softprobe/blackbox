import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { expect, it, onTestFinished } from 'vitest';
import { createSuiteAuthor, watchAgentPlan, watchSuite } from '../src/index.js';
import { reviewOutcomes } from '../src/outcome-review.js';
import { loadWorkspace } from '../src/workspace.js';

const flow = 'twright/flows/receipt.flow.md';
const source =
  '---\nname: Payment\n---\n## Steps\n1. Pay.\n## Expected Outcome\n- Receipt visible. `{"visible":"Approved","selector":"h1"}`\n';

async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), 'twright-outcome-watch-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'twright/flows'), { recursive: true });
  await writeFile(path.join(root, 'twright/config.yaml'), 'target: {baseUrl: https://example.test}');
  await writeFile(path.join(root, flow), source);
  return root;
}

it('shows the observed screen when a handler waves through a failed outcome, and reviews edits separately', async () => {
  const root = await workspace();
  let calls = 0;
  const author = createSuiteAuthor(({ spec }) => {
    calls++;
    return {
      driver: 'playwright',
      source: `export async function open({page}){await page.setContent("<h1>Declined</h1>");return "Loaded"}
        export function check(){return "passed"}`,
      bindings: [
        { id: spec.items[0]!.id, use: 'open' },
        { id: spec.items[1]!.id, use: 'check' },
      ],
    };
  });
  const session = await watchSuite({ root, driver: 'playwright', authors: { test: author } });
  onTestFinished(() => session.close());
  const browser = await chromium.launch();
  onTestFinished(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const byId = (id: string) => page.locator('#' + id);
  const click = (id: string) => byId(id).click();
  await page.goto(session.url);
  await byId('source:not([readonly])').waitFor();
  await click('generate');
  await click('run-case');
  await click('dialog-action');
  await byId('suite-progress').filter({ hasText: 'Case failed' }).waitFor({ timeout: 30000 });
  const panel = byId('outcome-failure');
  await panel.waitFor();
  expect(await panel.textContent()).toMatch(/Step 2 failed.*ExpectedApproved in h1ObservedDeclined/);
  expect(await panel.textContent()).not.toContain('"selector"');
  expect(await byId('plan').locator('.step.failed .step-text').textContent()).toBe('Receipt visible.');
  expect(await byId('progress').evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(179, 67, 48)');
  const file = (await byId('report').innerText()).split('Evidence · ')[1]!;
  const result = JSON.parse(await readFile(path.join(root, file), 'utf8'));
  expect(result.passed).toBe(false);
  await click('edit');
  const draft = source.replace('h1', 'h2');
  const disk = () => readFile(path.join(root, flow), 'utf8');
  const propose = async () => {
    await byId('source').fill(draft);
    await click('save');
    await byId('outcome-review').waitFor();
    const diff = await byId('outcome-criteria').innerText();
    expect(diff).toContain('"selector":"h1"');
    expect(diff).toContain('"selector":"h2"');
    expect(await disk()).toBe(source);
    expect(calls).toBe(1);
  };
  await propose();
  await click('outcome-edit');
  expect(await byId('source').inputValue()).toBe(draft);
  await propose();
  await click('outcome-discard');
  await expect.poll(() => byId('source').inputValue()).toBe(source);
  await propose();
  await click('outcome-approve');
  await expect.poll(disk).toBe(draft);
  await byId('generate:enabled').waitFor();
  expect(await byId('run-case').isDisabled()).toBe(true);
  expect(await panel.isVisible()).toBe(false);
  expect(await byId('suite-progress').isVisible()).toBe(false);
  expect(calls).toBe(1);
  expect((await reviewOutcomes(await loadWorkspace(root), flow)).required).toBe(false);
}, 60000);

it('requires a one-use approval for the exact saved draft before invoking a single-file author', async () => {
  const root = await workspace();
  const calls: string[] = [];
  const session = await watchAgentPlan({
    root,
    flow,
    onSave(input) {
      calls.push(input.content);
    },
  });
  onTestFinished(() => session.close());
  const { revision } = await (await fetch(session.url + 'source')).json();
  const edited = source.replace('Receipt visible.', 'Receipt approved.');
  const save = (content: string, approval?: string) =>
    fetch(session.url + 'command', {
      method: 'POST',
      headers: { origin: new URL(session.url).origin },
      body: JSON.stringify({ type: 'save', revision, content, approval }),
    });
  const prompt = async () => {
    const response = await save(edited);
    expect(response.status).toBe(409);
    const { review } = await response.json();
    expect(review.before[0]).toContain('Receipt visible.');
    expect(review.after[0]).toContain('Receipt approved.');
    return review.approval;
  };
  const stale = await prompt();
  expect((await save(edited + '\n', stale)).status).toBe(409);
  expect((await save(edited, stale)).status).toBe(409);
  expect(await readFile(path.join(root, flow), 'utf8')).toBe(source);
  expect(calls).toEqual([]);
  const approval = await prompt();
  expect((await save(edited, approval)).status).toBe(200);
  expect((await save(edited, approval)).status).toBe(409);
  expect(calls).toEqual([edited]);
  expect(await readFile(path.join(root, flow), 'utf8')).toBe(edited);
});

it('keeps a named verifier failure readable alongside its exact source', async () => {
  const root = await workspace();
  const check = '`{"check":"ledger","args":{"amount":35}}`';
  await writeFile(
    path.join(root, flow),
    source.replace('Receipt visible. `{"visible":"Approved","selector":"h1"}`', 'One $35 receipt. ' + check),
  );
  const session = await watchSuite({
    root,
    driver: 'playwright',
    authors: {
      test: createSuiteAuthor(({ spec }) => ({
        driver: 'playwright',
        source: 'export function action(){return "passed"}',
        bindings: spec.items.map(({ id }) => ({ id, use: 'action' })),
      })),
    },
    checks: {
      ledger() {
        throw new Error('Expected one receipt. Observed no transactions.');
      },
    },
  });
  onTestFinished(() => session.close());
  const browser = await chromium.launch();
  onTestFinished(() => browser.close());
  const page = await browser.newPage();
  await page.goto(session.url);
  await page.locator('#source:not([readonly])').waitFor();
  expect(await page.locator('#source').inputValue()).toContain(check);
  for (const id of ['generate', 'run-case', 'dialog-action']) await page.locator('#' + id).click();
  await page.locator('#suite-progress').filter({ hasText: 'Case failed' }).waitFor();
  expect(await page.locator('#outcome-failure').textContent()).toBe(
    'Step 2 failed · ledgerExpectedOne $35 receipt.Observedno transactions.',
  );
  expect(await page.locator('#plan .step.failed .step-text').textContent()).toBe('One $35 receipt.');
  expect(await page.locator('#plan .step.failed .step-detail').textContent()).toContain(
    'Expected one receipt. Observed no transactions.',
  );
}, 45000);

it('reviews plain-language checks, retains findings and distinguishes missing evidence from a mismatch', async () => {
  const root = await workspace();
  const plain =
    '---\nname: Confirm a payment\n---\n## Setup\n- I have a pending order.\n## Steps\n1. Pay by card.\n## Expected Outcome\n- I see an approval.\n- The order records one payment.\n';
  await writeFile(path.join(root, flow), plain);
  const verifierHash = 'a'.repeat(64);
  let available = true;
  let calls = 0;
  const author = Object.assign(
    createSuiteAuthor(({ spec }) => {
      calls++;
      return {
        driver: 'playwright',
        source: 'export async function act({page}){await page.setContent("<h1>Approved</h1>");return "OK"}',
        bindings: spec.items.map(({ id }) => ({ id, use: 'act' })),
      };
    }),
    {
      propose: () => ({
        verifierHash,
        checks: [
          {
            id: 'heading',
            outcomes: [1],
            description: 'Read the confirmation heading.',
            assertion: { visible: 'Approved', selector: 'h1' },
          },
          {
            id: 'payment',
            outcomes: [2],
            description: 'Count the matching transactions.',
            assertion: { check: 'ledger', args: { count: 1 } },
          },
        ],
      }),
    },
  );
  const session = await watchSuite({
    root,
    driver: 'playwright',
    authors: { example: author },
    verifierHash,
    checks: {
      ledger: () =>
        available
          ? { observed: 'One successful payment.', findings: ['The confirmation omits a reference.'] }
          : { inconclusive: 'Missing ledger snapshot.' },
    },
  });
  onTestFinished(() => session.close());
  const browser = await chromium.launch();
  onTestFinished(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6500);
  const byId = (id: string) => page.locator('#' + id);
  const click = (id: string) => byId(id).click();
  await page.goto(session.url);
  await byId('source:not([readonly])').waitFor();
  expect(await byId('source').inputValue()).toBe(plain);
  await click('propose');
  await byId('outcome-review').waitFor();
  expect(await byId('outcome-criteria').innerText()).toContain('Count the matching transactions.');
  await click('outcome-edit');
  expect(await byId('generate').isDisabled()).toBe(true);
  expect((await reviewOutcomes(await loadWorkspace(root), flow)).required).toBe(true);
  await click('checks');
  await click('outcome-approve');
  await byId('generate:enabled').waitFor();
  expect(calls).toBe(0);
  await click('generate');
  await byId('run-case:enabled').waitFor();
  expect(await byId('plan').innerText()).toContain('I see an approval.');
  const how = byId('plan').locator('details.proof').first();
  await how.locator('summary').click();
  expect(await how.innerText()).toContain('Read the confirmation heading.');
  const run = async (status: string) => {
    await click('run-case');
    await click('dialog-action');
    await byId('suite-progress')
      .filter({ hasText: 'Case ' + status })
      .waitFor({ timeout: 26000 });
  };
  await run('passed');
  expect(await byId('findings').innerText()).toContain('omits a reference');
  expect(await byId('plan').locator('.step.passed .finding').count()).toBe(1);
  available = false;
  await run('inconclusive');
  expect(await byId('outcome-failure').textContent()).toContain('Missing ledger snapshot.');
  expect(await byId('findings').isVisible()).toBe(false);
  expect(await byId('plan').locator('.step.inconclusive').count()).toBe(1);
  await click('edit');
  const changed = plain.replace('pending order', 'cancelled order');
  await byId('source').fill(changed);
  await click('save');
  await byId('status').filter({ hasText: 'Checks outdated' }).waitFor();
  expect(await readFile(path.join(root, flow), 'utf8')).toBe(changed);
  await click('checks');
  await byId('outcome-review').waitFor();
  expect(await byId('outcome-approve').isHidden()).toBe(true);
  const diff = await byId('outcome-criteria').innerText();
  expect(diff).toContain('pending order');
  expect(diff).toContain('cancelled order');
  await click('outcome-edit');
  expect(calls).toBe(1);
}, 60000);
