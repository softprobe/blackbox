import { createHash, randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { connect } from '../src/github-app.js';
import { libraryExecution } from '../src/library-execution.js';
import { workspaceRepositories } from '../src/library-git.js';
import { createLibrary } from '../src/qa-library.js';
import { QaStore } from '../src/qa-store.js';

vi.mock('../src/github-app.js', () => ({ connect: vi.fn() }));
vi.mock('../src/library-execution.js', () => ({ ExecutionError: class extends Error {}, libraryExecution: vi.fn() }));
vi.mock('../src/workspace-reviews.js', () => ({ workspaceReviews: vi.fn() }));
const sha = '1'.repeat(40),
  treeSha = '2'.repeat(40),
  defaultBranch = 'main';
const repo = 'owner/web',
  other = 'owner/mobile',
  root = 'spec/twright/flows';
const runner = { repo: 'owner/workers', ref: 'verified', sha: '3'.repeat(40) };
const blackbox = {
  origin: 'https://blackbox.example',
  workspaceId: randomUUID(),
  repositories: [
    { repo, root, driver: 'Playwright', target: 'Web', write: true, runner },
    { repo: other, root: 'twright/flows', driver: 'Maestro', target: 'Mobile' },
  ],
};
const config = { blackbox, credentials: '/private/credentials', webhookBranchPrefix: 'qa/' };
const path = 'search/flights.flow.md',
  markdown = '---\nname: Flights\n---\n\n## Steps\n1. Open.\n\n## Expected Outcome\n- Page opens.\n';
const entry = { repo, ref: defaultBranch, sha };
const create = { action: 'save', operation: 'create', ...entry, path: 'new/flow.flow.md', markdown };
const fixture = () => {
  const store = new QaStore(':memory:');
  after.push(() => store.db.close());
  const service = createLibrary(store, config, repo);
  const state = { truncated: false, invalid: false, head: sha };
  const gitWrites: { path: string; method: string; body: any }[] = [];
  const heads = new Map<string, string>();
  const trees = new Map<string, Map<string, string>>();
  const blobs = new Map<string, string>();
  function oid(text: string) {
    const digest = createHash('sha1')
      .update('blob ' + Buffer.byteLength(text) + '\0' + text)
      .digest('hex');
    blobs.set(digest, text);
    return digest;
  }
  const source = new Map([
    [root + '/' + path, markdown],
    [root + '/search/sub/b.flow.md', markdown],
    [root + '/search/CONTEXT.md', 'ignore'],
    ['other/a.flow.md', 'secret'],
  ]);
  trees.set(sha, source);
  vi.mocked(connect).mockImplementation(async (_file, name) => {
    const query = async (url: string, method?: string, body?: any) => {
      if (method) gitWrites.push({ path: url, method, body });
      if (url === '') return { full_name: name, default_branch: defaultBranch, archived: false, disabled: false };
      if (url.startsWith('/git/ref/heads/')) {
        const ref = url.slice('/git/ref/heads/'.length);
        return { ref: 'refs/heads/' + ref, object: { sha: ref === defaultBranch ? state.head : heads.get(ref) } };
      }
      if (url.startsWith('/git/trees/')) {
        const key = url.split('/')[3]!.split('?')[0]!;
        const list =
          name === other
            ? new Map([['twright/flows/' + path, markdown.replace('Flights', 'Mobile')]])
            : trees.get(key)!;
        return {
          sha: key,
          truncated: state.truncated,
          tree: [
            { path: name === other ? 'twright/flows' : root, mode: '040000', type: 'tree', sha: treeSha },
            ...[...list.entries()].map(([path, text]) => ({
              path,
              mode: '100644',
              type: 'blob',
              size: text.length,
              sha: oid(text),
            })),
          ],
        };
      }
      if (url === '/git/trees') {
        const before = new Map(trees.get(body.base_tree));
        for (const f of body.tree) {
          if (f.sha === null) before.delete(f.path);
          else before.set(f.path, f.content);
        }
        const digest = oid(JSON.stringify([...before]));
        trees.set(digest, before);
        return { sha: digest };
      }
      if (url === '/git/commits') {
        const digest = oid(JSON.stringify(body));
        trees.set(digest, trees.get(body.tree)!);
        return { sha: digest };
      }
      if (url.startsWith('/git/refs')) {
        const ref = (body.ref ?? url.slice('/git/'.length)).slice('refs/heads/'.length);
        heads.set(ref, body.sha);
        return { ref: 'refs/heads/' + ref, object: { sha: body.sha } };
      }
      if (url === '/pulls') return { number: 42, head: { sha: heads.get(body.head), repo: { full_name: name } } };
      throw Error('unexpected request');
    };
    const graphql = async (q: string) => {
      const result = Object.fromEntries(
        [...q.matchAll(/f(\d+):object\(oid:"([a-f0-9]+)"\)/g)].map((m) => [
          'f' + m[1],
          { oid: m[2], isBinary: false, isTruncated: false, text: state.invalid ? 'wrong bytes' : blobs.get(m[2]!) },
        ]),
      );
      return { data: { repository: result } };
    };
    return {
      app: { appId: 2, slug: 'twright', key: 'redacted' },
      installation: { id: 23, app_id: 2, permissions: { contents: 'write', pull_requests: 'write' } },
      query,
      graphql,
    };
  });
  const send = async (input: object, role = 'admin') =>
    service.serve(
      new Request('https://blackbox.example/api/library', { method: 'POST', body: JSON.stringify(input) }),
      role,
    );
  const read = async (input: object, role = 'admin') => {
    const result = await send(input, role);
    expect(result.status).toBe(200);
    return result.json();
  };
  return { send, read, state, gitWrites, heads, source, store, service };
};
const after: (() => void)[] = [];
afterEach(() => {
  while (after.length) after.pop()!();
  vi.clearAllMocks();
});

it('limits each workspace to unique configured repositories and safe relative roots', () => {
  expect(workspaceRepositories.safeParse(blackbox.repositories).success).toBe(true);
  for (const root of ['../private', '/etc', 'ab//c', 'flows/../.github', 'foo\\bar', 'a/%2e%2e']) {
    expect(workspaceRepositories.safeParse([{ ...blackbox.repositories[0], root }]).success).toBe(false);
  }
  expect(
    workspaceRepositories.safeParse([
      ...blackbox.repositories,
      { ...blackbox.repositories[0], repo: repo.toUpperCase() },
    ]).success,
  ).toBe(false);
});

it('enumerates nested flows, keeps duplicate paths distinct across repos and refuses partial or mismatched Git data', async () => {
  const { send, read, state } = fixture();
  expect((await send({ action: 'tree', repo: 'outside/repo', ref: 'main' })).status).toBe(403);
  expect(connect).not.toHaveBeenCalled();
  const listing = await read({ action: 'repositories' });
  expect(listing.repositories).toMatchObject([
    { repo, branches: ['main'], write: true, run: true, reviewPrefix: 'qa/' },
    { repo: other, write: false, run: false },
  ]);
  expect(JSON.stringify(listing)).not.toContain('redacted');
  const tree = await read({ action: 'tree', repo, ref: 'main' }, 'member');
  expect(tree).toMatchObject({
    repo,
    treeSha,
    sha,
    root,
    files: [
      { path, markdown },
      { path: 'search/sub/b.flow.md', markdown },
    ],
  });
  expect(await read({ action: 'tree', repo: other, ref: 'main' })).toMatchObject({
    files: [{ path, markdown: markdown.replace('Flights', 'Mobile') }],
  });
  state.truncated = true;
  expect((await send({ action: 'tree', ...entry })).status).toBe(422);
  state.truncated = false;
  state.invalid = true;
  expect((await send({ action: 'tree', ...entry })).status).toBe(502);
});

it('saves isolated changes with a pinned base, no forced updates and a separate test PR', async () => {
  const { read, send, gitWrites, source } = fixture();
  const fork = await read({ ...create, operation: 'fork', sourcePath: path });
  expect(fork.ref).toMatch(/^twright\/flows-/);
  const edited = await read({ ...create, ...fork, operation: 'edit', markdown: markdown.replace('Flights', 'Search') });
  const moved = await read({
    ...create,
    ...edited,
    operation: 'move',
    path: 'search/edge/a.flow.md',
    sourcePath: create.path,
  });
  const tree = await read({ repo, action: 'tree', ref: moved.ref });
  expect(tree.changes).toEqual([{ path: 'search/edge/a.flow.md', status: 'added' }]);
  expect(tree.files).toHaveLength(3);
  expect(tree.files.find((f: any) => f.path === 'search/edge/a.flow.md').markdown).toContain('Search');
  expect(source.has(create.path)).toBe(false);
  expect((await read({ repo, action: 'tree', ref: 'main' })).files).toHaveLength(2);
  expect(gitWrites.filter((e) => e.method === 'PATCH')).toHaveLength(2);
  expect(
    gitWrites.filter((e) => e.method === 'PATCH').every((e) => e.body.force === false && e.path.endsWith(moved.ref)),
  ).toBe(true);
  expect((await send({ repo, ...fork, action: 'propose' })).status).toBe(409);
  for (let i = 0; i < 2; i++)
    expect(await read({ repo, ...moved, action: 'propose' })).toEqual({ pull: 'https://github.com/owner/web/pull/42' });
  expect(gitWrites.filter((e) => e.path === '/pulls')).toHaveLength(1);
  expect((await send({ repo, ...moved, action: 'run' })).status).toBe(403);
  expect(libraryExecution).not.toHaveBeenCalled();
});

it('does not write on an unauthorized operation, stale base, collision, invalid document or unsupported path', async () => {
  const { send, gitWrites, source } = fixture();
  source.set(root + '/blocked', 'file');
  for (const action of ['save', 'run', 'propose', 'policy'])
    expect((await send({ ...create, action }, 'member')).status).toBe(403);
  expect((await send({ ...create, repo: other })).status).toBe(403);
  expect((await send({ ...create, ref: 'new' })).status).toBe(403);
  expect((await send({ ...create, sha: 'a'.repeat(40) })).status).toBe(409);
  expect((await send({ ...create, path })).status).toBe(409);
  expect((await send({ ...create, path: 'blocked/a.flow.md' })).status).toBe(409);
  expect((await send({ ...create, path: '../a.flow.md' })).status).toBe(400);
  expect((await send({ ...create, markdown: 'bad' })).status).toBe(422);
  expect(gitWrites).toEqual([]);
});

it('uses the confirmed commit and trusted admin runner instead of client data', async () => {
  const { read, send } = fixture();
  vi.mocked(libraryExecution).mockResolvedValue({ id: 'example' } as never);
  expect((await send({ ...entry, action: 'run', sha: '4'.repeat(40) })).status).toBe(409);
  expect(libraryExecution).not.toHaveBeenCalled();
  await read({ ...entry, action: 'run', scope: 'all', path: '' });
  expect(libraryExecution).toHaveBeenCalledWith(
    expect.objectContaining({
      workspace: blackbox.workspaceId,
      runner,
      tree: expect.objectContaining({ repo, sha, root, treeSha, files: expect.any(Array) }),
    }),
  );
});

it('persists the manual switch for the configured review profile, independently of the Git library', async () => {
  const { read, send, store, service } = fixture();
  expect(service.automatic()).toBe(true);
  const request = { action: 'policy', review: 'manual', repo };
  expect((await send({ ...request, repo: other })).status).toBe(403);
  await read(request);
  expect(createLibrary(store, config, repo).automatic()).toBe(false);
  await read({ ...request, review: 'automatic' });
  expect(service.automatic()).toBe(true);
});

it('opens configured review branches without allowing edits, cross-repository reads or execution', async () => {
  const { store, heads, gitWrites } = fixture();
  const ref = 'twright/draft-42';
  heads.set(ref, sha);
  const scoped = createLibrary(
    store,
    {
      ...config,
      blackbox: {
        ...blackbox,
        repositories: blackbox.repositories.map((s) => (s.repo === repo ? { ...s, readOnlyBranches: [ref] } : s)),
      },
    },
    repo,
  );
  const send = (input: object) =>
    scoped.serve(
      new Request('https://blackbox.example/api/library', { method: 'POST', body: JSON.stringify(input) }),
      'owner',
    );
  const inventory = await (await send({ action: 'repositories' })).json();
  expect(inventory.repositories[0].branches).toEqual(['main', ref]);
  expect((await send({ repo, ref, action: 'tree' })).status).toBe(200);
  expect((await send({ repo: other, ref, action: 'tree' })).status).toBe(403);
  for (const action of ['run', 'save', 'propose']) expect((await send({ ...create, action, ref })).status).toBe(403);
  expect(libraryExecution).not.toHaveBeenCalled();
  expect(gitWrites).toEqual([]);
});

it('pauses an integration across restarts without exposing other GitHub App repositories', async () => {
  const { read, send, store, service } = fixture();
  const input = { repo, action: 'connection', connected: false };
  expect((await send(input, 'member')).status).toBe(403);
  expect((await send({ ...input, repo: 'other/not-approved', connected: true })).status).toBe(403);
  await read(input);
  expect(service.profileConnected()).toBe(false);
  expect(createLibrary(store, config, repo).automatic()).toBe(false);
  for (const action of ['tree', 'reviews', 'save', 'run', 'policy'])
    expect((await send({ ...entry, action })).status).toBe(403);
  expect(connect).not.toHaveBeenCalled();
  expect((await read({ action: 'repositories' }, 'member')).repositories.map((v: any) => v.repo)).toEqual([other]);
  expect((await read({ action: 'repositories' })).repositories[0]).toMatchObject({ repo, connected: false });
  await read({ ...input, connected: true });
  expect(service.profileConnected()).toBe(true);
  expect(service.automatic()).toBe(true);
});
