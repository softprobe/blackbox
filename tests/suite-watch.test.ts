import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { createSuiteAuthor, type SuiteWatchOptions, watchSuite } from '../src/index.js';
import type { SuiteSession } from '../src/suite-watch.js';

const markdown = '---\nname: Booking\n---\n## Steps\n1. Book a flight.\n## Expected Outcome\n- Confirmed.\n';
const first = 'uwright/flows/orders/booking.flow.md';
const second = 'uwright/flows/orders/booking-copy.flow.md';
type State = { suite: SuiteSession['state']; status: string; ready: boolean; logs: string[] };

async function snapshot(url: string): Promise<State> {
  const response = await fetch(url + 'events');
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let data = '';
  try {
    while (!data.includes('\n\n')) {
      const { value, done } = await reader.read();
      if (done) throw new Error('Watch disconnected');
      data += value;
    }
    return JSON.parse(data.split('\n')[0]!.slice(6));
  } finally {
    await reader.cancel();
  }
}

async function open(options: SuiteWatchOptions = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'uwright-suites-'));
  await mkdir(path.join(root, 'uwright/flows/orders'), { recursive: true });
  await writeFile(path.join(root, 'uwright/config.yaml'), 'target:\n  baseUrl: https://example.test\n');
  const session = await watchSuite({ ...options, root });
  const { url } = session;
  onTestFinished(async () => {
    await session.close();
    await rm(root, { recursive: true, force: true });
  });
  const state = () => snapshot(url);
  const send = async (type: string, params: object = {}, status = 200, origin = new URL(url).origin) => {
    const revision = (await state()).suite.snapshot;
    const response = await fetch(url + 'command', {
      method: 'POST',
      headers: { origin },
      body: JSON.stringify({ type, snapshot: revision, ...params }),
    });
    const data = await response.text();
    expect(response.status, data).toBe(status);
    return data;
  };
  return { session, url, state, send, root };
}

it('creates and forks nested cases without clobbering files, accepting cross-origin commands or losing concurrent edits', async () => {
  const { session, state, send, url, root } = await open();
  expect((await state()).suite.cases).toEqual([]);
  await send('create', { flow: first, content: markdown }, 403, 'https://example.test');
  await send('create', { flow: first, content: markdown });
  await send('create', { flow: first, content: markdown }, 409);
  const source = await fetch(url + 'source').then((r) => r.json());
  expect(source).toMatchObject({ flow: first, content: markdown });
  expect((await state()).ready).toBe(true);
  const before = (await state()).suite.snapshot;
  await send('fork', { flow: first, to: second, revision: source.revision });
  expect((await state()).suite.selected).toBe(second);
  expect((await fetch(url + 'source?flow=' + encodeURIComponent(first))).status).toBe(409);
  await send('select', { flow: first });
  await send('save', { flow: first, content: markdown, revision: source.revision, snapshot: before }, 409);
  await send('save', { flow: first, content: 'bad', revision: source.revision }, 409);
  await send('configure', { driver: 'playwright', author: '', snapshot: before }, 409);
  await send('save', { flow: first, content: markdown + '\n', revision: source.revision });
  await send('save', { flow: first, content: markdown, revision: source.revision }, 409);
  await send('run', { flows: [first, first] }, 409);
  await send('run', { flows: ['../outside'] }, 409);
  await send('start', {}, 409);
  await send('create', { flow: 'uwright/flows/../outside.flow.md', content: markdown }, 409);
  expect(await readFile(path.join(root, first), 'utf8')).toBe(markdown + '\n');
  expect(await readFile(path.join(root, second), 'utf8')).toBe(markdown);
  await session.createCase('uwright/flows/new.flow.md', markdown);
  await writeFile(path.join(root, 'uwright/flows/external.flow.md'), markdown);
  await session.refresh();
  expect((await state()).suite.cases).toHaveLength(4);
});

const guarded = markdown.replace('Confirmed.', 'Confirmed. `{"visible":"Confirmed"}`');

