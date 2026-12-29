import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type FlowStep, runFlow, runPlaywrightFlow, type StartFlow } from '../src/index.js';

const flow = 'twright/flows/search.flow.md';
const skill = 'twright/flows/read.skill.md';
const markdown = '---\nname: Search\n---\n## Steps\n1. Read results.\n## Expected Outcome\n- Results appear.\n';
const requests: string[] = [];
let root: string;
let baseURL: string;
let lock: string;

// Only the model is scripted. The web engine, nested skill, browser, request,
// value capture, observations, report and lock all use the production path.
const server = createServer(async (req, res) => {
  if (req.url === '/v1/responses') {
    let data = '';
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    const prompt = body.input.at(-1).content[0].text;
    const observed = prompt.split('<observation ').at(-1).includes('heading "Results"');
    const reply =
      body.text.format.name === 'agent-judgment-2'
        ? { protocolVersion: 'agent-judgment-2', explanation: 'Check heading', verdict: observed ? 'holds' : 'fails' }
        : prompt.includes('Current skill source:')
          ? { values: [{ step: 1, key: 'title', operation: 'capture', source: { role: 'heading', value: 'text' } }] }
          : { calls: [{ step: 1, skill: 'read' }] };
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        output: [
          {
            type: 'message',
            role: 'assistant',
            id: 'msg',
            content: [{ type: 'output_text', text: JSON.stringify(reply), annotations: [] }],
          },
        ],
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    );
    return;
  }
  if (req.url === '/') requests.push(String(req.headers['x-run']));
  res.setHeader('content-type', 'text/html');
  res.end('<h1>Results</h1>');
});

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected local HTTP server');
  baseURL = `http://127.0.0.1:${address.port}`;
  vi.stubEnv('OPENAI_BASE_URL', baseURL + '/v1');
  vi.stubEnv('OPENAI_API_KEY', 'offline');
});

afterAll(async () => {
  vi.unstubAllEnvs();
  server.close();
  await once(server, 'close');
});

