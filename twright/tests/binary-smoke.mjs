import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

// Give the installed executable a fresh home and no tools on PATH.
// The test harness itself uses Playwright to inspect what a user actually sees.
const root = await mkdtemp(path.join(tmpdir(), 'twright-binary-'));
const binary = path.join(root, 'twright');
const cwd = path.join(root, 'app');
const env = { HOME: root, PATH: path.join(root, 'empty') };
const run = async (...args) => (await promisify(execFile)(binary, args, { cwd, env })).stdout.trim();
try {
  await copyFile('dist/bin/twright', binary);
  await mkdir(cwd);
  const [entry, second] = await Promise.all([run('runtime'), run('runtime')]);
  assert.equal(entry, second);
  assert.equal(path.basename(entry), 'index.js');
  assert.equal((await readdir(path.join(root, '.cache/twright'))).length, 1);
  assert.match(await run('github', '--help'), /github runner --config/);
  const { default: site } = await import(path.join(path.dirname(entry), 'qa-site.mjs'));
  const dashboard = await site.fetch(new Request('https://review.example/runs'), {});
  assert.equal(dashboard.status, 200);
  assert.match(await dashboard.text(), /New QA run/);
  const { service } = await import(path.join(path.dirname(entry), 'qa-server.js'));
  const hosted = await service({
    data: path.join(root, 'reviews'),
    credentials: path.join(root, 'not-provisioned'),
    dispatchRepository: 'team/runner',
    origin: 'https://callbacks.example',
    cursorApiKey: 'unused',
    webhookSecret: 'unused',
    hosted: {
      blackboxOrigin: 'https://review.example',
      clientId: 'test',
      clientSecret: 'unused',
      slug: 'twright',
      funded: false,
    },
  });
  try {
    const { createReviewPages } = await import(path.join(path.dirname(entry), 'review-pages.js'));
    const page = createReviewPages({});
    const response = await page(new Request('https://review.example/qa/reviews'), {});
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /\/qa\/api\/reviews/);
    assert.doesNotMatch(html, /__NONCE__|__TWRIGHT_FAVICON__|\/\* review \*\//);
  } finally {
    await hosted.close();
  }
  console.log('The installed executable includes the dashboard, review service and embedded report assets.');
  await run('init');
  assert.match(await run('validate'), /Validated 1 flows/);
  assert.deepEqual(await readdir(cwd), ['twright']);

  const server = spawn(binary, ['watch'], { cwd, env, stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = once(server, 'close');
  let browser;
  try {
    const [first] = await Promise.race([
      once(server.stdout, 'data'),
      closed.then(() => { throw new Error('Watch exited before showing its URL'); }),
    ]);
    const url = /Watch: (\S+)/.exec(first.toString())?.[1];
    assert(url, 'Watch must print the local URL');
    browser = await chromium.launch();
    const page = await browser.newPage();
    await page.goto(url);
    await page.locator('#source:not([readonly])').waitFor();
    const flow = await readFile(path.join(cwd, 'twright/flows/flight-search.flow.md'), 'utf8');
    assert.equal(await page.locator('#source').inputValue(), flow);
    assert.equal(await page.title(), 'Twright');
    console.log('The standalone executable opened the embedded Markdown editor with no Node, npm or Blackbox on PATH.');
  } finally {
    server.kill();
    await closed;
    await browser?.close();
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
