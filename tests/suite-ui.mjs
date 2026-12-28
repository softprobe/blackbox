import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { createSuiteAuthor, watchSuite } from '../dist/index.js';

const root = await mkdtemp(path.join(tmpdir(), 'uwright-suite-ui-'));
const files = 'uwright/flows/';
const test = 'payments/complete.flow.md';
const checkout = 'payments/retry.flow.md';
const another = 'search/available.flow.md';
const body = (name) => `---
name: ${name}
---

## Steps
1. Open the checkout.

## Expected Outcome
- The payment status is Approved.
`;
const source = `
  import assert from 'node:assert/strict'
  export async function open({ page, baseURL, flow }) {
    await page.goto(baseURL + '/' + flow)
    return JSON.stringify({title: await page.title(), reference: 'A'.repeat(512)})
  }
  export async function confirm({ page }) {
    const status = await page.getByRole('heading').innerText()
    assert.equal(status, 'Approved')
    return status
  }
`;
const injection = 'export const outcome: number = 200;';
const calls = [];
const visited = [];
const attempts = [];
const author = (label) => createSuiteAuthor(({ driver, spec }) => {
  calls.push([label, driver]);
  return {
    driver, source, injection,
    bindings: [{ id: spec.items[0].id, use: 'open' }, { id: spec.items[1].id, use: 'confirm' }],
  };
});
const app = createServer((req, res) => {
  if (req.url.endsWith('.flow.md')) visited.push(req.url);
  res.setHeader('content-type', 'text/html');
  res.end('<title>Checkout</title><h1>' + (req.url.endsWith(test) ? 'Declined' : 'Approved') + '</h1>');
});
const browser = await chromium.launch();
const page = await browser.newPage();
page.setDefaultTimeout(12000);
const pageErrors = [];
page.on('pageerror', error => pageErrors.push(error.message));
const set = (file, content) => writeFile(path.join(root, files, file), content);
const read = file => readFile(path.join(root, files, file), 'utf8');
const caseRow = file => page.locator('[data-flow="' + files + file + '"]');
const choose = async file => {
  await caseRow(file).click();
  await page.waitForFunction(f => document.querySelector('.eyebrow').textContent === f, file);
  await page.locator('#source:not([readonly])').waitFor({state:'attached'});
};
const click = id => page.locator('#' + id).click();
const create = async (id, file) => {
  await click(id);
  await page.locator('#case-path').fill(file);
  await click('dialog-action');
  await page.locator('#suite-dialog').waitFor({state: 'hidden'});
  await page.locator('#source:not([readonly])').waitFor();
};
const finish = async (result) => {
  await click('dialog-action');
  await page.locator('#suite-dialog').waitFor({state: 'hidden'});
  await page.locator('#suite-progress').filter({hasText:result}).waitFor({timeout:45000});
  await page.locator('#run-all:enabled').waitFor();
};
let watch;
try {
  app.listen(0, '127.0.0.1');
  await once(app,'listening');
  await mkdir(path.join(root,files), { recursive:true });
  await writeFile(path.join(root,'uwright/config.yaml'), 'target: {baseUrl: http://127.0.0.1:' + app.address().port + '}');
  watch = await watchSuite({
    root, driver: 'playwright', authors: { First: author('first'), Second: author('second') },
    withWeb(input) {
      assert.equal(input.injection, injection);
      attempts.push(input.runDir);
      return { verify() {}, stop() {} };
    },
  });
  await page.goto(watch.url);
  await create('first-case', 'payments/complete');
  await page.locator('#source').fill(body('Check the payment status'));
  await click('save');
  await click('outcome-approve');
  await caseRow(test).getByText('Check the payment status').waitFor();
  await create('fork', checkout);
  assert.equal(await read(checkout), await read(test));
  const edited = body('Retry payment on the same booking');
  await page.locator('#source').fill(edited);
  await choose(test);
  await click('run-all');
  await page.locator('#suite-alert').filter({hasText:checkout}).waitFor();
  await choose(checkout);
  assert.equal(await page.locator('#source').inputValue(),edited);
  await click('save');
  await caseRow(checkout).getByText('Retry payment on the same booking').waitFor();
  assert.equal(await read(checkout),edited);
  assert.equal(await read(test),body('Check the payment status'));
  await click('generate');
  assert.equal(calls.length, 0);
  await click('outcome-approve');
  await click('generated-tab');
  await page.locator('#outcome-note').filter({hasText:'Driver assertions only'}).waitFor();
  await click('code-injection');
  assert.equal(await page.locator('#code-source').textContent(),injection);
  await page.selectOption('#suite-author','Second');
  await page.locator('#run-case:enabled').waitFor();
  await page.selectOption('#suite-driver','maestro');
  await page.locator('#status').filter({hasText:'Needs plan'}).waitFor();
  await page.selectOption('#suite-driver','native');
  await page.locator('#run-case:enabled').waitFor();
  assert.ok(await page.locator('#suite-author').isDisabled());
  assert.ok(await page.locator('#generate').isHidden());
  await page.selectOption('#suite-driver','playwright');
  await page.locator('#run-case:enabled').waitFor();
  assert.ok(await page.locator('#suite-author').isEnabled());
  assert.equal(await page.locator('#suite-author').inputValue(),'Second');
  assert.deepEqual(calls,[['first','playwright']]);
  await choose(test);
  await click('generate');
  await page.locator('#run-case:enabled').waitFor();
  await create('case-new',another);
  await page.locator('#source').fill(body('Search available flights'));
  await click('save');
  await click('outcome-approve');
  await click('generate');
  await page.locator('#run-case:enabled').waitFor();
  // Keep the failure outside the visible part of the list, collapsed and filtered out.
  await mkdir(path.join(root,files,'archive'));
  await Promise.all(Array.from({length:15},(_,i)=>set('archive/' + i + '.flow.md',body('Archived test'))));
  await choose(another);
  await page.locator('#total').filter({hasText:'18'}).waitFor();
  await page.locator('.folder summary').filter({hasText:'payments'}).click();
  await caseRow(test).waitFor({state:'hidden'});
  await page.locator('#case-filter').fill('Retry');
  assert.equal(await page.locator('.case').count(),1);
  await page.getByRole('button',{name:'Run folder payments'}).click();
  const trust = await page.locator('#confirm-files').textContent();
  assert.match(trust,/payments\/complete\/playwright.plan.json/);
  assert.match(trust,/payments\/retry\/playwright.plan.json/);
  assert.match(trust,/\.injection\.ts/);
  assert.doesNotMatch(trust,/search\/available/);
  assert.deepEqual(visited,[]);
  await finish('Folder failed');
  assert.equal(await caseRow(test).count(),0);
  await page.getByRole('button',{name:'View failure'}).click();
  await caseRow(test).waitFor();
  await page.waitForFunction(()=>document.querySelector('.case[aria-current=true]')?.dataset.status==='failed');
  assert.equal(await page.locator('#case-filter').inputValue(),'');
  assert.ok(await caseRow(test).evaluate(el=>{
    const area=el.closest('#case-list').getBoundingClientRect();
    const row=el.getBoundingClientRect();
    return row.top>=area.top && row.bottom<=area.bottom+1;
  }));

  assert.equal(await caseRow(test).getAttribute('data-status'),'failed');
  assert.equal(await caseRow(checkout).getAttribute('data-status'),'passed');
  assert.equal(await caseRow(another).getAttribute('data-status'),'idle');
  await rm(path.join(root,files,'archive'),{recursive:true});
  await choose(checkout);
  await page.locator('#total').filter({hasText:'3'}).waitFor();
  await click('run-case');
  await finish('Case passed');
  const payload = page.locator('#plan details');
  await payload.locator('summary').click();
  await payload.getByText('A'.repeat(512)).waitFor();
  assert.ok(await page.locator('.plan-body').evaluate(el=>el.scrollWidth <= el.clientWidth));
  await click('run-all');
  await finish('Suite failed');
  assert.deepEqual(visited,[test,checkout,checkout,test,checkout,another].map(f=>'/' + files + f));
  assert.equal(new Set(attempts).size,6);
  assert.deepEqual(calls,[['first','playwright'],['second','playwright'],['second','playwright']]);
  await page.setViewportSize({width:360,height:780});
  await page.locator('#suite-progress').filter({hasText:'2 passed · 1 failed'}).waitFor();
  await page.getByRole('button',{name:'View failure'}).click();
  await page.locator('#status').filter({hasText:'failed'}).waitFor();
  await page.locator('#report').filter({hasText:'evidence.json'}).waitFor();
  await page.locator('.screen-empty').filter({hasText:'Run finished'}).waitFor();
  await click('case-toggle');
  await choose(another);
  await click('live-tab');
  await page.locator('#status').filter({hasText:'passed'}).waitFor();
  await page.locator('.screen-empty').filter({hasText:'Run finished'}).waitFor();
  assert.doesNotMatch(await page.locator('.screen-empty').innerText(),/Waiting for/);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),360);
  await click('edit');
  await page.locator('#source').fill(body('Draft kept locally'));
  await set(another,body('Concurrent update'));
  await click('save');
  await page.locator('#suite-alert').filter({hasText:/changed/i}).waitFor();
  assert.equal(await read(another),body('Concurrent update'));
  assert.equal(await page.locator('#source').inputValue(),body('Draft kept locally'));
  page.once('dialog',dialog=>dialog.accept());
  await click('discard');
  await page.waitForFunction(value=>document.querySelector('#source').value===value,body('Concurrent update'));
  assert.deepEqual(pageErrors,[]);
  console.log('Suite Watch exercised editing, forks, independent authors and targets, trusted run scopes, failures and fresh evidence.');
} finally {
  await browser.close();
  await watch?.close();
  app.close();
  await rm(root,{recursive:true,force:true});
}
