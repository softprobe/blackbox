import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { connect } from '../src/github-app.js';
import { validateProbe } from '../src/github-qa.js';
import { automaticReview, readReport, review, selected, summary, watchReviews } from '../src/github-review.js';
import { pendingChecks } from '../src/qa-checks.js';
import { digest, hostVideos } from '../src/qa-hosting.js';
import { loadCase, regressionFiles } from '../src/qa-regression.js';
import { QaStore } from '../src/qa-store.js';
import { discoverSuite, planSuite } from '../src/qa-suite.js';

vi.mock('../src/github-app.js', () => ({ connect: vi.fn() }));
const repository = 'owner/shop';
const head = 'd'.repeat(40),
  base = 'e'.repeat(40),
  saved = '3'.repeat(40);
const probe = validateProbe({
  markdown: '---\nname: Try a lookup\n---\n\n## Steps\n1. Search.\n\n## Expected Outcome\n- Show a receipt.',
  visible: 'Receipt',
  driver: 'export async function lookup() {}',
  injection: 'export function handle() {}',
  handlers: ['lookup'],
  deliveries: [{ operation: 'search', outcome: 200 }],
});
const first = {
  verdict: 'matched',
  session: 'private-session',
  trace: 'a'.repeat(64),
  facts: { status: 200, modal: 'Receipt', upstream: probe.deliveries, errors: ['private-error'] },
  deliveries: [{ selected: 'c'.repeat(64), delivered: 'c'.repeat(64), traceId: 'b'.repeat(32) }],
};
const report = {
  pr: 22,
  repository,
  head,
  build: head,
  check: 'https://github.com/' + repository + '/runs/902',
  entries: [{ probe, first }],
};
let root: string;
let dir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'review-'));
  dir = await mkdtemp(join(root, head.slice(0, 10) + '-'));
  await writeFile(join(dir, 'report.json'), JSON.stringify(report));
  vi.mocked(connect).mockReset();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});
it('recovers only the interrupted App check and retries without overwriting completed results', async () => {
  const file = join(root, 'qa.sqlite');
  const store = new QaStore(file);
  const checks = pendingChecks(store.db, 'app.json', repository);
  const external = 'twright/qa/22/' + head + '/head';
  const job = { id: 'one', head };
  checks.track(job, { id: 901, external });
  checks.track(job, null);
  checks.track({ ...job, id: 'two' }, { id: 902, external });
  checks.track({ ...job, id: 'three' }, { id: 903, external });
  store.db.close();

  const restarted = new QaStore(file);
  const pending = pendingChecks(restarted.db, 'app.json', repository);
  const active = { id: 902, external_id: external, head_sha: head, app: { id: 1 }, status: 'in_progress' };
  const query = vi
    .fn()
    .mockResolvedValueOnce({ ...active, app: { id: 2 } })
    .mockResolvedValueOnce({ ...active, head_sha: base })
    .mockResolvedValueOnce({ ...active, external_id: 'other' })
    .mockResolvedValueOnce(active)
    .mockRejectedValueOnce(Error('interrupted'))
    .mockResolvedValueOnce(active)
    .mockResolvedValueOnce({ ...active, status: 'completed', conclusion: 'cancelled' })
    .mockResolvedValueOnce({ ...active, id: 903, status: 'completed', conclusion: 'success' });
  vi.mocked(connect).mockResolvedValue({ app: { appId: 1, key: '', slug: 'twright' }, query, graphql: vi.fn() });
  try {
    for (let i = 0; i < 4; i++) await expect(pending.recover()).rejects.toThrow();
    await pending.recover();
    await pending.recover();
    expect(connect).toHaveBeenCalledWith('app.json', repository, { checks: 'write' });
    const cancel = [
      '/check-runs/902',
      'PATCH',
      expect.objectContaining({ status: 'completed', conclusion: 'cancelled' }),
    ];
    expect(query.mock.calls.filter(([, method]) => method === 'PATCH')).toEqual([cancel, cancel]);
    expect(query.mock.calls.map(([path]) => path)).toEqual([...Array(7).fill('/check-runs/902'), '/check-runs/903']);
  } finally {
    restarted.db.close();
  }
});

