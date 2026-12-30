import { expect, it } from 'vitest';
import { candidate, explore, observation, sameBuild, validateProbe, verifyPair } from '../src/github-qa.js';

const sha = 'a'.repeat(40);
const pull = { number: 42, draft: false, state: 'open', head: { sha, repo: { full_name: 'shop/app' } }, base: { sha } };
const good = {
  verdict: 'mismatch',
  session: 'one',
  trace: '1'.repeat(64),
  facts: { status: 200, modal: 'Failure' },
  deliveries: [{ traceId: 'a'.repeat(32), selected: 'a'.repeat(64), delivered: 'a'.repeat(64) }],
};
it('coalesces PR heads, ignoring forks, drafts and closed PRs', () => {
  const seen = new Set<string>();
  expect(candidate('shop/app', pull, seen)).toBe(true);
  seen.add('42/' + sha);
  expect(candidate('shop/app', pull, seen)).toBe(false);
  expect(candidate('shop/app', { ...pull, head: { ...pull.head, sha: 'b'.repeat(40) } }, seen)).toBe(true);
  for (const p of [
    { ...pull, draft: true },
    { ...pull, state: 'closed' },
  ])
    expect(candidate('shop/app', p, new Set())).toBe(false);
  expect(candidate('other/app', pull, new Set())).toBe(false);
});
it('does not claim a different deployed source tree was tested', () => {
  expect(sameBuild(['app'], [{ path: 'app', sha }], [{ path: 'app', sha }])).toBe(true);
  expect(sameBuild(['app'], [{ path: 'app', sha }], [{ path: 'app', sha: 'b'.repeat(40) }])).toBe(false);
  expect(sameBuild(['app'], [], [])).toBe(false);
});
it('requires two independent matching observations and verified receipts', () => {
  const first = observation.parse(good);
  const second = observation.parse({
    ...good,
    session: 'two',
    trace: '2'.repeat(64),
    deliveries: [{ ...good.deliveries[0], traceId: 'b'.repeat(32) }],
  });
  expect(verifyPair(first, second)).toBe(true);
  for (const change of [
    { session: first.session },
    { verdict: 'matched' as const },
    { trace: first.trace },
    { deliveries: first.deliveries },
    { facts: { status: 500 } },
  ])
    expect(verifyPair(first, { ...second, ...change })).toBe(false);
  expect(() =>
    observation.parse({ ...good, deliveries: [{ ...good.deliveries[0], delivered: 'e'.repeat(64) }] }),
  ).toThrow();
  expect(() => observation.parse({ ...good, deliveries: [] })).toThrow();
});
const config = {
  repository: 'shop/app',
  revision: sha,
  roots: ['app'],
  source: ['app/index.js'],
  command: ['secret-driver'],
  guide: 'Order lookup',
};
const test = {
  markdown:
    '---\nname: Retry a booking\n---\n\n## Steps\n1. Try a lookup during the outage.\n2. Retry with the same booking.\n\n## Expected Outcome\n- Booking Details reappears.',
  driver: 'export async function lookup({page}) { return page.title() }',
  handlers: ['lookup', 'lookup'],
  injection: "export function handle(ctx, state, normal) {return ctx.attempt === 1 ? ctx.timeout('read') : normal()}",
  visible: 'Booking Details',
  deliveries: [
    { operation: 'retrieve', outcome: 'timeout' },
    { operation: 'retrieve', outcome: 200 },
  ],
};
const context = { files: { 'app/index.js': 'Booking Details' }, diff: [] };

it('accepts authored actions and fault policies without an operation menu, with complete binding coverage', () => {
  expect(validateProbe(test).steps).toHaveLength(2);
  for (const patch of [
    { handlers: ['lookup'] },
    { handlers: ['run', '../../run'] },
    { markdown: test.markdown + '\n## Setup\n- execute' },
    { deliveries: [] },
    { command: ['arbitrary'] },
  ])
    expect(() => validateProbe({ ...test, ...patch })).toThrow();
});

