// Run after building twright/. Boot the actual Explorer bundle and Watch assets,
// substituting only the workspace account, provider, saved fixtures and controller.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { build } from 'vite';
import { testLibrary, verifyLibrary } from './twright-library.mjs';
import { QaStore } from '../../twright/dist/qa-store.js';
import { workspaceDashboard } from '../../twright/dist/qa-workspace.js';
import site from '../../twright/dist/qa-site.mjs';

const origin = 'https://blackbox.example';
const repository = 'owner/shop';
const workspace = { id: randomUUID(), role: 'owner', name: 'Product team', status: 'active' };
const other = { ...workspace, id: randomUUID(), name: 'Other team' };
const user = { id: randomUUID(), email: 'member@example.test', user_metadata: {} };
const accounts = { user_id: user.id, workspaces: [workspace, other], selected_workspace_id: workspace.id };
const payload = Buffer.from(JSON.stringify({ aud: 'authenticated', sub: user.id })).toString('base64url');
const token = 'header.' + payload + '.signature';
const directory = await mkdtemp(join(tmpdir(), 'twright-workspace-'));
const store = new QaStore(join(directory, 'qa.sqlite'));
const browser = await chromium.launch();
const original = globalThis.fetch;
try {
  const capture = await browser.newContext({ recordVideo: { dir: directory } });
  const frame = await capture.newPage();
  await frame.setContent('<h1>Receipt</h1>');
  await frame.screenshot();
  await capture.close();
  const bytes = await readFile(await frame.video().path());
  const video = createHash('sha256').update(bytes).digest('hex');
  store.put(video, new Uint8Array(bytes).buffer, { expirationTtl: 3600 });
  const head = 'd'.repeat(40);
  const first = 'a'.repeat(32), second = 'b'.repeat(32);
  for (const [id, title, pr, revision=head] of [[first, 'Show receipt'], [second, 'Review total'],
    ['c'.repeat(32),'Current PR',9],['e'.repeat(32),'Prior revision',9,'f'.repeat(40)]]) {
    const metadata = { id, repository, head:revision, pr, title, started: Date.now(), count: 1, failed: 0 };
    const run = { started: Date.now(), elapsed: 800, driver: 'playwright', matched: true, video,
      steps: [{ status: 'passed', line: 4 }], outcome: 'passed', responses: [], calls: [], trace: 'a'.repeat(64) };
    const test = { title, steps: ['Read receipt'], handlers: ['read'], markdown: '## Expected Outcome\n- Receipt',
      driver: 'export function read() {}', injection: 'export function handle() {}', runs: [run] };
    store.put('run:' + id, JSON.stringify({ ...metadata, build: head, cases: [test] }), { metadata, expirationTtl: 3600 });
  }
  process.env.VITE_SUPABASE_URL = origin;
  process.env.VITE_SUPABASE_ANON_KEY = 'test';
  const output = await build({ logLevel: 'error', build: { write: false } });
  const assets = new Map(output.output.map(file => ['/' + file.fileName, file]));
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const auth = 'Bearer ' + token;
  const attempts = [], commands = [], catalog = [];
  const library = testLibrary(repository, head);
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), origin + '/api/workspaces');
    assert.equal(init.headers.Authorization, auth);
    return Response.json(accounts);
  };
  async function handle(route) {
    const r = route.request();
    const url = new URL(r.url()), path = url.pathname;
    if (url.origin !== origin) return route.abort();
    assert(!r.url().includes(token));
    if (path === '/auth/v1/signup') return route.fulfill({ json: {
      access_token: token, expires_in: 3600, token_type: 'bearer', refresh_token: 'refresh', user,
    } });
    if (path === '/auth/v1/logout') return route.fulfill({ status: 204 });
    if (path === '/api/workspaces') return route.fulfill({ json: accounts });
    if (path === '/api/workspaces/' + other.id + '/select') {
      accounts.selected_workspace_id = other.id;
      return route.fulfill({ json: {} });
    }
    if (path.startsWith('/qa/workspace/')) {
      const request = new Request(r.url(), { method: r.method(), headers: await r.allHeaders(), body: r.postDataBuffer() });
      const res = await workspaceDashboard(request, { origin, workspaceId: workspace.id }, (req, role) => {
        assert.equal(req.headers.get('authorization'), null);
        if (role !== 'shell') attempts.push(role);
        if (path === '/qa/workspace/api/library') return library(req, role);
        return site.fetch(req, { WORKSPACE_ROLE: role, REPOSITORY: repository, RECORDINGS: store,
          CONTROL: { fetch: async (r) => {
            if (r.method==='POST') {
              commands.push(await r.json());
              return Response.json({error:'Test controller'},{status:409});
            }
            return Response.json({ online: true, catalog, progress: {} });
          } } });
      });
      return route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
    }
    if (path === '/session' || path.startsWith('/session/') || path === '/api/qa') errors.push('Unexpected standalone access');
    if (path.startsWith('/api/')) return route.fulfill({ json: { agents: [], findings: [] } });
    const file = assets.get(['/explorer', '/auth/callback'].includes(path) ? '/index.html' : path);
    if (!file) return route.fulfill({ status: 404 });
    const contentType = file.type === 'chunk' ? 'text/javascript' : file.fileName.endsWith('.css') ? 'text/css' : file.fileName.endsWith('.svg') ? 'image/svg+xml' : 'text/html';
    return route.fulfill({ contentType, body: file.code ?? file.source });
  }
  await page.route('**/*', handle);

  const url = origin + '/explorer?twright=runs&run=' + first + '#tab=markdown';
  const dashboard = page.frameLocator('iframe.twright-runs');
  const view = (id) => dashboard.locator('#' + id);
  page.setDefaultTimeout(8000);
  await page.goto(url);
  await expect(page.locator('#signupEmail')).toBeVisible();
  assert.equal(attempts.length, 0);
  await page.fill('#signupEmail', user.email);
  await page.fill('#signupPassword', 'test-password');
  await page.press('#signupPassword', 'Enter');
  await expect(view('markdown-source')).toContainText('Receipt');
  await expect(page).toHaveURL(url);
  await expect(page.getByRole('button', { name: 'Runs', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(dashboard.locator('#auth, #logout')).toHaveCount(0);
  await expect(view('new-run')).toBeVisible();
  await dashboard.getByRole('tab', { name: 'Replay' }).click();
  await expect.poll(() => dashboard.locator('video').evaluate(v => v.readyState)).toBeGreaterThan(0);
  await expect(view('history')).toBeHidden();
  await page.getByRole('button', { name: 'Runs', exact: true }).click();
  await page.getByText('Manual · Review total').click();
  await expect(view('title')).toHaveText('Review total');
  await expect(page).toHaveURL(origin + '/explorer?twright=runs&run=' + second);
  await page.goBack();
  await expect(page.getByText('Manual · Review total')).toBeVisible();
  await page.goBack();
  await expect(view('title')).toHaveText('Show receipt');
  await page.reload();
  await expect(view('title')).toHaveText('Show receipt');
  await page.getByRole('button', { name: 'Traces', exact: true }).click();
  await expect(page.locator('iframe.twright-runs')).toHaveCount(0);
  await page.getByRole('button', { name: 'Runs', exact: true }).click();
  await expect(page.getByText('Manual · Show receipt')).toBeVisible();
  await page.getByRole('link', {name:'New QA run'}).click();
  await expect(view('launch')).toBeVisible();
  await expect(view('submit-run')).toBeDisabled();
  await expect(view('publish')).toBeHidden();
  await view('dismiss').click();
  catalog.push({repository, targets:[{kind:'pr',ref:'10',head,label:'Ready for review'}]});
  await verifyLibrary(page, repository, head, commands);
  await page.getByRole('button', { name: 'Runs', exact: true }).click();
  await page.getByText('Manual · Show receipt').click();
  await expect(view('title')).toBeVisible();
  workspace.role = 'member';
  await page.reload();
  await expect(view('title')).toBeVisible();
  await expect(view('new-run')).toBeHidden();
  assert(attempts.includes('member'));
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.locator('iframe.twright-runs').evaluate(el => el.clientWidth)).toBeGreaterThan(300);
  await expect.poll(() => dashboard.locator('body').evaluate(el => el.scrollWidth <= innerWidth)).toBe(true);
  const otherTab = await page.context().newPage();
  await otherTab.route('**/*', handle);
  await otherTab.goto(url);
  await expect(otherTab.frameLocator('iframe.twright-runs').locator('#title')).toBeVisible();
  await page.locator('.workspace-trigger').click();
  await page.locator('.workspace-option').filter({ hasText: other.name }).click();
  await expect(page.getByText('Twright runs are unavailable in this workspace')).toBeVisible();
  await expect(page.locator('iframe.twright-runs')).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.locator('#signupEmail')).toBeVisible();
  await expect(otherTab.locator('#signupEmail')).toBeVisible();
  await expect(otherTab.locator('iframe.twright-runs')).toHaveCount(0);
  await page.goBack();
  await expect(page.locator('#signupEmail')).toBeVisible();
  await expect(page.locator('iframe.twright-runs')).toHaveCount(0);
  assert.deepEqual(errors, []);
  console.log('Blackbox login, deep link, session reuse, playback, history, Git folders, scoped runs, test drafts, multiple repositories, permissions, workspace changes and logout passed.');
} finally {
  globalThis.fetch = original;
  store.db.close();
  await browser.close();
  await rm(directory, { recursive: true, force: true });
}
