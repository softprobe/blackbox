import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { fixture } from './review-fixture.mjs';

const env = await fixture();
const browser = await chromium.launch();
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
  assert.equal(await page.locator('pre,video').count(), 0);
  const target = new URL(await page.getByRole('link', { name: /Inspect test run/ }).getAttribute('href'), env.origin);
  assert.equal(target.searchParams.get('step'), '2');
  assert.equal(target.searchParams.get('version'), env.cases[0].version);
  await page.setViewportSize({ width: 390, height: 844 });
  await fits();
  await shot('report-mobile');
  await click(/^Findings/);
  await fits();
  await shot('findings-mobile');
  assert.deepEqual(errors, []);
  console.log(
    'PR review, captured verification, CI, immutable history, filters, direct links and mobile sizing passed.',
  );
} finally {
  await browser.close();
  env.close();
}
