import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import {
  type Browser,
  type BrowserContext,
  chromium,
  firefox,
  type Page,
  type Locator as PWLocator,
  webkit,
} from 'playwright';
import { ensureBrowserInstalled } from './browser-install.js';
import { type Action, type Assertion, type Config, FlowError, type Locator } from './model.js';

class MissingLocatorError extends FlowError {
  constructor(message: string) {
    super('CACHE_STALE', message, 3);
  }
}
export class WebDriver {
  private browser!: Browser;
  private context!: BrowserContext;
  page!: Page;
  constructor(
    private config: Config,
    private tracePath: string,
  ) {}
  async start() {
    await ensureBrowserInstalled(this.config.target.browser);
    this.browser = await { chromium, firefox, webkit }[this.config.target.browser].launch({
      headless: this.config.target.headless,
    });
    this.context = await this.browser.newContext({ viewport: this.config.target.viewport });
    this.context.setDefaultTimeout(this.config.execution.defaultTimeoutMs);
    await this.context.tracing.start({ screenshots: true, snapshots: true, sources: false });
    this.page = await this.context.newPage();
  }
  async stop() {
    if (this.context) {
      await mkdir(path.dirname(this.tracePath), { recursive: true });
      await this.context.tracing.stop({ path: this.tracePath });
      await this.context.close();
    }
    if (this.browser) await this.browser.close();
  }
  async locate(loc: Locator): Promise<PWLocator> {
    const deadline = Date.now() + this.config.execution.defaultTimeoutMs;
    for (;;) {
      try {
        return await this.locateOnce(loc);
      } catch (e) {
        if (!(e instanceof MissingLocatorError) || Date.now() >= deadline) throw e;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
  private async locateOnce(loc: Locator): Promise<PWLocator> {
    const candidates: PWLocator[] = [];
    if (loc.testId) candidates.push(this.page.getByTestId(loc.testId));
    if (loc.parentContext)
      candidates.push(
        this.page
          .getByRole('dialog', { name: loc.parentContext, exact: true })
          .getByRole(loc.role as Parameters<Page['getByRole']>[0], { name: loc.name, exact: true }),
      );
    candidates.push(this.page.getByRole(loc.role as Parameters<Page['getByRole']>[0], { name: loc.name, exact: true }));
    for (const c of candidates) {
      const n = await c.count();
      if (n === 1) return c;
      if (n > 1 && loc.nth !== undefined && loc.nth < n) return c.nth(loc.nth);
      if (n > 1) throw new FlowError('CACHE_STALE', `Ambiguous ${loc.role} ${loc.name}`, 3);
    }
    if (loc.role === 'combobox' && loc.name) {
      const controls = this.page.getByRole('combobox', { name: '', exact: true });
      const matches: PWLocator[] = [];
      for (let i = 0; i < (await controls.count()); i++) {
        const control = controls.nth(i);
        const labels = await control.locator('..').locator(':scope > label').allTextContents();
        if (labels.some((label) => label.trim() === loc.name)) matches.push(control);
      }
      if (matches.length === 1) return matches[0]!;
      if (matches.length > 1) throw new FlowError('CACHE_STALE', `Ambiguous adjacent label ${loc.name}`, 3);
    }
    throw new MissingLocatorError(`Missing ${loc.role} ${loc.name}`);
  }
  async action(action: Action, value?: string) {
    try {
      switch (action.kind) {
        case 'open':
          await this.page.goto(new URL(action.url, this.config.target.baseUrl).href);
          break;
        case 'click':
          await (await this.locate(action.locator)).click();
          break;
        case 'fill':
          await (await this.locate(action.locator)).fill(value ?? '');
          break;
        case 'select': {
          const select = await this.locate(action.locator);
          const chosen = value ?? '';
          const labels = await select.locator('option').allTextContents();
          await select.selectOption(labels.some((x) => x.trim() === chosen) ? { label: chosen } : chosen);
          break;
        }
        case 'upload_file':
          await (await this.locate(action.locator)).setInputFiles(value ?? '');
          break;
        case 'press':
          await this.page.keyboard.press(action.key);
          break;
        case 'scroll':
          await this.page.mouse.wheel(0, action.direction === 'down' ? action.amount : -action.amount);
          break;
      }
    } catch (e) {
      if (e instanceof FlowError) throw e;
      throw new FlowError('CACHE_STALE', `Action ${action.kind} failed: ${String(e)}`, 3);
    }
  }
  async assertion(a: Assertion): Promise<boolean> {
    const deadline = Date.now() + this.config.execution.defaultTimeoutMs;
    do {
      if (await this.assertionOnce(a)) return true;
      if (Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    return false;
  }
  private async assertionOnce(a: Assertion): Promise<boolean> {
    try {
      switch (a.kind) {
        case 'url_contains':
          return this.page.url().includes(a.value);
        case 'visible_text':
          return await this.page.getByText(a.value, { exact: false }).first().isVisible();
        case 'not_visible_text':
          return !(await this.page.getByText(a.value, { exact: false }).first().isVisible());
        case 'locator_state': {
          const loc = await this.locate(a.locator);
          switch (a.state) {
            case 'visible':
              return loc.isVisible();
            case 'hidden':
              return loc.isHidden();
            case 'enabled':
              return loc.isEnabled();
            case 'disabled':
              return loc.isDisabled();
            case 'checked':
              return loc.isChecked();
            case 'visible_and_enabled':
              return (await loc.isVisible()) && (await loc.isEnabled());
          }
        }
        case 'visual_judge_fallback':
          throw new FlowError('JUDGE_REQUIRED', 'Visual judge is not configured', 1);
      }
    } catch (e) {
      if (e instanceof FlowError && e.code === 'JUDGE_REQUIRED') throw e;
      return false;
    }
  }
  async observe() {
    return await this.page.locator('body').ariaSnapshot();
  }
  async waitForChange(previous: string): Promise<boolean> {
    const deadline = Date.now() + this.config.execution.defaultTimeoutMs;
    do {
      try {
        if ((await this.observe()) !== previous) return true;
      } catch {
        /* A navigation can temporarily detach the body. */
      }
      if (Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200));
    } while (Date.now() < deadline);
    return false;
  }
}
