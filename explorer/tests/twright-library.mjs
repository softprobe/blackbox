import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';

// Local provider fixtures. The login, Explorer, workspace gate and Watch are real.
export function testLibrary(defaultRepo, head) {
  const shared = 'orders/refunds/declined.flow.md';
  const file = (path, name) => ({
    path,
    markdown:
      '---\nname: "' +
      name +
      '"\n---\n## Steps\n1. Request a refund.\n## Expected Outcome\n- Show a receipt.\n',
  });
  const branches = new Map([
    [
      'main',
      {
        files: [
          file(shared, 'Refund declined'),
          file('orders/sale.flow.md', 'Confirm sale'),
          file('search/filter.flow.md', 'Filter results'),
        ],
        changes: [],
        sha: head,
      },
    ],
  ]);
  const published = new Map();
  const repositories = [defaultRepo, 'other/api'].map((repo, index) => ({
    repo,
    defaultBranch: 'main',
    branches: ['main'],
    write: !index,
    run: !index,
    connected: true,
    driver: 'Browser',
    target: 'Preview',
    review: 'manual',
    root: 'twright/flows',
  }));
  const expected = { case: 1, suite: 2, all: 3 };
  return async function handle(request, role) {
    const input = await request.json();
    const { action, repo, scope, path, ref } = input;
    const tree = branches.get(ref);
    assert.equal(role, 'owner');
    switch (action) {
      case 'repositories':
        return Response.json({ repositories, admin: true });
      case 'reviews':
        return Response.json({
          reviews: [
            {
              number: 9,
              head,
              base: 'b'.repeat(40),
              title: repo + ' update',
              state: 'open',
              updatedAt: new Date().toISOString(),
              author: 'viewer',
              url: 'https://github.com/' + repo + '/pull/9',
              checks: [{ name: 'Web CI', status: 'queued', url: 'https://github.com/' + repo + '/runs/1' }],
              comments: [],
            },
          ],
        });
      case 'tree':
        return Response.json(
          repo === defaultRepo
            ? { ...tree, ref }
            : { ref, sha: head, files: [file(shared, 'External service')], changes: [] },
        );
      case 'runs':
        return Response.json({ runs: [...published.values()].filter((run) => run.repo === repo) });
      case 'result':
        return Response.json({ run: published.get(input.id) });
      case 'save': {
        assert.equal(input.operation, 'fork');
        assert.equal(input.sourcePath, shared);
        const next = 'test/branch';
        repositories[0].branches.push(next);
        branches.set(next, {
          sha: 'c'.repeat(40),
          files: [...tree.files, { path, markdown: input.markdown }],
          changes: [{ path, status: 'added' }],
        });
        return Response.json({ ref: next, sha: 'c'.repeat(40) });
      }
      case 'preview':
      case 'run': {
        assert.equal(repo, defaultRepo);
        assert.equal(input.sha, head);
        assert.equal(input.ref, 'main');
        const files = tree.files
          .filter((f) => scope === 'all' || f.path === path || f.path.startsWith(path + '/'))
          .map((f) => ({
            path: f.path,
            status: 'passed',
            checks: [{ check: 'confirmation', status: 'passed' }],
          }));
        assert.equal(files.length, expected[scope]);
        const plan = { repo, scope, path, ref, files, sha: head, driver: 'Browser', target: 'Preview' };
        if (action === 'preview') return Response.json(plan);
        const id = randomUUID();
        published.set(id, { ...plan, id, status: 'passed', createdAt: new Date().toISOString() });
        return Response.json({ id });
      }
      default:
        throw Error('Unexpected request ' + action);
    }
  };
}

export async function verifyLibrary(page, repo) {
  const button = (name) => page.getByRole('button', { name, exact: true });
  const choose = (name) => page.locator('.qa-page a').filter({ hasText: name }).first().click();
  const located = page.locator('.qa-page');
  const checkWidth = async () =>
    expect(await located.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  const confirm = async (n) => {
    await expect(page.getByRole('dialog')).toContainText(n + (n === 1 ? ' case selected' : ' cases selected'));
    await button('Start run').click();
    await expect(located).toContainText(n + ' selected');
    await expect(located.locator('.qa-list > details')).toHaveCount(n);
    await located.locator('.qa-list > details > summary').first().click();
    await expect(located.getByText('confirmation').first()).toBeVisible();
    await choose('Browse flows');
  };
  await button('Test flows').click();
  await expect(located.locator('.qa-list .qa-title')).toHaveCount(3);
  await checkWidth();
  await button('Run all 3').click();
  await confirm(3);
  await choose('orders');
  await page.getByLabel('Find flows').fill('declined');
  await expect(located).toContainText('1 of 2 shown');
  await button('Run suite · 2').click();
  await confirm(2);
  await choose('Refund declined');
  await button('Run case').click();
  await confirm(1);
  await choose('Refund declined');
  await button('Fork').click();
  await page.getByLabel('Path within the suite').fill('orders/retry/alternate.flow.md');
  await button('Save to draft').click();
  await expect(located).toContainText('alternate.flow.md');
  await choose('Proposed changes');
  await expect(located).toContainText('added');
  await expect(button('Create test PR')).toBeVisible();
  await page.getByLabel('Test revision').selectOption('main');
  await expect(located.locator('.qa-list .qa-title')).toHaveCount(3);
  await page.getByLabel('Test repository').selectOption('other/api');
  await expect(located).toContainText('External service');
  await expect(located).not.toContainText('Refund declined');
  await expect(button('＋ New flow')).toHaveCount(0);
  await expect(located.locator('.qa-list').getByText('Not run')).toBeVisible();
  await button('Pull requests').click();
  await choose('other/api update');
  await expect(located).toContainText('Web CI');
  await button('Repositories').click();
  await choose(repo);
  await expect(located).toContainText('Test configuration');
  await button('Connections').click();
  await expect(button('Pause')).toHaveCount(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await button('Test flows').click();
  await expect(button('Run all 3')).toBeVisible();
  await checkWidth();
  await page.setViewportSize({ width: 1280, height: 720 });
}