it('keeps reviewed code across author switches and refuses stale or missing implementations', async () => {
  const called: string[] = [];
  const author = (name: string) =>
    createSuiteAuthor(({ driver, spec }) => {
      called.push(name);
      if (driver === 'maestro') throw new Error('Not a web target.');
      return {
        driver,
        source: 'export function action(){return "test"}',
        injection:
          driver === 'e2e'
            ? "import type { Response } from './types.ts'; import { reply } from './reply.ts'; export const policy: Response = reply"
            : undefined,
        bindings: spec.items.map(({ id }) => ({ id, use: 'action', args: {} })),
      };
    });
  const { state, send, url, root, session } = await open({
    driver: 'playwright',
    authors: { first: author('first'), next: author('next') },
  });
  await session.createCase(first, guarded);
  const before = (await state()).suite.snapshot;
  await send('generate', { flow: first });
  const reviewed = () => fetch(url + 'generated').then((r) => r.json());
  const data = await reviewed();
  expect(data.plan.driver).toBe('playwright');
  await send('configure', { driver: 'playwright', author: 'next' });
  expect(await reviewed()).toEqual(data);
  await send('generate', { flow: first, snapshot: before }, 409);
  await writeFile(path.join(root, 'reply.ts'), 'export const reply = 503');
  await send('configure', { driver: 'e2e', author: 'next' });
  expect((await fetch(url + 'generated')).status).toBe(404);
  await send('generate', { flow: first });
  const paired = await reviewed();
  expect(paired.plan.driver).toBe('e2e');
  expect(paired.files.map((f: { path: string }) => f.path)).toContain(paired.plan.injection);
  expect((await state()).suite.cases[0]?.problem).toContain('withWeb');
  expect(paired.files).toContainEqual({ path: 'reply.ts', content: 'export const reply = 503' });
  expect(paired.plan.dependencies).toContainEqual({ source: 'reply.ts', hash: expect.any(String) });
  await writeFile(path.join(root, 'reply.ts'), 'export const reply = 502');
  await session.refresh();
  expect((await state()).suite.cases[0]?.problem).toContain('dependencies changed');
  expect((await fetch(url + 'generated')).status).toBe(404);
  await send('configure', { driver: 'playwright', author: 'first' });
  expect(await reviewed()).toEqual(data);
  await writeFile(path.resolve(root, data.plan.module), 'export function action(){return "unreviewed"}');
  await send('run', { flows: [first], snapshot: before }, 409);
  await send('run', { flows: [first] });
  await expect.poll(async () => (await state()).suite.run?.status).toBe('failed');
  expect((await state()).suite.cases[0]?.message).toContain('changed');
  expect(called).toEqual(['first', 'next']);
});

it('continues after a failure, retains per-case evidence and stops the queue on request', async () => {
  const author = createSuiteAuthor(({ driver, spec }) => {
    if (driver !== 'playwright') throw new Error('Expected Playwright.');
    return {
      driver,
      source: `export async function check({page,flow}) {
      await page.setContent('<h1>Confirmed</h1>');
      if (flow.endsWith('copy.flow.md')) throw new Error('Missing payment');
      return page.locator('h1').innerText();
    }`,
      bindings: spec.items.map(({ id }) => ({ id, use: 'check', args: {} })),
    };
  });
  const { state, root, send, session } = await open({ driver: 'playwright', authors: { test: author } });
  for (const id of [first, second]) {
    await session.createCase(id, guarded);
    await send('generate', { flow: id });
  }
  const flows = [second, first];
  await send('run', { flows });
  await expect.poll(async () => (await state()).suite.busy, { timeout: 30000 }).toBe(false);
  const { suite } = await state();
  expect(suite.run).toEqual({ flows, status: 'failed' });
  expect(suite.cases.map((c) => c.status)).toEqual(['failed', 'passed']);
  for (const item of suite.cases) {
    const result = JSON.parse(await readFile(path.join(root, item.evidenceFile!), 'utf8'));
    expect(result.flow).toBe(item.flow);
    expect(result.passed).toBe(item.flow === first);
  }
  await send('select', { flow: second });
  expect((await state()).logs.join(' ')).toContain('Missing payment');
  await send('run', { flows });
  await send('select', { flow: first }, 409);
  await send('stop');
  await expect.poll(async () => (await state()).suite.run?.status, { timeout: 30000 }).toBe('stopped');
  await send('select', { flow: first });
  expect((await state()).suite.cases.map((c) => c.status)).toEqual(['stopped', 'skipped']);
}, 60000);