function github() {
  const state = {
    body: '',
    author: 'twright[bot]',
    permission: 'write',
    head,
    pr: 0,
    comments: 0,
    branch: '',
    draft: false,
    editor: 'sam',
    tree: [] as { path: string; content: string }[],
  };
  const comment = () => ({
    id: 19,
    node_id: 'message',
    user: { login: state.author },
    issue_url: 'https://api.github.com/repos/' + repository + '/issues/22',
    html_url: 'https://github.com/' + repository + '/pull/22#issuecomment-19',
    body: state.body,
  });
  const query = vi.fn(async (path: string, method = 'GET', raw?: unknown) => {
    const input = raw as { body: string; tree: typeof state.tree; ref: string; base: string };
    if (path === '/pulls/22')
      return {
        state: 'open',
        draft: state.draft,
        base: { sha: base },
        head: { ref: 'feature', sha: state.head, repo: { full_name: repository } },
      };
    if (path === '/pulls/23')
      return {
        state: 'open',
        base: { ref: 'feature', sha: head },
        head: { sha: saved, repo: { full_name: repository } },
      };
    if (path === '/git/commits/' + saved) return { parents: [{ sha: head }] };
    if (path.startsWith('/contents/')) {
      const file = state.tree.find((t) => path === '/contents/' + t.path + '?ref=' + saved)!;
      return { type: 'file', encoding: 'base64', content: Buffer.from(file.content).toString('base64') };
    }
    if (path === '/check-runs/902')
      return {
        app: { id: 1 },
        head_sha: head,
        external_id: 'twright/qa/22/' + head + '/' + head,
        status: 'completed',
        conclusion: 'success',
      };
    if (path.startsWith('/issues/22/comments?')) return state.comments ? [comment()] : [];
    if (path === '/issues/22/comments' && method === 'POST') {
      state.comments++;
      state.body = input.body;
      return comment();
    }
    if (path === '/issues/comments/19') {
      if (method === 'PATCH') state.body = input.body;
      return comment();
    }
    if (path === '/collaborators/sam/permission')
      return { permission: state.permission, user: { login: 'sam', type: 'User' } };
    if (path.startsWith('/pulls?state=all'))
      return state.pr ? [{ number: 23, base: { ref: 'feature' }, head: { repo: { full_name: repository } } }] : [];
    if (path === '/git/commits/' + head) return { tree: { sha: '1'.repeat(40) } };
    if (path === '/git/trees') {
      state.tree = input.tree;
      return { sha: '2'.repeat(40) };
    }
    if (path.startsWith('/git/matching-refs/heads/')) return [];
    if (path === '/git/commits') return { sha: '3'.repeat(40) };
    if (path === '/git/refs') {
      state.branch = input.ref;
      return {};
    }
    if (path === '/pulls' && method === 'POST') {
      state.pr++;
      expect(input.base).toBe('feature');
      return { number: 23 };
    }
    throw Error('Unexpected request ' + path);
  });
  vi.mocked(connect).mockImplementation(async (_file, repo, permissions) => {
    expect(repo).toBe(repository);
    expect(permissions).not.toHaveProperty('actions');
    return {
      app: { appId: 1, slug: 'twright', key: '' },
      query,
      graphql: async () => ({ data: { node: { body: state.body, editor: { login: state.editor } } } }),
    };
  });
  return state;
}
const run = () => review('app', repository, dir);
it('posts once and a maintainer click opens exactly one four-file PR even after restart', async () => {
  const state = github();
  await run();
  await run();
  expect(state.body).toContain('Add as regression test');
  expect(state.body).not.toMatch(/private-session|private-error|function lookup|function handle/);
  expect(state.pr).toBe(0);
  state.body = state.body.replace('[ ]', '[x]');
  const snapshot = await readFile(join(dir, 'review.json'));
  const approved = state.body;
  await watchReviews('app', repository, root);
  expect(state.body).toContain('Review regression PR #23');
  await run();
  await writeFile(join(dir, 'review.json'), snapshot);
  state.body = approved;
  await run();
  expect(state.pr).toBe(1);
  expect(state.comments).toBe(1);
  expect(state.branch).toMatch(/^refs\/heads\/twright\/regression-22-/);
  expect(state.tree).toHaveLength(4);
  const directory = state.tree[0]!.path.split('/').slice(0, -1).join('/');
  const result = await loadCase(
    async (path) => {
      const file = state.tree.find((f) => path === '/contents/' + f.path + '?ref=' + head)!;
      return { type: 'file', encoding: 'base64', content: Buffer.from(file.content).toString('base64') };
    },
    head,
    directory,
  );
  expect(validateProbe(result)).toEqual(probe);
  expect(state.tree.map((t) => t.content)).toEqual(Object.values(regressionFiles(probe)));
});
it.each([
  'stale',
  'outsider',
  'forged',
  'changed',
  'draft',
  'case',
  'bot',
])('rejects %s approval before requesting contents write', async (kind) => {
  const state = github();
  await run();
  state.body = state.body.replace('[ ]', '[x]');
  if (kind === 'stale') state.head = '9'.repeat(40);
  if (kind === 'outsider') state.permission = 'read';
  if (kind === 'forged') state.author = 'fake[bot]';
  if (kind === 'changed') state.body += ' extra text';
  if (kind === 'draft') state.draft = true;
  if (kind === 'bot') state.editor = 'untrusted[bot]';
  if (kind === 'case')
    await writeFile(
      join(dir, 'report.json'),
      JSON.stringify({ ...report, entries: [{ first, probe: { ...probe, driver: 'edited' } }] }),
    );
  await expect(run()).rejects.toThrow();
  expect(vi.mocked(connect).mock.calls.every((c) => c[2].contents === 'read')).toBe(true);
  expect(state.pr).toBe(0);
});
it('accepts verified failures on the head and rejects invalid archived evidence and external links', () => {
  const failed = { ...first, verdict: 'mismatch', facts: { ...first.facts, modal: 'Missing receipt' } };
  const single = readReport({ ...report, entries: [{ probe, first: failed }] }, repository);
  expect(summary(single, [])).toContain('**Failed**');
  expect(() =>
    readReport(
      { ...report, base, entries: [{ probe, first: failed, baseline: { ...first, build: base } }] },
      repository,
    ),
  ).toThrow('base comparison');
  expect(() => readReport({ ...report, entries: [{ probe, first: failed, repeat: failed }] }, repository)).toThrow(
    'Unverified',
  );
  expect(() => readReport({ ...report, check: 'https://other.org/runs/902' }, repository)).toThrow();
  const body = summary(readReport({ ...report, entries: [...report.entries, ...report.entries] }, repository), []);
  expect(selected(body, body.replace('[ ]', '[x]'), 2)).toEqual([0]);
  expect(selected(body, body.replaceAll('[ ]', '[x]'), 2)).toEqual([0, 1]);
});
it('refuses to upload to a public player or a different repository', async () => {
  const config = join(root, 'publisher.json');
  await writeFile(config, JSON.stringify({ origin: 'https://player.example', repository, token: 'q'.repeat(36) }), {
    mode: 0o600,
  });
  const folder = await mkdtemp(join(root, 'private-'));
  const video = Buffer.alloc(512);
  video.writeUInt32BE(0x1a45dfa3);
  const { mkdir } = await import('node:fs/promises');
  await mkdir(join(folder, 'run-1'));
  await writeFile(join(folder, 'run-1', 'video.webm'), video);
  const fetcher = vi.fn(
    async (_url: string, init: RequestInit) => new Response(null, { status: init.method === 'PUT' ? 201 : 200 }),
  );
  vi.stubGlobal('fetch', fetcher);
  await expect(hostVideos(folder, 'other/repo', config)).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
  await expect(hostVideos(folder, repository, config)).rejects.toThrow(/sign-in/);
  expect(fetcher.mock.calls[0]![1].headers).toBeUndefined();
  fetcher.mockImplementation(async (_url, init) => new Response(null, { status: init.method === 'PUT' ? 201 : 401 }));
  const links = await hostVideos(folder, repository, config);
  expect(links).toEqual([{ run: 1, url: 'https://player.example/watch/' + digest(video) }]);
  expect(fetcher.mock.calls.map((c) => c[1].method)).toEqual(['HEAD', 'HEAD', 'HEAD', 'PUT']);
  expect(await hostVideos(folder, repository, config)).toEqual(links);
  expect(fetcher.mock.calls.filter((c) => c[1].method === 'PUT')).toHaveLength(1);
});

