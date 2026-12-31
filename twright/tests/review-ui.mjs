import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { fixture } from './review-fixture.mjs';

const browser = await chromium.launch();
const dir = await mkdtemp(join(tmpdir(), 'twright-hosted-'));
const demo = await browser.newPage({ recordVideo: { dir } });
await demo.setContent('<h1>Checkout</h1><label>Email <input type=email></label>');
await demo.getByLabel('Email').focus();
await demo.keyboard.press('Escape');
const frame = (await demo.screenshot({ type: 'jpeg' })).toString('base64');
const recording = demo.video();
await demo.close();
const clip = await recording.path();
const env = await fixture({ clip, frame });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(4500);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e));
  const shot = async (name) => {
    if (process.argv[2]) await page.screenshot({ path: process.argv[2] + '/' + name + '.png', fullPage: true });
  };
  const click = (name) => page.getByRole('link', { name }).first().click();
  const see = (text) => page.getByText(text).first().waitFor();
  const fits = async () => assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.equal((await page.goto(env.review)).status(), 401);
  await page.context().addCookies([{ name: 'fixture', value: 'yes', url: env.origin }]);
  await page.goto(env.origin + '/qa/reviews');
  await click(/Improve keyboard/);
  await see(/Escape leaves keyboard/);
  await shot('findings');
  await click(/Escape leaves keyboard/);
  await see(/same check passed/);
  assert.equal(await page.getByText(/Inspect test run/).count(), 0);
  await shot('report');
  await click('View verification');
  await page.getByText('Investigation record').click();
  await see(/<img src=x/);
  assert.equal(await page.locator('pre img').count(), 0);
  await shot('verification');
  await click(/CI checks/);
  await page.getByText('Job steps').click();
  await see('Skipped');
  await shot('ci');
  await click(/Test cases/);
  await see('2 total', { exact: false });
  await page.getByLabel('All results').selectOption('failed');
  await see('2 total');
  assert.equal(await page.getByText('Click Close to dismiss checkout').count(), 0);
  await click(/Run history/);
  await click(/Open review/);
  await see(/Earlier review/);
  await click(/View latest review/);
  await page.goto(env.review + '?finding=focus');
  await see('Inspect test run');
  assert.equal(await page.getByRole('heading', { name: 'Expected', exact: true }).count(), 1);
  assert.equal(await page.getByRole('link', { name: /View verification/ }).count(), 1);
  assert.equal(await page.getByRole('link', { name: /Inspect test run/ }).count(), 1);
  assert.equal(await page.locator('pre,video').count(), 0);
  const target = new URL(await page.getByRole('link', { name: /Inspect test run/ }).getAttribute('href'), env.origin);
  assert.equal(target.searchParams.get('step'), '2');
  assert.equal(target.searchParams.get('version'), env.cases[0].version);
  await shot('support');
  const api = target.href.replace('/qa/watch/', '/qa/api/watch/');
  const video = api.replace('?', '/video?');
  const request = page.context().request;
  assert.equal((await request.get(video)).status(), 404);
  for (const field of ['step', 'run', 'version', 'finding', 'case']) {
    const invalid = new URL(api);
    invalid.searchParams.set(field, 'wrong');
    assert.equal((await request.get(invalid.href)).status(), 404);
  }
  env.rights.delete('source');
  const restricted = await (await request.get(api)).json();
  assert(
    !restricted.item.files &&
      !restricted.item.logs &&
      !restricted.item.steps &&
      !restricted.item.run.actions &&
      !restricted.explorer &&
      !restricted.recording,
  );
  env.rights.add('source');
  await click(/Inspect test run/);
  await see('No recording available.');
  await page.waitForSelector('#plan .failed:focus');
  await see(/Expected focus on Cart/);
  await shot('watch');
  assert.equal(await page.locator('#plan .failed').count(), 1);
  const tab = async (name) => page.getByRole('tab', { name }).click();
  await tab('Markdown');
  assert.match(await page.locator('#editor').innerText(), /The cart receives focus/);
  await tab('Generated Code');
  await see(/dismiss/);
  await page.getByLabel('Find in file').fill('keyboard');
  await see('1 / 1');
  await page.getByRole('button', { name: 'Arex injection TS' }).click();
  await see(/inventory/);
  await shot('watch-code');
  assert.equal(await page.getByText(/Start test|Save Markdown/).count(), 0);
  await page.getByLabel('All changes').selectOption('updated');
  assert.equal(await page.locator('.case-link').count(), 1);
  await page.getByLabel('All changes').selectOption('');
  await click(/Click Close/);
  await see('Checkout disappears.');
  assert.equal(await page.locator('video,.step.failed').count(), 0);
  await click(/Back to bug report/);
  await page.waitForSelector('[data-case]:focus');
  env.rights.add('video');
  env.rights.add('trace');
  await click(/Inspect test run/);
  await page.waitForFunction(() => document.querySelector('video')?.readyState >= 1);
  assert(await page.locator('video').evaluate((v) => v.paused));
  await page.locator('video').evaluate((v) => v.play());
  await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0);
  await shot('watch-replay');
  assert.equal(
    await page.getByRole('link', { name: /Open span/ }).getAttribute('href'),
    '/explorer/?trace=' + 'a'.repeat(32) + '&span=' + 'b'.repeat(16),
  );
  const bytes = await readFile(clip);
  for (const [range, expected] of [
    ['2-5', bytes.subarray(2, 6)],
    ['-8', bytes.subarray(-8)],
    ['8-', bytes.subarray(8)],
  ]) {
    const response = await request.get(video, { headers: { Range: 'bytes=' + range } });
    assert.equal(response.status(), 206);
    assert.deepEqual(await response.body(), expected);
    assert.match(response.headers()['cache-control'], /no-store/);
  }
  assert.equal((await request.get(video, { headers: { Range: 'bytes=10000000-' } })).status(), 416);
  env.rights.delete('video');
  env.rights.delete('trace');
  assert.equal((await request.get(video, { headers: { Range: 'bytes=0-3' } })).status(), 404);
  assert.equal((await (await request.get(api)).json()).explorer, undefined);
  await page.reload();
  await see('No recording available.');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await see('No recording available.');
  await fits();
  await shot('watch-mobile');
  await click(/Back to bug report/);
  await see('Inspect test run');
  await page.setViewportSize({ width: 390, height: 844 });
  await fits();
  await shot('report-mobile');
  await click(/^Findings/);
  await fits();
  await shot('findings-mobile');
  const test = env.cases[0];
  test.run.step = undefined;
  test.steps[1].status = 'passed';
  const outcome = new URL(target);
  outcome.searchParams.delete('finding');
  outcome.searchParams.delete('step');
  await page.goto(outcome.href);
  await page.waitForSelector('#plan .failed:focus');
  assert.match(await page.locator('#plan .failed:focus').innerText(), /Expected outcome/i);
  test.status = 'running';
  delete test.run;
  outcome.searchParams.delete('run');
  const stream = outcome.href.replace('/qa/watch/', '/qa/api/watch/').replace('?', '/live?');
  assert.equal((await request.get(stream)).status(), 404);
  env.rights.add('live');
  await page.goto(outcome.href);
  await see('Checking keyboard focus');
  await page.waitForFunction(() => document.querySelector('#live-panel img')?.naturalWidth > 0);
  await shot('watch-stream');
  env.rights.delete('live');
  assert.equal((await request.get(stream)).status(), 404);
  await page.waitForSelector('#live-panel img', { state: 'detached' });
  console.log(
    'Watch exact step and outcome, wrong versions, source isolation, span links, real WebM playback and ranges, live frame and revocation passed.',
  );
  assert.deepEqual(errors, []);
  console.log(
    'PR review, captured verification, CI, immutable history, filters, direct links and mobile sizing passed.',
  );
} finally {
  await browser.close();
  env.close();
  await rm(dir, { recursive: true, force: true });
}
