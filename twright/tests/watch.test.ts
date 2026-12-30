import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import { FlowError } from '../src/model.js';
import { Watch } from '../src/watch.js';

describe('watch', () => {
  it('uses the Softprobe icon in the tab and brand mark', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'twright-watch-icon-'));
    const source = path.join(root, 'flow.md');
    await writeFile(source, 'Flow');
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const watch = new Watch(source, 'Icon test', 'gpt-6-luna');
    try {
      const url = await watch.start();
      await page.goto(url);
      const favicon = await page.locator('link[rel="icon"]').getAttribute('href');
      const mark = await page.locator('.brand img.mark').getAttribute('src');
      expect(favicon).toMatch(/^data:image\/svg\+xml,/);
      expect(mark).toBe(favicon);
      const svg = decodeURIComponent(favicon!.slice('data:image/svg+xml,'.length));
      expect(svg).toContain('aria-label="Softprobe"');
      expect(svg).toContain('M30 13h40c9.326 0 17 7.674 17 17v40');
      expect(await page.locator('.brand').textContent()).toContain('twright');
      expect(svg).toBe((await readFile(new URL('../src/templates/favicon.svg', import.meta.url), 'utf8')).trim());
    } finally {
      await page.close();
      await watch.close();
      await browser.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it('groups skill steps and actions under their authored step and shows status colors', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'twright-watch-group-'));
    const source = path.join(root, 'flow.md');
    await writeFile(source, 'Flow');
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const watch = new Watch(source, 'Grouped test', 'gpt-6-luna');
    try {
      const plan: Parameters<Watch['plan']>[0] = [
        { id: 'flow:1', text: 'Sign in', section: 'steps', kind: 'skill' },
        { id: 'flow:1>skill:1', parentId: 'flow:1', text: 'Enter email', section: 'steps', kind: 'action' },
        { id: 'flow:2', text: 'Results are visible', section: 'expected outcome' },
      ];
      watch.plan(plan, false);
      const url = await watch.start();
      await page.goto(url);
      await watch.waitForViewer();
      await expect.poll(() => page.getByRole('button', { name: 'Start test' }).isDisabled()).toBe(true);
      watch.plan(plan);
      await expect.poll(() => page.getByRole('button', { name: 'Start test' }).isEnabled()).toBe(true);
      await expect.poll(() => page.locator('#plan > li > button.pending').count()).toBe(2);
      expect(await page.locator('#plan > li > ol > li > button.pending').textContent()).toContain('Enter email');
      await watch.boundary('Sign in', 'flow:1', undefined, 'skill');
      await expect.poll(() => page.locator('#plan > li > button.running').textContent()).toContain('Sign in');
      await watch.boundary('Enter email', 'flow:1>skill:1', 'flow:1', 'action');
      watch.action('model: enter email', 'flow:1>skill:1');
      watch.add({ text: 'Enter email', status: 'passed' }, 'flow:1>skill:1');
      watch.add({ text: 'Sign in', status: 'passed', detail: 'Replay succeeded' }, 'flow:1');
      await watch.boundary('Results are visible', 'flow:2', undefined, 'check');
      watch.add({ text: 'Results are visible', status: 'failed', detail: 'Results missing' }, 'flow:2');
      await expect
        .poll(() =>
          page.locator('#plan > li:has(> button.passed) > ol > li:has(> button.passed) .actions').textContent(),
        )
        .toContain('model: enter email');
      await expect.poll(() => page.locator('#plan > li > button.failed').textContent()).toContain('Results missing');
      const passedDetail = page.locator('#plan > li > button.passed .step-detail');
      const failedDetail = page.locator('#plan > li > button.failed .step-detail');
      expect(await passedDetail.textContent()).toBe('Replay succeeded');
      expect(await passedDetail.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(53, 109, 72)');
      expect(await failedDetail.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(161, 67, 55)');
      expect(await page.locator('#count').textContent()).toBe('2 / 2 complete');
      expect(await page.getByText('model: enter email').count()).toBe(1);
    } finally {
      await page.close();
      await watch.close();
      await browser.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it('streams the page, pauses for manual input, and protects Markdown edits', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'twright-watch-'));
    const source = path.join(root, 'flow.md');
    await writeFile(source, 'Original assertion');
    const browser = await chromium.launch({ headless: true });
    const target = await browser.newPage({ viewport: { width: 640, height: 360 } });
    const companion = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    const watch = new Watch(source, 'Local test', 'gpt-6-luna');
    try {
      await target.setContent(
        '<button style="position:absolute;left:100px;top:100px" onclick="this.textContent=\'Clicked\'">Click me</button>',
      );
      watch.plan([
        { id: 'flow:1', text: 'Open reports', section: 'steps' },
        { id: 'flow:2', text: 'Report is visible', section: 'expected outcome' },
      ]);
      const url = await watch.start();
      const withoutSlash = await fetch(url.slice(0, -1), { redirect: 'manual' });
      expect(withoutSlash.status).toBe(308);
      expect(new URL(withoutSlash.headers.get('location')!, url).href).toBe(url);
      await watch.attach(target);
      await companion.goto(url.slice(0, -1));
      await watch.waitForViewer();
      await expect.poll(() => companion.locator('#plan').textContent()).toContain('Check · pendingReport is visible');
      const start = watch.waitForStart();
      await companion.getByRole('button', { name: 'Start test' }).click();
      await start;
      await expect
        .poll(() =>
          companion
            .locator('#video')
            .evaluate((el) => el instanceof HTMLImageElement && el.complete && el.naturalWidth > 0),
        )
        .toBe(true);
      await companion.getByRole('button', { name: 'Pause after step' }).click();
      await expect.poll(() => companion.locator('#status').textContent()).toBe('pause requested');
      const boundary = watch.boundary('Next step');
      await expect.poll(() => companion.locator('#status').textContent()).toBe('paused');
      const targetBox = await target.getByRole('button', { name: 'Click me' }).boundingBox();
      const imageBox = await companion.locator('#video').boundingBox();
      expect(targetBox).not.toBeNull();
      expect(imageBox).not.toBeNull();
      await companion.locator('#video').click({
        position: {
          x: ((targetBox!.x + targetBox!.width / 2) / 640) * imageBox!.width,
          y: ((targetBox!.y + targetBox!.height / 2) / 360) * imageBox!.height,
        },
      });
      await target.getByRole('button', { name: 'Clicked' }).waitFor();
      await companion.getByRole('button', { name: 'Resume' }).click();
      await boundary;
      await companion.getByRole('tab', { name: 'Markdown' }).click();
      await companion.getByRole('textbox', { name: 'Flow Markdown' }).fill('Changed assertion');
      await companion.getByRole('button', { name: 'Save Markdown' }).click();
      await expect.poll(() => readFile(source, 'utf8')).toBe('Changed assertion');
      await writeFile(source, 'External change');
      await companion.getByRole('textbox', { name: 'Flow Markdown' }).fill('Stale edit');
      await companion.getByRole('button', { name: 'Save Markdown' }).click();
      await expect.poll(() => companion.locator('#message').textContent()).toContain('File changed');
      expect(await readFile(source, 'utf8')).toBe('External change');
      await companion.getByRole('button', { name: 'Pause after step' }).click();
      await expect.poll(() => companion.locator('#status').textContent()).toBe('pause requested');
      const stopped = watch.boundary('Another step');
      const rejected = expect(stopped).rejects.toThrow('Run stopped');
      await expect.poll(() => companion.locator('#status').textContent()).toBe('paused');
      await companion.getByRole('button', { name: 'Stop' }).click();
      await rejected;
      expect(watch.signal.aborted).toBe(true);
      let reruns = 0;
      watch.setRerun(async () => {
        reruns++;
        watch.done('passed');
      });
      const reportDir = path.join(root, 'run-1');
      await mkdir(reportDir);
      await writeFile(path.join(reportDir, 'index.html'), 'Old report');
      watch.done('stopped', path.join(reportDir, 'index.html'));
      const reportLink = companion.getByRole('link', { name: 'Open saved report' });
      await expect.poll(() => reportLink.getAttribute('href')).toContain('report/run-1/index.html');
      const oldReport = new URL((await reportLink.getAttribute('href'))!, url).href;
      await expect.poll(() => companion.getByRole('button', { name: 'Run again' }).isEnabled()).toBe(true);
      await companion.getByRole('button', { name: 'Run again' }).click();
      await expect.poll(() => reruns).toBe(1);
      expect(watch.signal.aborted).toBe(false);
      expect(await (await fetch(oldReport)).text()).toBe('Old report');
      watch.setRedactor((text) => text.replaceAll('secret-value', '[REDACTED]'));
      watch.log('Teardown failed: secret-value');
      watch.fail(new FlowError('CONFIG_SECRET_MISSING', 'Missing environment variable EXPLORER_EMAIL'));
      await expect.poll(() => companion.locator('#status').textContent()).toBe('failed');
      await expect
        .poll(() => companion.locator('#message').textContent())
        .toContain('CONFIG_SECRET_MISSING: Missing environment variable EXPLORER_EMAIL');
      await expect.poll(() => companion.locator('#logs').textContent()).toContain('Teardown failed: [REDACTED]');
      expect(await companion.locator('#logs').textContent()).not.toContain('secret-value');
    } finally {
      await companion.close();
      await watch.close();
      await browser.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);
});
