import assert from 'node:assert/strict';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { validateProbe } from '../dist/github-qa.js';
import { dashboardData } from '../dist/qa-dashboard.js';
import { digest } from '../dist/qa-hosting.js';
import site from '../dist/qa-site.mjs';
import { QaStore } from '../dist/qa-store.js';
import { QaController } from '../dist/qa-runner.js';

const directory = await mkdtemp(join(tmpdir(), 'twright-review-'));
const browser = await chromium.launch();
const origin = 'https://review.example';
const repo = 'owner/shop';
const password = crypto.randomUUID();
const publish = 'Bearer ' + crypto.randomUUID();
const store = new QaStore(join(directory,'qa.sqlite'));
let catalog, active, complete;
const controller = new QaController(store.db,{
  repository:repo, goal:'Check orders',webhookSecret:crypto.randomUUID(),current:async()=>{throw Error()},
  catalog:async()=>catalog, recover:async()=>{},
  execute:async(job,live)=>{
    active={job,live};
    await new Promise(resolve=>{complete=resolve});
  }
});
const env = {
  REPOSITORY: repo,
  VIEWER_HASHES: JSON.stringify([digest('Basic ' + btoa('viewer:' + password))]),
  PUBLISHER_HASH: digest(publish),
  RECORDINGS: store,
  CONTROL:controller,
};
env.OPERATOR_HASHES = env.VIEWER_HASHES;
const upload = async (path, body, type) => {
  const response = await site.fetch(
    new Request(origin + path, {
      method: 'PUT',
      headers: { Authorization: publish, 'Content-Type': type, 'Content-Length': String(Buffer.byteLength(body)) },
      body,
    }),
    env,
  );
  assert.equal(response.status, 201);
};