beforeEach(async () => {
  requests.length = 0;
  root = await mkdtemp(path.join(tmpdir(), 'twright-lifecycle-'));
  lock = path.join(root, 'twright/locks/e2e/search.flow.md.recordings/plan.json');
  await mkdir(path.join(root, 'twright/flows'), { recursive: true });
  await writeFile(path.join(root, flow), markdown);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('managed web runs', () => {
  beforeEach(async () => {
    await writeFile(
      path.join(root, 'twright/config.yaml'),
      `target:\n  baseUrl: ${baseURL}\nai:\n  defaultModel: gpt-4o\n`,
    );
    await writeFile(
      path.join(root, skill),
      '---\nname: read\n---\n## Steps\n1. Remember the heading.\n## Postconditions\n- A title appears.',
    );
  });

  it('starts before navigation and awaits nested checkpoints, verification and cleanup on heal and strict', async () => {
    for (const mode of ['heal', 'strict'] as const) {
      const steps: FlowStep[] = [];
      const events: string[] = [];
      const result = await runFlow({
        root,
        flow,
        mode,
        async start(input) {
          expect(input.root).toBe(root);
          expect(input.flow).toBe(flow);
          expect(input.baseURL).toBe(baseURL);
          const { context } = input;
          context.on('close', () => events.push('close'));
          await context.setExtraHTTPHeaders({ 'x-run': mode });
          return {
            beforeStep(step) {
              expect(step.page.context()).toBe(context);
              expect(step.flow).toBe(flow);
              steps.push(step);
            },
            async verify({ page }) {
              expect(await page.getByRole('heading').innerText()).toBe('Results');
              events.push('verified');
            },
            async stop() {
              expect(await context.pages()[0]!.title()).toBe('');
              events.push('stopped');
            },
          };
        },
      });
      expect(result).toMatchObject({ passed: true, compilerCalls: mode === 'strict' ? 0 : 2, judgments: 2 });
      expect(
        steps.map(({ source, section, kind, line, index, parentId }) => [source, section, kind, line, index, parentId]),
      ).toEqual([
        [flow, 'steps', 'skill', 5, 1, undefined],
        [skill, 'steps', 'action', 5, 1, `${flow}:5`],
        [skill, 'postconditions', 'check', 7, 1, `${flow}:5`],
        [flow, 'expected outcome', 'check', 7, 1, undefined],
      ]);
      expect(new Set(steps.map((step) => step.id)).size).toBe(4);
      expect(events).toEqual(['verified', 'stopped', 'close']);
    }
    expect(requests).toEqual(['heal', 'strict']);
    const original = await readFile(lock, 'utf8');
    const mismatch = Object.assign(new Error('receipt mismatch'), { verdict: 'FAIL' });
    const stop = vi.fn();
    await expect(
      runFlow({
        root,
        flow,
        mode: 'strict',
        start: () => ({
          verify() {
            throw mismatch;
          },
          stop,
        }),
      }),
    ).rejects.toMatchObject({ cause: { verdict: 'FAIL', message: 'receipt mismatch' } });
    expect(stop).toHaveBeenCalledOnce();
    expect(await readFile(lock, 'utf8')).toBe(original);
  }, 20000);

  it('keeps strict preflight before startup and withholds a lock on verification or cleanup failure', async () => {
    const verify = vi.fn(async () => {
      throw new Error('missing receipt');
    });
    const stop = vi.fn(async () => {
      throw new Error('disconnect failed');
    });
    const start = vi.fn(() => ({ verify, stop }));
    await expect(runFlow({ root, flow, mode: 'strict', start })).rejects.toMatchObject({
      code: 'LOCK_MISSING_IN_STRICT_MODE',
    });
    expect(start).not.toHaveBeenCalled();
    const failed = await runFlow({ root, flow, mode: 'heal', start }).catch((error) => error);
    expect(failed.message).toMatch(/missing receipt.*disconnect failed/);
    expect(failed.cause).toBeInstanceOf(AggregateError);
    expect(await readFile(failed.artifacts.logFile, 'utf8')).toContain('missing receipt');
    await expect(readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(runFlow({ root, flow, mode: 'heal', start: () => ({ verify() {}, stop }) })).rejects.toThrow(
      'disconnect failed',
    );
    expect(stop).toHaveBeenCalledTimes(2);
    await expect(readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 20000);

  it('retains a hook error for the caller while redacting its details in the log and viewer', async () => {
    const secret = 'private-session-for-testing';
    vi.stubEnv('FLOW_KEY', secret);
    await writeFile(path.join(root, flow), markdown.replace('name: Search', 'name: Search\nsecrets: [FLOW_KEY]'));
    const cause = Object.assign(new Error('invalid ' + secret), { verdict: 'INVALID', token: secret });
    const failure = await runFlow({
      root,
      flow,
      mode: 'heal',
      start: () => ({
        verify() {
          throw cause;
        },
        stop() {},
      }),
    }).catch((error) => error);
    expect(failure.cause).toBe(cause);
    expect(failure.message).toContain('[REDACTED:FLOW_KEY]');
    expect(JSON.stringify(failure)).not.toContain(secret);
    for (const file of [failure.artifacts.logFile, failure.artifacts.reportFile]) {
      const contents = await readFile(file, 'utf8');
      expect(contents).not.toContain(secret);
      expect(contents).toContain('[REDACTED:FLOW_KEY]');
    }
    await expect(readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 20000);

  it('stops once after a navigation or nested hook failure and skips verification', async () => {
    const verify = vi.fn();
    const stop = vi.fn();
    const checkpoint = Object.assign(new Error('nested checkpoint'), { verdict: 'INVALID' });
    const denied: StartFlow = async ({ context }) => {
      await context.route('**/*', (route) => route.abort());
      return { verify, stop };
    };
    await expect(runFlow({ root, flow, mode: 'heal', start: denied })).rejects.toThrow();
    expect(stop).toHaveBeenCalledOnce();
    await expect(
      runFlow({
        root,
        flow,
        mode: 'heal',
        start: () => ({
          beforeStep({ source }) {
            if (source === skill) throw checkpoint;
          },
          verify,
          stop,
        }),
      }),
    ).rejects.toMatchObject({ cause: { cause: { verdict: 'INVALID', message: 'nested checkpoint' } } });
    expect(stop).toHaveBeenCalledTimes(2);
    expect(verify).not.toHaveBeenCalled();
    await expect(readFile(lock)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 20000);
});

describe('caller-owned Playwright runs', () => {
  it('uses the caller’s context without leaking hooks or closing pages in parallel runs', async () => {
    const browser = await chromium.launch();
    try {
      await Promise.all(
        ['one', 'two'].map(async (id) => {
          const page = await browser.newPage();
          const log: string[] = [];
          await runPlaywrightFlow({
            root,
            flow,
            baseURL,
            page,
            async start({ context }) {
              expect(context).toBe(page.context());
              await context.setExtraHTTPHeaders({ 'x-run': id });
              return {
                beforeStep({ line, kind }) {
                  log.push(`${kind} ${line}`);
                },
                async verify({ page }) {
                  expect(await page.title()).toBe('');
                  log.push('verify');
                },
                async stop() {
                  await context.setExtraHTTPHeaders({});
                  log.push('stop');
                },
              };
            },
            steps: {
              'Results appear.': async ({ page }) => {
                expect(await page.getByRole('heading').innerText()).toBe('Results');
                log.push('read');
              },
              'Read results.': async ({ page }) => {
                await page.goto(baseURL);
                log.push('open');
              },
            },
          });
          expect(log).toEqual(['action 5', 'open', 'check 7', 'read', 'verify', 'stop']);
          expect(page.isClosed()).toBe(false);
        }),
      );
      expect(requests.sort()).toEqual(['one', 'two']);
    } finally {
      await browser.close();
    }
  }, 20000);

  it('rejects missing, stale and ambiguous bindings and executable front matter before startup', async () => {
    const start = vi.fn();
    const run = vi.fn();
    const options = { root, flow, baseURL, page: { context: vi.fn() }, start };
    const steps = { 'Read results.': run, 'Results appear.': run };
    const invalid: Record<string, typeof run>[] = [
      { 'Read results.': run },
      { 'Results appear.': run },
      { ...steps, 'Outdated action.': run },
    ];
    for (const plan of invalid) {
      await expect(runPlaywrightFlow({ ...options, steps: plan })).rejects.toMatchObject({ code: 'INVALID_BINDING' });
    }
    await writeFile(path.join(root, flow), markdown.replace('Results appear.', 'Read results.'));
    await expect(runPlaywrightFlow({ ...options, steps })).rejects.toThrow('repeated binding');
    await writeFile(path.join(root, flow), markdown.replace('---\nname: Search', '---js\n({name: "Search"})'));
    await expect(runPlaywrightFlow({ ...options, steps })).rejects.toThrow('Executable front matter');
    expect(start).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('fails closed if startup rejects or returns an incomplete JavaScript lifecycle', async () => {
    const run = vi.fn();
    const options = {
      root,
      flow,
      baseURL,
      page: { context: vi.fn() },
      steps: { 'Read results.': run, 'Results appear.': run },
    };
    await expect(
      runPlaywrightFlow({
        ...options,
        start: async () => {
          throw new Error('registration failed');
        },
      }),
    ).rejects.toThrow('registration failed');
    const stop = vi.fn();
    const incomplete = { ...options, start: () => ({ stop }) };
    await expect(Reflect.apply(runPlaywrightFlow, undefined, [incomplete])).rejects.toThrow('verify()');
    expect(stop).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
  });

  it('runs teardown and stops exactly once after a failed outcome, preserving both failures', async () => {
    const log: string[] = [];
    const error = new Error('wrong page');
    const cleanup = new Error('teardown problem');
    await writeFile(
      path.join(root, flow),
      markdown.replace('## Steps', '## Setup\n- Prepare.\n## Steps') + '## Teardown\n- Reset.\n',
    );
    const verify = vi.fn();
    const run = runPlaywrightFlow({
      root,
      flow,
      baseURL,
      page: { context: vi.fn() },
      start: () => ({
        verify,
        stop() {
          log.push('stop');
          throw cleanup;
        },
      }),
      steps: {
        'Prepare.': () => {
          log.push('prepare');
        },
        'Read results.': () => {
          log.push('read');
        },
        'Results appear.': () => {
          throw error;
        },
        'Reset.': () => {
          log.push('reset');
        },
      },
    });
    await expect(run).rejects.toMatchObject({ errors: [error, cleanup] });
    expect(log).toEqual(['prepare', 'read', 'reset', 'stop']);
    expect(verify).not.toHaveBeenCalled();
  });
});
