import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { CursorApiError } from '../src/cursor-cloud.js';
import { connect } from '../src/github-app.js';
import { explore, runQA, validateProbe } from '../src/github-qa.js';
import { automaticReview, publishBlockedReview } from '../src/github-review.js';
import { QaStore } from '../src/qa-store.js';
import type { Live } from '../src/qa-suite.js';

vi.mock('../src/github-app.js', () => ({ connect: vi.fn() }));
afterEach(() => vi.resetAllMocks());

const repository = 'acme/travel';
const pr = 8;
const head = 'd'.repeat(40);
const base = 'f'.repeat(40);
const origin = 'https://blackbox.example';
const dashboard = origin + '/explorer?twright=runs&run=' + '9'.repeat(32);
const check = 'https://github.com/' + repository + '/runs/';
const path = 'twright/regressions/' + '0'.repeat(16);
const signal = new AbortController().signal;
const profile = {
  repository,
  revision: 'head',
  roots: ['app'],
  source: ['app/filter.ts'],
  command: ['unused'],
  guide: 'test',
};
const source = {
  markdown:
    '---\nname: Restore a booking\n---\n\n## Steps\n1. Retrieve the booking.\n\n## Expected Outcome\n- Show a ticket.',
  visible: 'Ticket',
  driver: 'export async function retrieve() { return "private-code" }',
  injection: 'export function handle() {}',
  handlers: ['retrieve'],
  deliveries: [{ operation: 'retrieve', outcome: 200 }],
};
const probe = validateProbe(source);
const first = {
  verdict: 'mismatch' as const,
  build: head,
  session: 'private-session',
  trace: '1'.repeat(64),
  facts: {
    status: 200,
    modal: 'No tickets',
    upstream: probe.deliveries,
    errors: ['private-error'],
    exception: 'private-exception',
  },
  deliveries: [{ selected: 'a'.repeat(64), delivered: 'a'.repeat(64), traceId: '3'.repeat(32) }],
};
const report = {
  repository,
  pr,
  head,
  base,
  build: head,
  check: check + 11,
  origins: [path],
  entries: [{ probe, first }],
};

function github() {
  const state = {
    draft: true,
    head,
    base,
    ref: 'twright/regression-7-abcdef',
    owner: 20,
    appId: 20,
    body: '',
    posted: 0,
    patched: 0,
    checks: [] as { conclusion: string; output: { summary: string } }[],
    read: () => {},
  };
  const comment = () => ({
    id: 42,
    issue_url: 'https://api.github.com/repos/' + repository + '/issues/' + pr,
    performed_via_github_app: { id: state.owner },
    user: { login: 'twright[bot]' },
    body: state.body,
  });
  const query = vi.fn(async (url: string, method = 'GET', input?: unknown) => {
    if (url === '/pulls/8')
      return {
        number: pr,
        state: 'open',
        draft: state.draft,
        head: { ref: state.ref, sha: state.head, repo: { full_name: repository } },
        base: { sha: state.base },
      };
    if (url === '/check-runs' && method === 'POST') return { id: 11, html_url: check + 11 };
    if (url.startsWith('/check-runs/')) {
      if (method === 'PATCH') state.checks.push(input as (typeof state.checks)[number]);
      return { app: { id: state.appId }, head_sha: head, external_id: 'twright/qa/8/' + head + '/head' };
    }
    if (url.startsWith('/issues/8/comments?')) return state.body ? [comment()] : [];
    if (url === '/issues/comments/42' && method === 'GET') {
      state.read();
      return comment();
    }
    if (url === '/issues/8/comments' && method === 'POST') state.posted++;
    else if (url === '/issues/comments/42' && method === 'PATCH') state.patched++;
    else if (url === '/git/trees/' + head + '?recursive=1')
      return {
        truncated: false,
        tree: [
          { path: 'app', sha: head },
          { path: 'app/filter.ts', sha: head },
        ],
      };
    else if (url === '/compare/' + base + '...' + head) return { files: [] };
    else if (url === '/contents/app/filter.ts?ref=' + head)
      return { encoding: 'base64', sha: head, content: Buffer.from('source').toString('base64') };
    else if (url.includes('/check-runs?')) return { check_runs: [] };
    else throw Error('Unexpected ' + method + ' ' + url);
    state.body = (input as { body: string }).body;
    return comment();
  });
  vi.mocked(connect).mockResolvedValue({ app: { appId: 20, slug: 'twright', key: '' }, query } as unknown as Awaited<
    ReturnType<typeof connect>
  >);
  return state;
}