it('links a verified dashboard once, restores the same comment and updates regression status', async () => {
  const state = github();
  const host = await import('../src/qa-hosting.js');
  const dashboard = await import('../src/qa-dashboard.js');
  const origin = 'https://review.example';
  const url = origin + '/runs/' + host.dashboardId(repository, head, report.check);
  vi.spyOn(host, 'hostVideos').mockResolvedValue([{ run: 1, url: origin + '/watch/' + digest('video') }]);
  const publish = vi.spyOn(dashboard, 'publishDashboard').mockResolvedValue(url);
  const sync = () => review('app', repository, dir, 'publisher');
  await sync();
  expect(state.body).toContain('[View run in Twright](' + url + ')');
  await rm(join(dir, 'review.json'));
  await sync();
  await sync();
  expect(publish).toHaveBeenCalledTimes(1);
  state.body = state.body.replace('[ ]', '[x]');
  await sync();
  expect(publish.mock.lastCall?.[5]?.body).toContain('Review regression PR #23');
  expect(state.body.split(url)).toHaveLength(2);
  expect(state.pr).toBe(1);
  expect(state.comments).toBe(1);
});

it.each([
  'matched',
  'mismatch',
])('publishes two distinct tests in a single PR and replays saved files with a %s base', async (verdict) => {
  const state = github();
  const other = {
    ...probe,
    markdown: probe.markdown.replace('Try a lookup', 'Try a second order').replace('Search.', 'Search again.'),
    title: 'Try a second order',
    steps: ['Search again.'],
    driver: 'export async function lookup(){return "Order lookup"}',
  };
  const failed = { ...first, verdict: 'mismatch', facts: { ...first.facts, modal: 'Missing receipt' } };
  const repeat = {
    ...failed,
    trace: '2'.repeat(64),
    session: 'repeat',
    deliveries: [{ ...first.deliveries[0], traceId: 'c'.repeat(32) }],
  };
  const baseline = {
    ...failed,
    build: base,
    verdict,
    trace: '3'.repeat(64),
    session: 'base',
    deliveries: [{ ...first.deliveries[0], traceId: 'e'.repeat(32) }],
  };
  const raw = {
    ...report,
    base,
    origins: ['Cursor', 'Cursor'],
    entries: [...report.entries, { first: failed, repeat, baseline, probe: other }],
  };
  const dashboard = 'https://qa.example/runs/' + 'b'.repeat(32);
  await expect(
    automaticReview(
      'app',
      repository,
      { ...raw, origins: ['Cursor', 'saved'] },
      dashboard,
      new AbortController().signal,
    ),
  ).rejects.toThrow('Incomplete');
  await expect(
    automaticReview('app', repository, { ...raw, base: head }, dashboard, new AbortController().signal),
  ).rejects.toThrow('base comparison');
  expect(vi.mocked(connect)).not.toHaveBeenCalled();
  expect(await automaticReview('app', repository, raw, dashboard, new AbortController().signal)).toEqual({
    comment: 19,
    testPR: 23,
  });
  expect(state.pr).toBe(1);
  expect(state.comments).toBe(1);
  expect(state.tree).toHaveLength(8);
  expect(state.body).toContain(verdict === 'matched' ? 'New regression' : 'Pre-existing failure');
  expect(state.body).toContain(dashboard);
  expect(state.body).toContain('https://github.com/' + repository + '/pull/23');
  expect(state.body).not.toMatch(
    /Add as regression test|private-session|private-error|function lookup|function handle/,
  );
  const { query } = await vi.mocked(connect).mock.results[0]!.value;
  const existing = await discoverSuite(
    query,
    saved,
    state.tree.map((t) => ({ path: t.path, sha: saved })),
  );
  const ask = vi.fn();
  const replay = await planSuite(existing, 'saved', 'Replay', [], {}, ask);
  expect(ask).not.toHaveBeenCalled();
  expect(replay.reuse.map((item) => item.probe)).toEqual([probe, other]);
});