it('lets Cursor repair its own implementation and stop after inspecting the evidence', async () => {
  const prompts: string[] = [];
  const { DriverError } = await import('../src/github-qa.js');
  const submitted: string[] = [];
  const answers = [
    { run: test },
    { driver: 'fixed', injection: test.injection, handlers: test.handlers },
    { finish: 'Recovery covered.' },
  ];
  const result = await explore(
    config,
    'lookup',
    context,
    async (probe) => {
      submitted.push(probe.markdown);
      if (probe.driver !== 'fixed') throw new DriverError('selector was missing');
      return observation.parse({ ...good, verdict: 'matched', facts: { status: 200, modal: 'Recovered' } });
    },
    async (prompt) => {
      prompts.push(prompt);
      return answers.shift();
    },
  );
  expect(submitted).toEqual([test.markdown, test.markdown]);
  expect(result[0]?.probe.driver).toBe('fixed');
  expect(prompts[1]).toContain('selector was missing');
  expect(prompts[2]).toContain('Recovered');
  expect(prompts.join('')).not.toContain('secret-driver');
});

it('rejects weakened requirements during a repair', async () => {
  const { DriverError } = await import('../src/github-qa.js');
  for (const patch of [{ markdown: 'different' }, { visible: 'Error' }, { deliveries: [] }, { handlers: ['lookup'] }]) {
    const pending = [
      { run: test },
      { driver: test.driver, injection: test.injection, handlers: test.handlers, ...patch },
    ];
    await expect(
      explore(
        config,
        'lookup',
        context,
        async () => {
          throw new DriverError('bad selector');
        },
        async () => pending.shift(),
      ),
    ).rejects.toThrow();
  }
});

it('replays exactly the authored files on a mismatch and gives Cursor both observations before follow-up', async () => {
  const attempts: unknown[] = [];
  const prompts: string[] = [];
  const answers = [{ run: test }, { finish: 'Defect reproduced.' }];
  const entries = await explore(
    config,
    'lookup',
    context,
    async (probe) => {
      attempts.push(probe);
      const n = String(attempts.length);
      return observation.parse({
        ...good,
        session: n,
        trace: n.repeat(64),
        deliveries: [{ ...good.deliveries[0], traceId: n.repeat(32) }],
      });
    },
    async (prompt) => {
      prompts.push(prompt);
      return answers.shift();
    },
  );
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toBe(attempts[1]);
  expect(entries[0]?.repeat?.trace).not.toEqual(entries[0]?.first.trace);
  expect(prompts[0]).not.toContain('Failure');
  expect(prompts[1]).toContain('Failure');
  expect(prompts[1]).toContain('"reproduced":true');
});

it('requires the actual deployment revision on a per-PR preview', async () => {
  const { verifyBuild } = await import('../src/github-qa.js');
  expect(() => verifyBuild('head', sha, undefined)).toThrow();
  expect(() => verifyBuild('head', sha, 'b'.repeat(40))).toThrow();
  expect(() => verifyBuild('head', sha, sha)).not.toThrow();
  expect(() => verifyBuild(sha, 'b'.repeat(40), sha)).not.toThrow();
  expect(() => verifyBuild(sha, 'b'.repeat(40), 'c'.repeat(40))).toThrow();
});

it('processes a GitHub event once and investigates an updated head', async () => {
  const { pollPulls } = await import('../src/github-qa.js');
  const seen = new Set<string>();
  const observed: string[] = [];
  const next = { ...pull, head: { ...pull.head, sha: 'c'.repeat(40) } };
  const review = async (p: typeof pull) => {
    observed.push(p.head.sha);
  };
  await pollPulls('shop/app', [pull, { ...pull, number: 51, draft: true }], seen, review);
  await pollPulls('shop/app', [pull], seen, review);
  await pollPulls('shop/app', [next], seen, review);
  expect(observed).toEqual([sha, next.head.sha]);
});

