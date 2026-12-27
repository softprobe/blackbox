import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { createPlan } from '../src/agent-plan.js';
import { watchAgentPlan } from '../src/agent-watch.js';
import { Watch } from '../src/watch.js';
import { loadWorkspace } from '../src/workspace.js';

it('reviews the actual plan, driver, lifecycle and imports without executing them, and clears stale code', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'uwright-review-'));
  const write = (file: string, text: string) => writeFile(path.join(root, file), text);
  const flow = 'uwright/flows/status.flow.md';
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
    await mkdir(path.join(root, 'uwright/flows'), { recursive: true });
    await write('uwright/config.yaml', 'target: {baseUrl: https://example.test}');
    await write(flow, source);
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
