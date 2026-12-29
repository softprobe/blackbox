import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { type AgentGenerator, createAgentPlanner, watchAgentPlan } from '../src/index.js';
import { approveFixture } from './approved-fixture.js';

const flow = 'uwright/flows/theme.flow.md';
const content = `---
name: Color scheme
secrets: [THEME_SECRET]
---
## Setup
- Open settings.
## Steps
1. Turn on dark mode.
## Expected Outcome
- Dark mode is on.
## Teardown
- Restore light mode.
`;
const context = 'Import the settings UI from ./settings.mjs. Use the checkbox labeled Dark mode.';
const source = `
import assert from 'node:assert/strict'
import { settings } from './settings.mjs'
export async function open({page}) {
  await page.setContent(settings)
  return page.innerText('label')
}
export async function toggle({page}, {enabled}) {
  const box = page.getByRole('checkbox', {name: 'Dark mode'})
  await box.setChecked(enabled)
  return 'Dark mode ' + await box.isChecked()
}
export async function inspect({page}) {
  const checked = await page.getByRole('checkbox').isChecked()
  assert.equal(checked, true)
  return 'Dark mode confirmed'
}
`;

let root: string;
const write = (file: string, value: string) => writeFile(path.join(root, file), value);
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'uwright-author-'));
  vi.stubEnv('THEME_SECRET', 'secret-for-theme-only');
  await mkdir(path.join(root, 'uwright/flows'), { recursive: true });
  await write(flow, content);
  await write('uwright/config.yaml', 'target: {baseUrl: https://example.test}');
  await approveFixture(root, flow, content);
  await write('uwright/flows/CONTEXT.md', context);
  await write(
    'settings.mjs',
    `
    import { writeFile } from 'node:fs/promises'
    await writeFile(new URL('loaded', import.meta.url), 'yes')
    export const settings = '<label><input type="checkbox">Dark mode</label>'
  `,
  );
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('generates from the current spec, then runs the reviewed module and local import on Start', async () => {
  const generate: AgentGenerator = ({ spec }) => {
    expect(spec.contexts).toEqual([{ path: 'uwright/flows/CONTEXT.md', source: context }]);
    expect(spec.items.map((item) => item.text)).toContain('Enable dark mode.');
    return {
      driver: 'playwright',
      source,
      bindings: [
        { id: spec.items[0]!.id, use: 'open' },
        { id: spec.items[1]!.id, use: 'toggle', args: { enabled: true } },
        { id: spec.items[2]!.id, use: 'inspect' },
        { id: spec.items[3]!.id, use: 'toggle', args: { enabled: false } },
      ],
    };
  };
  const browser = await chromium.launch();
  const watch = await watchAgentPlan({ root, flow, onSave: createAgentPlanner(generate) });
  try {
    const page = await browser.newPage();
    await page.goto(watch.url);
    await page.getByRole('tab', { name: 'Markdown' }).click();
    await page.getByLabel('Flow Markdown').fill(content.replace('Turn on', 'Enable'));
    const save = async () => {
      const response = page.waitForResponse((r) => r.url() === watch.url + 'command');
      await page.getByRole('button', { name: 'Save Markdown' }).click();
      expect((await response).ok()).toBe(true);
      return (await (await fetch(watch.url + 'generated')).json()).plan;
    };
    const first = await save();
    const plan = await save();
    expect(plan.module).toMatch(/^uwright-[a-f0-9-]+\.mjs$/);
    expect(plan.module).not.toBe(first.module);
    expect(await readFile(path.join(root, plan.module), 'utf8')).toBe(source);
    expect(await readdir(root)).not.toContain('loaded');
    await page.getByRole('tab', { name: 'Generated Code' }).click();
    await expect.poll(() => page.locator('#code-plan').textContent()).toContain('Enable dark mode.');
    await page.getByRole('button', { name: /Start test/ }).click();
    await expect.poll(() => page.locator('#status').textContent(), { timeout: 10000 }).toBe('passed');
    expect(await page.locator('#plan .step.passed').count()).toBe(4);
    expect(await page.locator('#plan').textContent()).toContain('Dark mode confirmed');
    expect(await readFile(path.join(root, 'loaded'), 'utf8')).toBe('yes');
  } finally {
    await browser.close();
    await watch.close();
  }
}, 30000);

it('rejects incomplete, reordered, secret-bearing or stale drafts without leaving files', async () => {
  const draft = { driver: 'playwright' as const, source };
  const input = { root, flow, content, items: [], log: vi.fn(), action: vi.fn() };
  const attempt = (generate: AgentGenerator) => createAgentPlanner(generate)(input);
  const bindings = (items: { id: string }[]) => items.map(({ id }) => ({ id, use: 'inspect' }));
  await expect(attempt(vi.fn<AgentGenerator>())).rejects.toThrow('Return a web driver');
  await expect(attempt(() => ({ ...draft, bindings: [] }))).rejects.toThrow('one binding');
  await expect(attempt(({ spec }) => ({ ...draft, bindings: bindings(spec.items.slice(1)) }))).rejects.toThrow(
    'one binding',
  );
  await expect(
    attempt(({ spec }) => ({
      ...draft,
      bindings: bindings(spec.items).fill({ id: spec.items[0]!.id, use: 'inspect' }),
    })),
  ).rejects.toThrow('Markdown order');
  await expect(attempt(({ spec }) => ({ ...draft, bindings: bindings(spec.items).reverse() }))).rejects.toThrow(
    'Markdown order',
  );
  await expect(
    attempt(({ spec }) => ({ ...draft, bindings: bindings(spec.items), source: 'export function other() {}' })),
  ).rejects.toThrow('named handler');
  await expect(
    attempt(({ spec }) => ({ ...draft, bindings: bindings(spec.items), source: source + '// secret-for-theme-only' })),
  ).rejects.toThrow('declared secret');
  await expect(
    attempt(async ({ spec }) => {
      await write('uwright/flows/CONTEXT.md', 'Changed while generating');
      return { ...draft, bindings: bindings(spec.items) };
    }),
  ).rejects.toThrow('dependencies changed');
  await write('uwright/flows/CONTEXT.md', 'secret-for-theme-only');
  const generate = vi.fn();
  await expect(attempt(generate)).rejects.toThrow('project context');
  expect(generate).not.toHaveBeenCalled();
  expect((await readdir(root)).sort()).toEqual(['settings.mjs', 'uwright']);
});
