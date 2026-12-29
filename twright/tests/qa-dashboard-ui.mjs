import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { validateProbe } from '../dist/github-qa.js';
import { dashboardData } from '../dist/qa-dashboard.js';
import { digest } from '../dist/qa-hosting.js';
import worker from '../dist/qa-worker.mjs';

const directory = await mkdtemp(join(tmpdir(), 'twright-review-'));
const browser = await chromium.launch();
const origin = 'https://review.example';
const repo = 'owner/shop';
const password = crypto.randomUUID();
const publish = 'Bearer ' + crypto.randomUUID();
const kv = new Map();
const env = {
  REPOSITORY: repo,
  VIEWER_HASHES: JSON.stringify([digest('Basic ' + btoa('viewer:' + password))]),
  PUBLISHER_HASH: digest(publish),
  RECORDINGS: {
    put: async (key, value, { metadata }) => kv.set(key, { value, metadata }),
    get: async (key) => kv.get(key)?.value ?? null,
    list: async ({ prefix }) => ({
      list_complete: true,
      keys: [...kv].filter(([name]) => name.startsWith(prefix)).map(([name, v]) => ({ name, metadata: v.metadata })),
    }),
    delete: async (key) => kv.delete(key),
  },
};
const upload = async (path, body, type) => {
  const response = await worker.fetch(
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
    deliveries: [{ operation: 'search', outcome: 200 }],
    driver: 'export async function lookup() { return "Receipt"; }',
    injection: 'export function handle() { return "<script>alert(1)</script>"; }',
  });
  const sessionId = 'private-session';
  const traceId = 'e'.repeat(32);
  const receipt = {
    ...probe.deliveries[0],
    sessionId,
    traceId,
    selectedDigest: digest('ok'),
    deliveredDigest: digest('ok'),
  };
  const first = {
    verdict: 'matched',
    session: sessionId,
    trace: digest('local trace'),
    facts: { status: 200, responses: [200], modal: 'Receipt', upstream: probe.deliveries },
    deliveries: [{ selected: receipt.selectedDigest, delivered: receipt.deliveredDigest, traceId }],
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
  await save('receipts.json', [receipt]);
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
        receipts: [receipt],
        events: [
          {
            operation: 'search',
            method: 'POST',
            path: '/orders',
            traceId,
            result: { kind: 'json', status: 200, body: 'sensitive' },
          },
        ],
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
  await save('receipts.json', [{ ...receipt, outcome: 400 }]);
  await assert.rejects(collect, /Unverified delivery/);
  await save('receipts.json', [receipt]);
  await writeFile(join(folder, 'source/driver.mjs'), 'unreviewed code');
  await assert.rejects(collect, /Executed source/);
  await upload('/watch/' + digest(video) + '.webm', video, 'video/webm');
  await upload('/api/runs/' + data.id, JSON.stringify(data), 'application/json');
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  // Exercise the bundled Worker directly with in-memory KV, including browser cookies and media ranges.
  await page.route('**/*', async (route) => {
    const r = route.request();
    assert.equal(new URL(r.url()).origin, origin);
    const response = await worker.fetch(
      new Request(r.url(), {
        headers: await r.allHeaders(),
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
  assert.deepEqual(await page.locator('.status').allTextContents(), ['200', '200']);
  await page.getByRole('tab', { name: 'Markdown' }).click();
  assert.equal(await page.locator('#markdown-source').textContent(), probe.markdown);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByLabel('Reviewer username').waitFor();
  assert.deepEqual(errors, []);
  console.log(
    'Hosted Watch verified private playback, source integrity, isolated code display and Java delivery evidence.',
  );
} finally {
  await browser.close();
  await rm(directory, { recursive: true, force: true });
}