const blocked = (id = 10) =>
  publishBlockedReview('credentials', { repository, pr, head, base, check: check + id }, origin, signal, true);
const saved = () => automaticReview('credentials', repository, report, dashboard, signal, true);

it('serializes duplicate deliveries and updates one owned quota notice with genuine saved evidence', async () => {
  const state = github();
  await Promise.all([blocked(), blocked()]);
  expect(state.posted).toBe(1);
  expect(state.patched).toBe(0);
  expect(state.body).toContain('usage limit');
  expect(state.body).not.toMatch(/failed|passed|\/runs&run=/);
  await saved();
  await saved();
  expect(state.posted).toBe(1);
  expect(state.patched).toBe(1);
  expect(state.body).toContain('1 saved');
  expect(state.body).toContain('Visible text “No tickets”');
  expect(state.body).toContain('Retrieve the booking.');
  expect(state.body).toContain(dashboard + '#case=1');
  expect(state.body).toContain(head);
  expect(state.body).toContain(base);
  expect(state.body).not.toMatch(/private-|New regression|Review regression PR|usage limit/);
  expect(vi.mocked(connect).mock.calls.every(([, , permissions]) => permissions.contents === 'read')).toBe(true);
  await expect(blocked()).rejects.toThrow('newer');
  expect(state.patched).toBe(1);
});

it.each([
  'head',
  'base',
  'draft',
  'owner',
  'body',
] as const)('revalidates %s immediately before an edit', async (field) => {
  const state = github();
  await blocked();
  state.read = () => {
    if (field === 'head' || field === 'base') state[field] = 'b'.repeat(40);
    if (field === 'draft') state.draft = false;
    if (field === 'owner') state.owner = 21;
    if (field === 'body') state.body += 'manual edit';
  };
  await expect(saved()).rejects.toThrow(/Stale|changed/);
  expect(state.posted).toBe(1);
  expect(state.patched).toBe(0);
});

it('rejects a different App check, unauthorized drafts, recursive authoring and malicious dashboard URLs', async () => {
  const state = github();
  state.appId = 21;
  await expect(saved()).rejects.toThrow();
  state.appId = 20;
  await expect(automaticReview('credentials', repository, report, dashboard, signal)).rejects.toThrow('Stale');
  await expect(
    automaticReview('credentials', repository, { ...report, origins: ['Cursor'] }, dashboard, signal, true),
  ).rejects.toThrow('cannot author');
  await expect(
    automaticReview('credentials', repository, report, dashboard + ') @all', signal, true),
  ).rejects.toThrow();
  expect(state.posted).toBe(0);
});