it('checks the selected context and target before sharing a spec or publishing a new plan', async () => {
  let calls = 0;
  const make = createSuiteAuthor(({ spec }) => ({
    driver: 'playwright',
    source: 'export function run(){ return "ready" }',
    bindings: spec.items.map(({ id }) => ({ id, use: 'run' })),
  }));
  const { root, send, session, state } = await open({
    driver: 'playwright',
    authors: {
      trusted: async (input) => {
        calls++;
        await writeFile(path.join(input.root, 'uwright/flows/CONTEXT.md'), 'Edited during generation.');
        return make(input);
      },
    },
  });
  await session.createCase(first, guarded);
  await writeFile(path.join(root, 'uwright/flows/CONTEXT.md'), 'New instructions.');
  expect(await send('generate', { flow: first }, 409)).toContain('changed');
  await session.refresh();
  await writeFile(path.join(root, 'uwright/config.yaml'), 'target: {baseUrl: https://other.example}');
  expect(await send('generate', { flow: first }, 409)).toContain('changed');
  expect(calls).toBe(0);
  await session.refresh();
  expect(await send('generate', { flow: first }, 409)).toContain('changed');
  expect(calls).toBe(1);
  const plan = (await state()).suite.cases[0]!.plan!;
  await expect(readFile(path.join(root, plan))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each([
  'edited',
  'removed',
  'added',
])('clears the completed suite summary when a member is %s externally', async (change) => {
  const author = createSuiteAuthor(({ spec }) => ({
    driver: 'playwright',
    source:
      'export async function read({page}) { await page.setContent("<h1>Confirmed</h1>"); return page.innerText("h1") }',
    bindings: spec.items.map(({ id }) => ({ id, use: 'read' })),
  }));
  const { session, root, state, send } = await open({ driver: 'playwright', authors: { A: author, B: author } });
  for (const flow of [first, second]) {
    await session.createCase(flow, guarded);
    await send('generate', { flow });
  }
  await send('run', { flows: [first, second] });
  await expect.poll(async () => (await state()).suite.run?.status, { timeout: 30000 }).toBe('passed');
  await send('configure', { driver: 'playwright', author: 'B' });
  expect((await state()).suite.run?.status).toBe('passed');

  if (change === 'added') await writeFile(path.join(root, 'uwright/flows/new.flow.md'), guarded);
  else if (change === 'removed') await rm(path.join(root, first));
  else await writeFile(path.join(root, first), guarded + '\n');
  await send('select', { flow: second });
  const { suite } = await state();
  expect(suite.run).toBeUndefined();
  expect(suite.cases.find((c) => c.flow === second)?.status).toBe('passed');
}, 60000);

it('requires a fresh comparison when externally edited goals replace the approved ones', async () => {
  const calls: string[] = [];
  const author = createSuiteAuthor(({ spec }) => {
    calls.push(spec.source);
    return {
      driver: 'playwright',
      source: 'export function action(){return "test"}',
      bindings: spec.items.map(({ id }) => ({ id, use: 'action' })),
    };
  });
  const { root, send, session, state, url } = await open({ driver: 'playwright', authors: { test: author } });
  await session.createCase(first, guarded);
  await send('generate', { flow: first });
  const changed = guarded.replace('"Confirmed"', '"Pending"');
  await writeFile(path.join(root, first), changed);
  await session.refresh();
  expect((await state()).suite.cases[0]!.problem).toBeTruthy();
  expect((await fetch(url + 'generated')).status).toBe(404);
  const { review } = JSON.parse(await send('generate', { flow: first }, 409));
  expect(review.before[0]).toContain('"Confirmed"');
  expect(review.after[0]).toContain('"Pending"');
  await send('configure', { driver: 'native', author: 'test' });
  expect((await state()).suite.cases[0]!.problem).toContain('Playwright');
  await send('configure', { driver: 'playwright', author: 'test' });
  await send('generate', { flow: first, approval: review.approval, snapshot: review.snapshot }, 409);
  expect(calls).toEqual([guarded]);
  const active = JSON.parse(await send('generate', { flow: first }, 409)).review;
  await send('generate', { flow: first, approval: active.approval, snapshot: active.snapshot });
  expect(calls).toEqual([guarded, changed]);
});
