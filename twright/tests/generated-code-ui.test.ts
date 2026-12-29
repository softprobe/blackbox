import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { expect, it, vi } from 'vitest';
import { createPlan } from '../src/agent-plan.js';
import { watchAgentPlan } from '../src/agent-watch.js';
import { Watch } from '../src/watch.js';
import { loadWorkspace } from '../src/workspace.js';
import { approveFixture } from './approved-fixture.js';

it('reviews the actual plan, driver, lifecycle and imports without executing them, and clears stale code', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'twright-review-'));
  const write = (file: string, text: string) => writeFile(path.join(root, file), text);
  const flow = 'twright/flows/status.flow.md';
  const source = '---\nname: Status\n---\n## Steps\n1. Inspect\n## Expected Outcome\n- Ready\n';
  const marker = '<img src=x onerror="window.executed=true">';
  const helper = 'export const expected = "Ready";\n';
  const driver = [
    "import {expected} from './helper.mjs';",
    "throw new Error('Must never import this while reviewing');",
    `// ${marker}`,
    'export function inspectOther() {}',
    'export function start() {',
    '  return { handle(ctx) {',
    '    if (ctx.attempt === 1) return ctx.reply(503);',
    '    return ctx.reply(200);',
    '  } };',
    '}',
    'export async function inspect({ page }) { await page.goto("/"); }',
    'export const check = () => expected;',
    '',
  ].join('\n');
  const browser = await chromium.launch();
  try {
    await mkdir(path.join(root, 'twright/flows'), { recursive: true });
    await write('twright/config.yaml', 'target: {baseUrl: https://example.test}');
    await write(flow, source);
    await approveFixture(root, flow, source);
    await write('helper.mjs', helper);
    await write('status.mjs', driver);
    await write('bindings.json', JSON.stringify([{ use: 'inspect', args: { status: 503, marker } }, { use: 'check' }]));
    const create = async (out: string) =>
      createPlan(await loadWorkspace(root), {
        flow,
        driver: 'playwright',
        module: 'status.mjs',
        bindings: 'bindings.json',
        out,
      });
    const first = await create('status.plan.json');
    const watch = await watchAgentPlan({ root, plan: first.out });
    const page = await browser.newPage();
    try {
      await page.goto(watch.url);
      const generated = page.getByRole('tab', { name: 'Generated Code' });
      await generated.waitFor();
      await page.getByRole('tab', { name: 'Live view' }).press('End');
      const panel = page.getByRole('tabpanel', { name: 'Generated Code' });
      const bindings = panel.getByRole('listitem');
      await expect.poll(() => bindings.count()).toBe(2);
      expect(await bindings.first().textContent()).toContain('status 503');
      expect(await bindings.first().textContent()).toContain('<img');
      await bindings
        .first()
        .getByRole('button', { name: /inspect/ })
        .click();
      const code = page.getByLabel('Source code');
      const match = code.locator('.match');
      expect(await code.textContent()).toBe(driver);
      expect(await match.textContent()).toContain('function inspect(');
      await panel.getByRole('button', { name: /start hook/ }).click();
      expect(await match.textContent()).toContain('function start');
      const find = panel.getByRole('searchbox');
      await find.fill('ctx.reply');
      expect(await match.textContent()).toContain('ctx.reply(503)');
      await find.press('Enter');
      expect(await match.textContent()).toContain('ctx.reply(200)');
      await find.press('Shift+Enter');
      expect(await match.textContent()).toContain('ctx.reply(503)');
      await panel.getByLabel('Source file').selectOption('helper.mjs');
      expect(await code.textContent()).toBe(helper);
      await panel.getByRole('button', { name: 'Plan JSON' }).click();
      expect(JSON.parse((await code.textContent())!)).toEqual(first.plan);
      expect(await panel.locator('img').count()).toBe(0);
      expect(await page.evaluate(() => 'executed' in window)).toBe(false);

      await page.getByRole('tab', { name: 'Markdown' }).click();
      await page.getByLabel('Flow Markdown').fill(source.replace('Inspect', 'Read status'));
      await page.getByRole('button', { name: 'Save Markdown' }).click();
      await expect.poll(() => page.getByRole('button', { name: /Start test/ }).isDisabled()).toBe(true);
      await generated.click();
      expect(await panel.textContent()).not.toContain('Inspect');
      expect(await code.textContent()).toBe('');
      await expect.poll(() => page.locator('#status').textContent()).toBe('Waiting');
      expect(await page.locator('#code-wait').textContent()).toContain('Waiting for a validated plan');
      await expect(watch.loadPlan(first.out)).rejects.toThrow('dependencies changed');
      await expect.poll(() => page.locator('#code-wait').textContent()).toContain('dependencies changed');
      const updated = await create('current.plan.json');
      await watch.loadPlan(updated.out);
      await expect.poll(() => bindings.first().textContent()).toContain('Read status');
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
    } finally {
      await page.close();
      await watch.close();
    }

    const standalone = new Watch(path.join(root, flow), 'Native', 'gpt-6-luna');
    const native = await browser.newPage();
    try {
      await native.goto(await standalone.start());
      await standalone.waitForViewer();
      expect(await native.getByRole('tab').allTextContents()).toEqual([
        expect.stringContaining('Live view'),
        expect.stringContaining('Markdown'),
      ]);
    } finally {
      await native.close();
      await standalone.close();
    }
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it('keeps failed edits and lets the user retry planning without exposing secrets or starting stale code', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'twright-save-'));
  const flow = 'twright/flows/status.flow.md';
  const source =
    '---\nname: Status\nsecrets: [WATCH_SECRET]\n---\n## Steps\n1. Inspect\n## Expected Outcome\n- Ready\n';
  const secret = 'private-watch-value';
  const browser = await chromium.launch();
  vi.stubEnv('WATCH_SECRET', secret);
  try {
    const write = (file: string, text: string) => writeFile(path.join(root, file), text);
    await mkdir(path.join(root, 'twright/flows'), { recursive: true });
    await write(flow, source);
    await write('twright/config.yaml', 'target: {baseUrl: https://example.test}');
    await approveFixture(root, flow, source);
    await write(
      'status.mjs',
      `
      import assert from 'node:assert/strict'
      export async function inspect({ page }) {
        await page.setContent('<button onclick="this.textContent=\\'Ready\\'">Confirm</button>')
        return page.innerText('button')
      }
      export async function confirm({ page }) {
        await page.getByRole('button', { name: 'Confirm' }).click()
        return 'Clicked Confirm'
      }
      export async function check({ page }) {
        const status = await page.innerText('button')
        assert.equal(status, 'Ready')
        return status
      }
    `,
    );
    await write('bindings.json', JSON.stringify([{ use: 'inspect' }, { use: 'check' }]));
    const create = async (out: string) =>
      createPlan(await loadWorkspace(root), {
        flow,
        driver: 'playwright',
        module: 'status.mjs',
        bindings: 'bindings.json',
        out,
      });
    const first = await create('first.plan.json');
    let attempt = 0;
    const pending = Promise.withResolvers<void>();
    const watch = await watchAgentPlan({
      root,
      plan: first.out,
      async onSave({ log }) {
        if (++attempt === 1) {
          log('Planning with ' + secret);
          await pending.promise;
          throw new Error('Planner rejected <input> ' + secret);
        }
        if (attempt === 2) return first.out;
        await write('bindings.json', JSON.stringify([{ use: 'inspect' }, { use: 'confirm' }, { use: 'check' }]));
        return (await create('updated.plan.json')).out;
      },
    });
    try {
      const page = await browser.newPage();
      await page.goto(watch.url);
      const start = page.getByRole('button', { name: /Start test/ });
      const editor = page.getByLabel('Flow Markdown');
      const markdown = page.getByRole('tab', { name: 'Markdown' });
      const save = page.getByRole('button', { name: 'Save Markdown' });
      const generated = page.getByRole('tab', { name: 'Generated Code' });
      const edited = source
        .replace('name: Status', 'name: Updated flow')
        .replace('Inspect', 'Inspect\n2. Click the button');
      await expect.poll(() => start.isEnabled()).toBe(true);
      await markdown.click();
      await editor.fill(edited);
      await save.click();
      await expect.poll(() => page.locator('#logs').textContent()).toContain('Planning with [REDACTED:WATCH_SECRET]');
      expect(await start.isDisabled()).toBe(true);
      expect(await page.locator('#status').textContent()).toBe('Preparing');
      pending.resolve();
      await expect.poll(() => save.isEnabled()).toBe(true);
      const reason = 'Planner rejected <input> [REDACTED:WATCH_SECRET]';
      await expect.poll(() => page.locator('#empty-plan').textContent()).toContain(reason);
      expect(await page.locator('#status').textContent()).toBe('Plan failed');
      expect(await page.locator('h1').textContent()).toBe('Updated flow');
      expect(await page.locator('#logs').textContent()).toContain(reason);
      expect(await page.locator('body').textContent()).not.toContain(secret);
      expect(await readFile(path.join(root, flow), 'utf8')).toBe(edited);
      expect(await editor.inputValue()).toBe(edited);
      await generated.click();
      expect(await page.locator('#code-wait').textContent()).toContain(reason);
      expect(await start.isDisabled()).toBe(true);
      expect((await fetch(watch.url + 'generated')).status).toBe(404);
      const launch = await page.request.post(watch.url + 'command', {
        headers: { origin: new URL(watch.url).origin },
        data: { type: 'start' },
      });
      expect(launch.status()).toBe(409);
      await page.getByRole('tab', { name: 'Live view' }).click();
      expect(await page.locator('#current').textContent()).not.toContain('Ready');
      await markdown.click();
      await save.click();
      await generated.click();
      await expect.poll(() => page.locator('#code-wait').textContent()).toContain('need 3 bindings');
      expect(await start.isDisabled()).toBe(true);
      await markdown.click();
      await editor.fill(edited.replace('the button', 'Confirm').replace('Updated flow', 'Confirm settings'));
      await save.click();
      await expect.poll(() => start.isEnabled()).toBe(true);
      await generated.click();
      await expect.poll(() => page.locator('#code-plan').textContent()).toContain('Click Confirm');
      expect(await page.locator('#status').textContent()).toBe('Ready');
      expect(await page.locator('h1').textContent()).toBe('Confirm settings');
      await start.click();
      await expect.poll(() => page.locator('#status').textContent(), { timeout: 10000 }).toBe('passed');
      expect(await page.locator('#plan .step.passed').count()).toBe(3);
      expect(await page.locator('#plan').textContent()).toContain('Clicked Confirm');
    } finally {
      pending.resolve();
      await watch.close();
    }
  } finally {
    vi.unstubAllEnvs();
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