try {
  const probe = validateProbe({
    markdown: '---\nname: View order\n---\n\n## Steps\n1. Open order.\n\n## Expected Outcome\n- Show a receipt.',
    visible: 'Receipt',
    handlers: ['lookup'],
    deliveries: [{ operation: 'services', outcome: 200 }, { operation: 'baggage', outcome: 200 }],
    driver: 'export async function lookup() { return "Receipt"; }',
    injection: 'export function handle() { return "<script>alert(1)</script>"; }',
  });
  const sessionId = 'private-session';
  const traceId = 'e'.repeat(32);
  const receipts = probe.deliveries.map((delivery) => ({
    ...delivery,
    sessionId,
    traceId,
    replayId: 'f'.repeat(32),
    callId: delivery.operation,
    selectedDigest: digest(delivery.operation),
    deliveredDigest: digest(delivery.operation),
  }));
  const first = {
    verdict: 'matched',
    session: sessionId,
    trace: digest('local trace'),
    facts: { status: 200, responses: [200], modal: 'Receipt', upstream: probe.deliveries },
    deliveries: receipts.map((r) => ({ selected: r.selectedDigest, delivered: r.deliveredDigest, traceId })),
  };
  const raw = {
    repository: repo,
    head: 'a'.repeat(40),
    build: 'b'.repeat(40),
    pr: 7,
    check: 'https://github.com/' + repo + '/runs/100',
    entries: [{ probe, first }],
  };
  const folder = join(directory, 'run-1');
  const traceFile = 'twright/local/artifacts/agent/abc/trace.zip';
  for (const path of ['source', 'evidence', 'twright/local/artifacts/agent/abc'])
    await mkdir(join(folder, path), { recursive: true });
  const save = (path, value) => writeFile(join(folder, path), JSON.stringify(value));
  await writeFile(join(directory, 'probe-1.json'), JSON.stringify(probe));
  await writeFile(join(folder, traceFile), 'local trace');
  await writeFile(join(folder, 'source/scenario.md'), probe.markdown);
  await writeFile(join(folder, 'source/driver.mjs'), probe.driver);
  await writeFile(join(folder, 'source/case.injection.ts'), probe.injection);
  await save('observation.json', first);
  await save('execution.json', {
    results: [
      {
        passed: true,
        traceFile,
        driver: 'playwright',
        items: [
          { section: 'steps', status: 'passed', line: 6 },
          { section: 'expected outcome', status: 'passed', line: 9 },
        ],
      },
    ],
  });
  await save('receipts.json', receipts);
  await save('evidence/probe.json', {
    started: 1000,
    ended: 2000,
    cleanupErrors: [],
    observationErrors: [],
    entries: [{ path: '/lookup?secret=value', status: 200, response: 'sensitive' }],
    sessions: [
      {
        verdict: 'PASS',
        owner: sessionId,
        receipts,
        events: receipts.map(({ operation }) => ({
          operation,
          method: 'POST',
          path: '/' + operation,
          traceId,
          result: { kind: 'json', status: 200, body: 'sensitive' },
        })),
      },
    ],
  });
  const capture = await browser.newContext({ recordVideo: { dir: directory } });
  const recorded = await capture.newPage();
  await recorded.setContent('<h1>Receipt</h1>');
  await recorded.screenshot();
  await capture.close();
  const video = await readFile(await recorded.video().path());
  await writeFile(join(folder, 'video.webm'), video);
  const url = origin + '/watch/' + digest(video);
  const collect = () => dashboardData(directory, repo, raw, [{ run: 1, url }], { comment: 43, body: '' });
  const data = await collect();
  assert.doesNotMatch(JSON.stringify(data), /sensitive|private-session|secret=value/);
  const failed = { ...first, verdict: 'mismatch' };
  const failure = () => dashboardData(directory, repo, { ...raw, entries: [{probe, first: failed}] }, [{run: 1, url}]);
  await save('observation.json', failed);
  await assert.rejects(failure, /Invalid attempt evidence/);
  failed.facts = { ...first.facts, exception: 'Application error' };
  await save('observation.json', failed);
  assert.equal((await failure()).cases[0].failed, true);
  await save('observation.json', first);
  // Two calls on one trace are valid, but another attempt must have a new trace.
  const second = { ...first, trace: digest('other trace'), session: 'other-session' };
  const other = join(directory, 'run-2');
  await cp(join(folder, 'source'), join(other, 'source'), { recursive: true });
  await writeFile(join(directory, 'probe-2.json'), JSON.stringify(probe));
  await writeFile(join(other, 'video.webm'), 'other video');
  await assert.rejects(
    dashboardData(directory, repo, { ...raw, entries: [...raw.entries, { probe, first: second }] },
      [{ run: 1, url }, { run: 2, url: origin + '/watch/' + digest('other video') }]),
    /Attempt evidence was reused/,
  );
  await save('receipts.json', [receipts[0], { ...receipts[1], callId: receipts[0].callId }]);
  await assert.rejects(collect, /Unverified delivery/);
  await save('receipts.json', [receipts[0], { ...receipts[1], outcome: 400 }]);
  await assert.rejects(collect, /Unverified delivery/);
  await save('receipts.json', receipts);
  await writeFile(join(folder, 'source/driver.mjs'), 'unreviewed code');
  await assert.rejects(collect, /Executed source/);
  await upload('/watch/' + digest(video) + '.webm', video, 'video/webm');
  await upload('/api/runs/' + data.id, JSON.stringify(data), 'application/json');
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // Exercise the packaged site directly against SQLite, including browser cookies and media ranges.
  await page.route('**/*', async (route) => {
    const r = route.request();
    const headers = await r.allHeaders();
    // Playwright routes intercept uploads before Chromium supplies the wire length.
    if (r.postDataBuffer()) headers['content-length'] = String(r.postDataBuffer().length);
    assert.equal(new URL(r.url()).origin, origin);
    const response = await site.fetch(
      new Request(r.url(), {
        headers,
        method: r.method(),
        body: r.postDataBuffer(),
      }),
      env,
    );
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    });
  });
  catalog = [
    { ref: '7', label: '#7 · Test', head: raw.head, kind: 'pr' },
    { ref: 'feature/checkout', label: 'feature/checkout', head: raw.head, kind: 'branch' },
  ];
  await controller.tick();
  await page.goto(origin + '/runs/' + data.id);
  await page.getByLabel('Reviewer username').fill('viewer');
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.locator('#detail').waitFor();
  assert.equal(await page.locator('#title').textContent(), probe.title);
  assert.equal(await page.locator('.badge').textContent(), 'Passed');
  assert.equal(
    await page.getByText('Add as regression test').getAttribute('href'),
    'https://github.com/owner/shop/pull/7#issuecomment-43',
  );
  await page.waitForFunction(() => document.querySelector('video')?.readyState >= 1);
  await page.locator('.binding-link').click();
  assert.equal(await page.locator('.code-line.match').textContent(), probe.driver);
  await page.getByRole('button', { name: 'Arex injection' }).click();
  assert.equal(await page.locator('#code-source').textContent(), probe.injection);
  assert.equal(await page.locator('#code-source script').count(), 0);
  await page.getByRole('tab', { name: 'Trace' }).click();
  assert.deepEqual(await page.locator('.status').allTextContents(), ['200', '200', '200']);
  await page.getByRole('tab', { name: 'Markdown' }).click();
  assert.equal(await page.locator('#markdown-source').textContent(), probe.markdown);
  await page.getByRole('button', { name: /New QA run/ }).click();
  await page.getByLabel('Target', { exact: true }).selectOption('branch');
  await page.getByLabel('Branch', { exact: true }).selectOption('feature/checkout');
  await page.getByLabel('What should Cursor test?').fill('Retry the checkout');
  await page.getByRole('button', { name: 'Start QA run' }).click();
  await page.locator('#live').waitFor();
  const tick = controller.tick();
  const {job,live} = active;
  assert.equal(job.repository, repo);
  assert.equal(job.head, raw.head);
  assert.equal(job.kind, 'branch');
  assert.equal(job.goal, 'Retry the checkout');
  const frame = await page.screenshot({ type: 'jpeg' });
  live.update({
      message: 'Step one',
      step: 1,
      probe,
      frame: frame.toString('base64'),
      suite: [{ title: probe.title, source: 'Cursor', status: 'executing' }],
      active: 0,
  });
  await page.locator('#live-frame').waitFor();
  assert.equal(await page.locator('#live-step').textContent(), '1. Open order.');
  await page.locator('#live-modes').getByText('Arex injection').click();
  assert.equal(await page.locator('#live-source').textContent(), probe.injection);
  await page.reload();
  await page.locator('#live-frame').waitFor();
  // The failed case must open even when a different case passed.
  const control = { ...data.cases[0], origin: 'Cursor' };
  const regression = {
    ...control,
    origin: 'twright/regressions/1234567890abcdef',
    failed: true,
    title: 'Retry checkout',
    runs: [{ ...control.runs[0], matched: false, exception: 'Retry failed' }],
  };
  const suite = { ...data, id: digest('mixed suite').slice(0, 32), cases: [control, regression] };
  await upload('/api/runs/' + suite.id, JSON.stringify(suite), 'application/json');
  live.update({result: '/runs/' + suite.id});
  complete();
  await tick;
  await page.locator('#detail').waitFor();
  assert.equal(page.url(), origin + '/runs/' + suite.id + '#case=2');
  assert.match(await page.locator('#context').innerText(), /1 passed · 1 failed/);
  assert.equal(await page.locator('#title').innerText(), regression.title);
  assert.equal(await page.locator('.badge').innerText(), 'Failed');
  assert.equal(await page.locator('#attempts').isVisible(), false);
  assert.match(await page.locator('#meta').innerText(), /Saved regression/);
  await page.getByLabel('Scenario', { exact: true }).selectOption('0');
  assert.equal(await page.locator('.badge').innerText(), 'Passed');
  assert.match(await page.locator('#meta').innerText(), /New · Cursor/);
  await page.reload();
  await page.locator('#detail').waitFor();
  assert.equal(await page.locator('#title').innerText(), probe.title);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByLabel('Reviewer username').waitFor();
  assert.deepEqual(errors, []);
  console.log(
    'Hosted Watch verified private playback, source integrity, isolated code display and Java delivery evidence.',
  );
} finally {
  store.db.close();
  await browser.close();
  await rm(directory, { recursive: true, force: true });
}
