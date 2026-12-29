import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readLocks } from '../src/lock.js';
import { Runner } from '../src/runner.js';
import { loadWorkspace } from '../src/workspace.js';

const dirs: string[] = [];
const servers: http.Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'uwright-'));
  dirs.push(root);
  await mkdir(path.join(root, 'flows'));
  let label = 'Continue';
  let outcome = 'Done';
  let html: string | undefined;
  const server = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(html ?? `<button onclick="document.body.innerHTML='<h1>${outcome}</h1>'">${label}</button>`);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('address');
  await writeFile(
    path.join(root, 'uwright.config.yaml'),
    `version: '2'\ntarget:\n  baseUrl: http://127.0.0.1:${address.port}\nexecution:\n  defaultTimeoutMs: 800\n`,
  );
  await writeFile(
    path.join(root, 'flows', 'test.flow.md'),
    `---\nname: Test\n---\n## Steps\n1. Open the home page.\n2. Click Continue.\n## Expected Outcome\n- Done is visible.\n`,
  );
  return {
    root,
    setLabel: (s: string) => (label = s),
    setOutcome: (s: string) => (outcome = s),
    setHtml: (s: string) => (html = s),
  };
}

function fake(prompt: string, kind: string): Promise<unknown> {
  if (kind === 'compiler' && prompt.startsWith('Bind'))
    return Promise.resolve({
      steps: [
        { kind: 'actions', text: '', actions: [] },
        { kind: 'actions', text: '', actions: [] },
      ],
      setup: [],
      teardown: [],
    });
  if (kind === 'compiler') return Promise.resolve({ assertions: [{ kind: 'visible_text', value: 'Done' }] });
  if (prompt.includes('Open the home page') && prompt.includes('Current page:'))
    return Promise.resolve({ decision: 'action', action: { kind: 'open', url: '/' } });
  if (prompt.includes('Click Continue')) {
    if (prompt.includes('button "Continue"'))
      return Promise.resolve({
        decision: 'action',
        action: { kind: 'click', locator: { role: 'button', name: 'Continue' } },
      });
    if (prompt.includes('button "Next"'))
      return Promise.resolve({
        decision: 'action',
        action: { kind: 'click', locator: { role: 'button', name: 'Next' } },
      });
  }
  return Promise.resolve({ decision: 'done' });
}
// The fake explorer detects navigation completion by URL state supplied in a wrapper.
describe('workspace and replay', () => {
  it('validates required outcomes with a source path', async () => {
    const { root } = await setup();
    await writeFile(path.join(root, 'flows', 'test.flow.md'), '---\nname: Test\n---\n## Steps\n1. Click.\n');
    await expect(loadWorkspace(root)).rejects.toThrow(/expected outcome/);
  });
  it('strictly replays locks without a model and detects source drift', async () => {
    const { root } = await setup();
    const ws = await loadWorkspace(root);
    const doc = ws.flows[0]!;
    const { hashes, commitLocks } = await import('../src/lock.js');
    await commitLocks(
      ws,
      new Map([
        [
          doc,
          {
            version: 1,
            source: doc.path,
            ...hashes(ws, doc),
            setup: [],
            teardown: [],
            steps: [
              { kind: 'actions', text: 'Open', actions: [{ kind: 'open', url: '/' }] },
              {
                kind: 'actions',
                text: 'Click',
                actions: [{ kind: 'click', locator: { role: 'button', name: 'Continue' } }],
              },
            ],
            outcomes: [{ kind: 'visible_text', value: 'Done' }],
          },
        ],
      ]),
      {},
    );
    expect((await new Runner(ws, 'strict').run(doc)).modelCalls).toBe(0);
    await writeFile(doc.path, doc.source.replace('Continue', 'Next'));
    const changed = await loadWorkspace(root);
    await expect(new Runner(changed, 'strict').run(changed.flows[0]!)).rejects.toMatchObject({
      code: 'LOCK_DRIFT_DETECTED',
      exitCode: 3,
    });
  });
  it('does not commit locks when outcomes fail', async () => {
    const { root } = await setup();
    const ws = await loadWorkspace(root);
    const doc = ws.flows[0]!;
    let navigation = 0;
    const model = async (prompt: string, kind: 'compiler' | 'explorer' | 'judge') => {
      if (kind === 'explorer' && prompt.includes('Open the home page')) {
        navigation++;
        return navigation === 1 ? { decision: 'action', action: { kind: 'open', url: '/' } } : { decision: 'done' };
      }
      if (kind === 'compiler' && prompt.startsWith('Compile'))
        return { assertions: [{ kind: 'visible_text', value: 'Never appears' }] };
      return fake(prompt, kind);
    };
    await expect(new Runner(ws, 'record', model).run(doc)).rejects.toMatchObject({ code: 'EXPECTED_OUTCOME_FAILED' });
    expect(await readLocks(ws)).toEqual({});
  });
  it('heals a stale action and replays the healed lock without model calls', async () => {
    const { root, setLabel } = await setup();
    const ws = await loadWorkspace(root);
    const doc = ws.flows[0]!;
    const { hashes, commitLocks } = await import('../src/lock.js');
    await commitLocks(
      ws,
      new Map([
        [
          doc,
          {
            version: 1,
            source: doc.path,
            ...hashes(ws, doc),
            setup: [],
            teardown: [],
            steps: [
              { kind: 'actions', text: 'Open', actions: [{ kind: 'open', url: '/' }] },
              {
                kind: 'actions',
                text: 'Click the button',
                actions: [{ kind: 'click', locator: { role: 'button', name: 'Continue' } }],
              },
            ],
            outcomes: [{ kind: 'visible_text', value: 'Done' }],
          },
        ],
      ]),
      {},
    );
    setLabel('Next');
    await expect(new Runner(ws, 'strict').run(doc)).rejects.toMatchObject({ code: 'CACHE_STALE' });
    let called = 0;
    const model = async (_prompt: string, kind: 'compiler' | 'explorer' | 'judge') => {
      expect(kind).toBe('explorer');
      called++;
      return called === 1
        ? { decision: 'action', action: { kind: 'click', locator: { role: 'button', name: 'Next' } } }
        : { decision: 'done' };
    };
    await new Runner(ws, 'heal', model).run(doc);
    expect(called).toBe(2);
    expect((await new Runner(ws, 'strict').run(doc)).modelCalls).toBe(0);
  });
  it('reports a missing accessible locator as stale', async () => {
    const { root } = await setup();
    const ws = await loadWorkspace(root);
    const doc = ws.flows[0]!;
    const { hashes, commitLocks } = await import('../src/lock.js');
    await commitLocks(
      ws,
      new Map([
        [
          doc,
          {
            version: 1,
            source: doc.path,
            ...hashes(ws, doc),
            setup: [],
            teardown: [],
            steps: [
              { kind: 'actions', text: 'Open', actions: [{ kind: 'open', url: '/' }] },
              {
                kind: 'actions',
                text: 'Click',
                actions: [{ kind: 'click', locator: { role: 'button', name: 'missing' } }],
              },
            ],
            outcomes: [{ kind: 'visible_text', value: 'Done' }],
          },
        ],
      ]),
      {},
    );
    await expect(new Runner(ws, 'strict').run(doc)).rejects.toMatchObject({ code: 'CACHE_STALE' });
  });

  it('heals one shared skill and reuses it in three strict flows', async () => {
    const { root, setLabel } = await setup();
    await mkdir(path.join(root, 'flows', 'skills'));
    const skillPath = path.join(root, 'flows', 'skills', 'shared.skill.md');
    await writeFile(
      skillPath,
      '---\nname: shared\ndescription: Shared button action\n---\n## Steps\n1. Click Continue.\n## Postconditions\n- Done is visible.\n',
    );
    for (let i = 1; i <= 3; i++)
      await writeFile(
        path.join(root, 'flows', `flow${i}.flow.md`),
        `---\nname: Flow ${i}\n---\n## Steps\n1. Open page.\n2. Use shared.\n## Expected Outcome\n- Done is visible.\n`,
      );
    const ws = await loadWorkspace(root);
    const skill = ws.skills[0]!;
    const { hashes, commitLocks } = await import('../src/lock.js');
    const updates = new Map();
    updates.set(skill, {
      version: 1,
      source: skill.path,
      ...hashes(ws, skill),
      setup: [],
      teardown: [],
      steps: [
        {
          kind: 'actions',
          text: 'Click button',
          actions: [{ kind: 'click', locator: { role: 'button', name: 'Continue' } }],
        },
      ],
      outcomes: [{ kind: 'visible_text', value: 'Done' }],
    });
    for (const flow of ws.flows.filter((f) => f.frontmatter.name?.startsWith('Flow ')))
      updates.set(flow, {
        version: 1,
        source: flow.path,
        ...hashes(ws, flow),
        setup: [],
        teardown: [],
        steps: [
          { kind: 'actions', text: 'Open', actions: [{ kind: 'open', url: '/' }] },
          { kind: 'skill', text: 'Use shared', name: 'shared', inputs: {} },
        ],
        outcomes: [{ kind: 'visible_text', value: 'Done' }],
      });
    await commitLocks(ws, updates, {});
    setLabel('Next');
    let calls = 0;
    const model = async () =>
      ++calls === 1
        ? { decision: 'action', action: { kind: 'click', locator: { role: 'button', name: 'Next' } } }
        : { decision: 'done' };
    const flows = ws.flows.filter((f) => f.frontmatter.name?.startsWith('Flow '));
    await new Runner(ws, 'heal', model).run(flows[0]!);
    expect(calls).toBe(2);
    for (const flow of flows.slice(1)) expect((await new Runner(ws, 'strict').run(flow)).modelCalls).toBe(0);
  });
  it('reports teardown failure without failing a successful flow', async () => {
    const { root } = await setup();
    const ws = await loadWorkspace(root);
    const doc = ws.flows[0]!;
    const { hashes, commitLocks } = await import('../src/lock.js');
    await commitLocks(
      ws,
      new Map([
        [
          doc,
          {
            version: 1,
            source: doc.path,
            ...hashes(ws, doc),
            setup: [],
            teardown: [
              {
                kind: 'actions',
                text: 'Cleanup',
                actions: [{ kind: 'click', locator: { role: 'button', name: 'Missing' } }],
              },
            ],
            steps: [
              { kind: 'actions', text: 'Open', actions: [{ kind: 'open', url: '/' }] },
              {
                kind: 'actions',
                text: 'Click',
                actions: [{ kind: 'click', locator: { role: 'button', name: 'Continue' } }],
              },
            ],
            outcomes: [{ kind: 'visible_text', value: 'Done' }],
          },
        ],
      ]),
      {},
    );
    expect((await new Runner(ws, 'strict').run(doc)).passed).toBe(true);
  });

  it('redacts declared secret values from model prompts and committed locks', async () => {
    const { root } = await setup();
    const secret = 'private-secret-8abf09';
    process.env.UWRIGHT_TEST_SECRET = secret;
    try {
      await writeFile(
        path.join(root, 'flows', 'CONTEXT.md'),
        `---\nsecrets: [UWRIGHT_TEST_SECRET]\n---\n## Test data\n- ${secret}\n`,
      );
      const ws = await loadWorkspace(root);
      let opened = false;
      const model = async (prompt: string, kind: 'compiler' | 'explorer' | 'judge') => {
        expect(prompt).not.toContain(secret);
        if (kind === 'compiler' && prompt.startsWith('Bind'))
          return {
            steps: [
              { kind: 'actions', text: '', actions: [] },
              { kind: 'actions', text: '', actions: [] },
            ],
            setup: [],
            teardown: [],
          };
        if (kind === 'compiler') return { assertions: [{ kind: 'visible_text', value: 'Done' }] };
        if (prompt.includes('Goal: Open the home page.')) {
          if (!opened) {
            opened = true;
            return { decision: 'action', action: { kind: 'open', url: '/' } };
          }
          return { decision: 'done' };
        }
        if (prompt.includes('button "Continue"'))
          return { decision: 'action', action: { kind: 'click', locator: { role: 'button', name: 'Continue' } } };
        return { decision: 'done' };
      };
      await new Runner(ws, 'record', model).run(ws.flows[0]!);
      expect(JSON.stringify(await readLocks(ws))).not.toContain(secret);
    } finally {
      delete process.env.UWRIGHT_TEST_SECRET;
    }
  });

  it('uses an adjacent label to select an unnamed combobox', async () => {
    const { root } = await setup();
    const ws = await loadWorkspace(root);
    const { WebDriver } = await import('../src/driver.js');
    const driver = new WebDriver(ws.config, path.join(root, 'trace.zip'));
    try {
      await driver.start();
      await driver.page.setContent(
        '<div><label>Departure Airport</label><select><option value="">Select</option><option value="LHR">London Heathrow (LHR)</option></select></div>',
      );
      await driver.action(
        {
          kind: 'select',
          locator: { role: 'combobox', name: 'Departure Airport' },
          valueSource: { type: 'literal', value: 'London Heathrow (LHR)' },
        },
        'London Heathrow (LHR)',
      );
      expect(await driver.page.locator('select').inputValue()).toBe('LHR');
    } finally {
      await driver.stop();
    }
  });
  it('waits for a result that arrives after the action completes', async () => {
    const { root } = await setup();
    const ws = await loadWorkspace(root);
    const { WebDriver } = await import('../src/driver.js');
    const driver = new WebDriver(ws.config, path.join(root, 'trace.zip'));
    try {
      await driver.start();
      await driver.page.setContent('<main></main>');
      await driver.page.evaluate(() => {
        setTimeout(() => {
          document.querySelector('main')!.innerHTML = '<button>Select →</button>';
        }, 250);
      });
      expect(
        await driver.assertion({
          kind: 'locator_state',
          locator: { role: 'button', name: 'Select →', nth: 0 },
          state: 'visible',
        }),
      ).toBe(true);
    } finally {
      await driver.stop();
    }
  });

  it('records and replays when binding includes unused actions, the model returns null, and the page changes after a callback', async () => {
    const fixture = await setup();
    fixture.setHtml(
      `<main>Processing sign-in</main><script>setTimeout(()=>{const b=document.createElement("button");b.textContent="Continue";b.onclick=()=>{document.body.textContent="Done"};document.querySelector("main").replaceChildren(b)},400)</script>`,
    );
    const ws = await loadWorkspace(fixture.root);
    const flow = ws.flows[0]!;
    let openDone = false;
    let blocked = false;
    let clicked = false;
    let outcomeAttempts = 0;
    const model = async (prompt: string, kind: 'compiler' | 'explorer' | 'judge') => {
      if (kind === 'compiler' && prompt.startsWith('Bind'))
        return {
          steps: [
            { kind: 'actions', text: '', actions: [{ unexpected: 'discard me' }] },
            { kind: 'actions', text: '', actions: [{ kind: 'unknown' }] },
          ],
        };
      if (kind === 'compiler') {
        if (outcomeAttempts++ === 0)
          return { assertions: [{ kind: 'locator_state', locator: { role: 'button' }, state: 'visible' }] };
        return { assertions: [{ kind: 'visible_text', value: 'Done' }] };
      }
      if (prompt.includes('Goal: Open the home page.')) {
        if (!openDone) {
          openDone = true;
          return { decision: 'action', action: { kind: 'open', url: '/' } };
        }
        return { decision: 'done', action: null, reason: null };
      }
      if (!blocked) {
        blocked = true;
        return { decision: 'blocked', action: null, reason: 'Page is processing' };
      }
      if (!clicked) {
        clicked = true;
        return { decision: 'action', action: { kind: 'click', locator: { role: 'button', name: 'Continue' } } };
      }
      return { decision: 'done', action: null, reason: null };
    };
    expect((await new Runner(ws, 'record', model).run(flow)).passed).toBe(true);
    expect(outcomeAttempts).toBe(2);
    expect((await new Runner(ws, 'strict').run(flow)).modelCalls).toBe(0);
  });
});