it('publishes a saved failure without a generated test, baseline, or repository write token', async () => {
  const state = github();
  const failed = { ...first, verdict: 'mismatch', facts: { ...first.facts, modal: 'Missing receipt' } };
  const result = await automaticReview(
    'app',
    repository,
    { ...report, base, origins: ['twright/regressions/' + '1'.repeat(16)], entries: [{ probe, first: failed }] },
    'https://qa.example/runs/' + 'b'.repeat(32),
    new AbortController().signal,
  );
  expect(result.comment).toBe(19);
  expect(result.testPR).toBeUndefined();
  expect(state.pr).toBe(0);
  expect(state.body).toContain('**Failed**');
  expect(state.body).not.toMatch(/Add as regression|Compared with base|New regression/);
  expect(vi.mocked(connect).mock.calls.every((c) => c[2].contents === 'read')).toBe(true);
});

it('can publish one authorized test and report the head failure without attributing it to a specific change', async () => {
  const state = github();
  const failed = { ...first, verdict: 'mismatch', facts: { ...first.facts, modal: 'No receipt' } };
  const result = await automaticReview(
    'app',
    repository,
    { ...report, base, origins: ['Cursor'], entries: [{ probe, first: failed }] },
    'https://qa.example/runs/' + 'b'.repeat(32),
    new AbortController().signal,
  );
  expect(result).toEqual({ comment: 19, testPR: 23 });
  expect(state.tree).toHaveLength(4);
  expect(state.body).toContain('**Failed**');
  expect(state.body).not.toMatch(/New regression|Pre-existing failure|Compared with base/);
});