it('requires finalized QA recordings and keeps attempted runs separate with escaped titles', async () => {
  const { mkdtemp, mkdir, readFile, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { saveRecording } = await import('../src/qa-recordings.js');
  const root = await mkdtemp(join(tmpdir(), 'qa-recording-'));
  try {
    const rows: Array<{ title: string; status: string }> = [];
    const add = () => saveRecording(root, rows, 'Bag & <test>', 'mismatch');
    await mkdir(join(root, 'run-1'));
    await expect(add()).rejects.toThrow();
    await writeFile(join(root, 'run-1/video.webm'), 'not a video');
    await expect(add()).rejects.toThrow();
    const recording = Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.alloc(480)]);
    for (const n of [1, 2]) {
      await mkdir(join(root, 'run-' + n), { recursive: true });
      await writeFile(join(root, 'run-' + n, 'video.webm'), recording);
      if (n === 1) await writeFile(join(root, 'run-1/poster.jpg'), 'preview');
      if (n === 1) await add();
      else
        await saveRecording(root, rows, 'Repair', 'matched', false, n, {
          driver: 'script</pre><script>',
          injection: 'return ctx.reply(503, {})',
        });
    }
    const html = await readFile(join(root, 'recordings.html'), 'utf8');
    expect(html).toContain('Bag &amp; &lt;test&gt;');
    expect(html).toContain('run-1/video.webm');
    expect(html).toContain('run-2/video.webm');
    expect(html).toContain('poster="run-1/poster.jpg"');
    expect(html).not.toContain('run-2/poster.jpg');
    expect(html).not.toContain(root);
    expect(html).toContain('script&lt;/pre&gt;&lt;script&gt;');
    expect(html).toContain('return ctx.reply(503, {})');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('loads additional approved application files only when Cursor asks', async () => {
  const requested: string[] = [];
  const prompts: string[] = [];
  const files: Record<string, string> = {};
  const answers = [
    { read: ['app/private.js'] },
    { read: ['app/index.js'] },
    { run: test },
    { finish: 'Checked lookup.' },
  ];
  await explore(
    config,
    'lookup',
    {
      files,
      diff: [],
      read: async (file) => {
        requested.push(file);
        files[file] = 'new application source';
      },
    },
    async () => observation.parse({ ...good, verdict: 'matched' }),
    async (prompt) => {
      prompts.push(prompt);
      return answers.shift();
    },
  );
  expect(requested).toEqual(['app/index.js']);
  expect(prompts[0]).not.toContain('new application source');
  expect(prompts[2]).toContain('new application source');
});

it('cannot call an exception reproduced when the browser symptoms differ', () => {
  const first = observation.parse({ ...good, facts: { ...good.facts, exception: 'error in x' } });
  const second = observation.parse({
    ...good,
    session: 'two',
    trace: '2'.repeat(64),
    deliveries: [{ ...good.deliveries[0], traceId: 'b'.repeat(32) }],
    facts: { ...good.facts, exception: 'error in y' },
  });
  expect(verifyPair(first, second)).toBe(false);
});

it('avoids replaying a paraphrased successful test and accepts a detailed completion note', async () => {
  const answers = [
    { run: test },
    { run: { ...test, markdown: test.markdown.replace('Retry with', 'Try again with') } },
    { finish: 'Done. ' + 'detail '.repeat(80) },
  ];
  let runs = 0;
  await explore(
    config,
    'lookup',
    context,
    async () => {
      runs++;
      return observation.parse({ ...good, verdict: 'matched' });
    },
    async () => answers.shift(),
  );
  expect(runs).toBe(1);
  expect(answers).toHaveLength(0);
});

it('reuses the cloud planning turn, sending newly requested source only once', async () => {
  const prompts: string[] = [];
  const files: Record<string, string> = { 'app/index.js': 'previous-source' };
  const result = await explore(
    { ...config, source: ['app/index.js', 'app/details.js'] },
    'checkout',
    {
      files,
      diff: ['previous-diff'],
      read: async (path) => {
        files[path] = 'additional-source';
      },
    },
    async () => observation.parse({ ...good, verdict: 'matched' }),
    async (text) => {
      prompts.push(text);
      return prompts.length === 1 ? { read: ['app/details.js'] } : { run: test };
    },
    {
      objectives: ['Retry'],
      existing: [],
      continuing: true,
      next() {},
      message() {},
    },
  );
  expect(result).toHaveLength(1);
  expect(prompts).toHaveLength(2);
  expect(prompts.join('')).not.toMatch(/previous-source|previous-diff/);
  expect(prompts[1]).toContain('additional-source');
});