it.each([
  'quota',
  'empty',
  'blocked',
  'private',
] as const)('handles %s through the integrated runQA launch', async (kind) => {
  const state = github();
  state.ref = 'feature';
  state.draft = kind !== 'private';
  const temp = await mkdtemp(join(tmpdir(), 'review-test-'));
  try {
    await writeFile(join(temp, 'profile.json'), JSON.stringify(profile));
    const args = [
      '--credentials=app',
      '--profile=' + join(temp, 'profile.json'),
      '--pr=8',
      '--goal=Review',
      '--out=' + temp,
    ];
    if (kind !== 'private') args.push('--publish');
    const ask = vi.fn(async () => {
      if (kind === 'blocked') throw Error('private-details');
      if (kind === 'quota') throw new CursorApiError(400, 'Cursor Cloud reached its usage limit. private-details');
      return { reuse: [], additions: [] };
    });
    const run = runQA(
      args,
      {
        signal,
        strategy: 'extend',
        expectedHead: head,
        expectedBase: base,
        publishDraft: state.draft ? true : undefined,
        update: () => {},
        cloud: { trackCheck: vi.fn(), workspace: { ask, close: vi.fn(async () => {}) } } as unknown as Live['cloud'],
      },
      origin,
    );
    if (kind === 'quota') await expect(run).rejects.toThrow('Cursor Cloud API');
    else if (kind === 'blocked') await expect(run).rejects.toThrow('private-details');
    else await run;
    expect(state.posted).toBe(kind === 'private' ? 0 : 1);
    if (kind === 'private') expect(state.checks).toHaveLength(0);
    else {
      expect(state.checks[0]?.conclusion).toBe(kind === 'empty' ? 'neutral' : 'failure');
      expect(state.body).toContain(
        kind === 'quota' ? 'usage limit' : kind === 'empty' ? 'No applicable test' : 'could not verify a result',
      );
      expect(state.body).not.toContain('private-details');
      expect(state.body).toContain(origin + '/explorer?twright=pulls');
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

it('allows a planned test update to preserve the original spec while replacing the driver', async () => {
  const ask = vi.fn(async () => ({
    run: { ...source, driver: 'export async function retrieve() { return "observed" }' },
  }));
  const results = await explore(profile, 'update', { files: {}, diff: [] }, async () => first, ask, {
    objectives: ['Repair the locator'],
    existing: [probe.markdown],
    replacements: [probe],
    next: () => {},
    message: () => {},
  });
  expect(results[0]?.probe.markdown).toBe(probe.markdown);
  expect(results[0]?.probe.driver).toContain('observed');
});

it('omits credential-like text and raw exceptions while linking only approved source locations', async () => {
  const state = github();
  state.ref = 'feature';
  const unsafe = {
    ...report,
    reason: { file: 'app/filter.ts', line: 4, hypothesis: 'private-code' },
    sources: ['app/filter.ts'],
    entries: [{ probe, first: { ...first, facts: { ...first.facts, modal: 'Bearer private-credential' } } }],
  };
  await automaticReview('app', repository, unsafe, dashboard, signal, true);
  expect(state.body).toContain('/blob/' + head + '/app/filter.ts#L4');
  expect(state.body).not.toContain('private-');
});

it('quotes the expected outcome after blank lines and reports the discrepancy rather than page headings', async () => {
  const state = github();
  const contract = validateProbe({ ...source, markdown: source.markdown.replace('Outcome\n-', 'Outcome\n\n-') });
  const observation = {
    ...first,
    facts: { ...first.facts, exception: null, modal: 'Welcome Orders Help Settings', business: 'TICKETED' },
  };
  await automaticReview(
    'credentials',
    repository,
    { ...report, entries: [{ probe: contract, first: observation }] },
    dashboard,
    signal,
    true,
  );
  expect(state.body).toContain('**Expected** · Show a ticket.');
  expect(state.body).toContain('The browser did not show “Ticket”');
  expect(state.body).toContain('Service status “TICKETED”');
  expect(state.body).not.toMatch(/--- name|Welcome Orders Help Settings/);
  expect(state.body).toContain('application PR #7');
});

it('links an earlier published failure at the exact application revision when the new review is blocked', async () => {
  const store = new QaStore(':memory:');
  try {
    const id = 'b'.repeat(32);
    const record = {
      id,
      repository,
      pr: 12,
      comment: 123,
      head: 'c'.repeat(40),
      cases: [{ failed: true, origin: path, runs: [{ matched: false }, { base: head, matched: false }] }],
    };
    const put = (row: unknown, expirationTtl = 60) => store.put('run:' + id, JSON.stringify(row), { expirationTtl });
    for (const row of [
      { ...record, comment: undefined },
      { ...record, repository: 'other/repo' },
      { ...record, cases: [{ ...record.cases[0], runs: [{ base: head, matched: true }] }] },
    ]) {
      put(row);
      expect(store.publishedFailure(repository, head)).toBeUndefined();
    }
    put(record, -1);
    expect(store.publishedFailure(repository, head)).toBeUndefined();
    put(record);
    expect(store.publishedFailure(repository, base)).toBeUndefined();
    const previous = store.publishedFailure(repository, head);
    expect(previous).toEqual({ pr: 12, comment: 123, id, scenario: 1, attempt: 2 });
    const state = github();
    const review = () =>
      publishBlockedReview(
        'credentials',
        { repository, pr, head, base, check: check + 10 },
        origin,
        signal,
        true,
        'quota',
        previous,
      );
    await review();
    expect(state.body).not.toContain('Earlier saved test');
    const client = await connect('credentials', repository, {});
    vi.mocked(client.query)
      .mockImplementationOnce(async () => ({
        app: { id: 20 },
        head_sha: head,
        external_id: 'twright/qa/8/' + head + '/head',
      }))
      .mockImplementationOnce(async () => ({
        id: 123,
        issue_url: 'https://api.github.com/repos/' + repository + '/issues/12',
        user: { login: 'twright[bot]' },
        body: '[View run in Twright](' + origin + '/explorer?twright=runs&run=' + id + ')',
      }));
    await review();
    expect(state.body).toContain('usage limit');
    expect(state.body).toContain('Earlier saved test');
    expect(state.body).toContain('#case=1&attempt=2');
    expect(state.body).toContain('/pull/12#issuecomment-123');
    expect(state.posted).toBe(1);
  } finally {
    store.db.close();
  }
});
