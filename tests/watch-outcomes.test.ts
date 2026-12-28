import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { expect, it, onTestFinished } from 'vitest';
import { createSuiteAuthor, watchAgentPlan, watchSuite } from '../src/index.js';
import { reviewOutcomes } from '../src/outcome-review.js';
import { loadWorkspace } from '../src/workspace.js';

const flow = 'uwright/flows/receipt.flow.md';
const source =
  '---\nname: Payment\n---\n## Steps\n1. Pay.\n## Expected Outcome\n- Receipt visible. `{"visible":"Approved","selector":"h1"}`\n';

async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), 'uwright-outcome-watch-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'uwright/flows'), { recursive: true });
  await writeFile(path.join(root, 'uwright/config.yaml'), 'target: {baseUrl: https://example.test}');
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
