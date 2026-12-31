import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CursorCloud } from '../src/cursor-cloud.js';
import { InvestigationBroker } from '../src/investigation.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const origin = 'https://qa.example',
  repo = 'team/site',
  dispatch = 'team/runner',
  head = '1'.repeat(40),
  base = '2'.repeat(40),
  revision = '3'.repeat(40),
  tree = '4'.repeat(40);
const code = Buffer.from('console.log(42)\n');
const blob = createHash('sha1')
  .update('blob ' + code.length + '\0')
  .update(code)
  .digest('hex');
let db: DatabaseSync, dir: string, broker: InvestigationBroker;
let calls: string[], authorize: ReturnType<typeof vi.fn>;
function jwt(aud: string, overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const data =
    encode({ alg: 'RS256', kid: 'key' }) +
    '.' +
    encode({
      aud,
      iss: 'https://token.actions.githubusercontent.com',
      exp: now + 300,
      nbf: now - 5,
      repository: dispatch,
      repository_id: '1234',
      run_id: '52',
      runner_environment: 'github-hosted',
      event_name: 'workflow_dispatch',
      ref: 'refs/heads/main',
      workflow_ref: dispatch + '/.github/workflows/twright-investigation.yml@refs/heads/main',
      run_attempt: '1',
      sha: revision,
      workflow_sha: revision,
      ...overrides,
    });
  return 'Bearer ' + data + '.' + sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url');
}
const post = (url: string, auth: string, data: unknown) =>
  broker.handle(
    new Request(url, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        authorization: auth,
      },
      body: JSON.stringify(data),
    }),
  );

function open() {
  const abort = new AbortController();
  const session = broker.open({
    head,
    base,
    signal: abort.signal,
    repository: repo,
    authorize: async () => authorize(),
  });
  const { url, headers } = session.server;
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const response = await post(url, headers.Authorization, { jsonrpc: '2.0', id: 42, method, params });
    const json = await response.json();
    expect(response.status).toBe(200);
    return json.result;
  };
  return {
    ...session,
    abort,
    rpc,
    audience: url.slice(0, -4),
    tool: (name: string, args: Record<string, unknown>) => rpc('tools/call', { name, arguments: args }),
  };
}

beforeEach(async () => {
  db = new DatabaseSync(':memory:');
  dir = await mkdtemp(join(tmpdir(), 'twright-review-'));
  const credentials = join(dir, 'app.json');
  await writeFile(
    credentials,
    JSON.stringify({ appId: 42, slug: 'test', key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }),
    { mode: 0o600 },
  );
  broker = new InvestigationBroker({ credentials, db, origin, dispatchRepository: dispatch });
  calls = [];
  authorize = vi.fn();
  vi.stubGlobal('fetch', async (raw: URL | string, init: RequestInit) => {
    const url = new URL(raw);
    const path = url.pathname;
    calls.push(path);
    if (path.endsWith('/installation')) return Response.json({ app_id: 42, id: 27 });
    if (path.endsWith('/access_tokens')) {
      const grant = JSON.parse(String(init.body));
      if (grant.repositories[0] === 'site') expect(grant.permissions).toEqual({ contents: 'read' });
      return Response.json({ token: grant.repositories[0] });
    }
    if (path === '/repos/' + dispatch) return Response.json({ id: 1234 });
    if (path.endsWith('/commits/main')) return Response.json({ sha: revision });
    if (path.endsWith('/git/commits/' + head)) return Response.json({ sha: head, tree: { sha: tree } });
    if (path.endsWith('/git/trees/' + tree))
      return Response.json({
        truncated: false,
        sha: tree,
        tree: [{ path: 'index.js', mode: '100644', sha: blob, size: code.length }],
      });
    if (path.endsWith('/git/blobs/' + blob))
      return Response.json({ sha: blob, encoding: 'base64', content: code.toString('base64') });
    if (path.endsWith('/tarball/' + head))
      return Response.redirect('https://codeload.github.com/' + repo + '/legacy.tar.gz/' + head, 302);
    if (url.host === 'codeload.github.com') {
      expect(init.headers).toBeUndefined();
      return new Response(code);
    }
    if (path.endsWith('/jwks'))
      return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'key', use: 'sig' }] });
    if (path.endsWith('/dispatches')) return Response.json({ workflow_run_id: 52 });
    if (path.endsWith('/runs/52')) return Response.json({ status: 'in_progress' });
    if (path.endsWith('/cancel')) return new Response(null, { status: 202 });
    throw Error('Unexpected request: ' + raw);
  });
});
afterEach(async () => {
  db.close();
  await rm(dir, { force: true, recursive: true });
  vi.unstubAllGlobals();
});

it('gives a no-repository Cursor agent only the scoped MCP server and releases it', async () => {
  const session = open();
  const id = vi.fn();
  let agent = '';
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (init.method === 'DELETE') return Response.json({ id: agent });
    const body = JSON.parse(String(init.body));
    agent = body.agentId ?? agent;
    expect(body.mcpServers).toEqual([session.server]);
    expect(body.repos).toBeUndefined();
    expect(body.prompt.text).toContain('Cite recorded observation IDs');
    expect(body.prompt.text).not.toContain(session.server.headers.Authorization);
    return Response.json({
      agent: { id: agent, env: { type: 'cloud' } },
      run: { id: 'run-ok', agentId: agent, status: 'FINISHED', result: '{}' },
    });
  });
  const workspace = new CursorCloud(db, 'test').workspace('review', session.abort.signal, id, session.server);
  await workspace.ask('scope', '{}');
  await workspace.ask('next', '{}');
  await workspace.close();
  await session.close();
  expect(id).toHaveBeenCalledTimes(2);
});

it('uses real MCP initialization and source tools, excludes other credentials, rejects stale access, and never dispatches', async () => {
  const s = open(),
    other = open();
  expect((await post(s.server.url, other.server.headers.Authorization, {})).status).toBe(403);
  expect(
    (
      await s.rpc('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      })
    ).serverInfo.name,
  ).toBe('twright');
  expect((await s.rpc('tools/list')).tools.map((t: { name: string }) => t.name)).toEqual([
    'list_files',
    'read_file',
    'command',
    'http',
    'browser',
  ]);
  const read = await s.tool('read_file', { revision: 'head', path: 'index.js' });
  const proof = JSON.parse(read.content[0].text);
  expect(proof.output).toMatchObject({ line: 1, text: code.toString(), blob });
  expect(proof.sha).toEqual(head);
  expect(s.observations).toEqual([proof]);
  expect((await s.tool('read_file', { revision: 'main', path: 'index.js' })).isError).toBe(true);
  expect((await s.tool('read_file', { revision: 'head', path: '../file' })).isError).toBe(true);
  authorize.mockRejectedValue(Error('revoked'));
  expect((await s.tool('list_files', { revision: 'head' })).isError).toBe(true);
  expect(calls.some((p) => p.endsWith('/dispatches'))).toBe(false);
  s.abort.abort();
  expect((await post(s.server.url, s.server.headers.Authorization, {})).status).toBe(404);
  await Promise.all([s.close(), other.close()]);
});

it('binds commands to one signed workflow, task and source digest before recording a runtime observation', async () => {
  const s = open();
  const { audience } = s;
  const pending = s.tool('http', {
    revision: 'head',
    runtime: 'python',
    start: 'python server.py',
    port: 8080,
    requests: [{ method: 'GET', path: '/' }],
  });
  await vi.waitFor(() => expect(db.prepare('SELECT run FROM investigation_jobs').get()?.run).toBe(52));
  const claim = (token: string) => post(audience + '/claim', token, {});
  for (const mismatch of [
    { run_id: '53' },
    { repository_id: '999' },
    { aud: audience + '2' },
    { workflow_sha: head },
    { run_attempt: '2' },
    { exp: 5 },
  ])
    expect((await claim(jwt(audience, mismatch))).status).toBe(403);
  const { token } = await (await claim(jwt(audience))).json();
  expect((await claim(jwt(audience))).status).toBe(403);
  const worker = (action: string, data = {}) => post(audience + '/' + action, 'Bearer ' + token, data);
  const { work } = await (await worker('next')).json();
  expect(work.sha).toBe(head);
  expect((await worker('result', { id: work.id, output: {} })).status).toBe(403);
  const snapshot = await worker('snapshot', { id: work.id });
  expect(snapshot.headers.get('x-commit')).toBe(head);
  const archive = createHash('sha256')
    .update(Buffer.from(await snapshot.arrayBuffer()))
    .digest('hex');
  const output = { responses: [{ status: 200, body: 'observed' }] };
  expect((await worker('result', { id: work.id, output, archive: 'wrong' })).status).toBe(403);
  expect((await worker('result', { id: work.id, output, archive })).status).toBe(200);
  expect((await worker('result', { id: work.id, output, archive })).status).toBe(403);
  const result = await pending;
  expect(JSON.parse(result.content[0].text)).toMatchObject({
    method: 'http',
    sha: head,
    runId: 52,
    output,
    id: work.id,
  });
  const saved = { revision: 'head', runtime: 'node', start: 'npm start', port: 3000, bundle: 'reviewed' };
  await expect(s.invoke('twright', { ...saved, revision: 'base' })).rejects.toThrow();
  const replay = s.invoke('twright', saved);
  const next = (await (await worker('next')).json()).work;
  expect(next).toMatchObject({ method: 'twright', sha: head, input: saved });
  await worker('snapshot', { id: next.id });
  const observed = { version: '4'.repeat(64), items: [{ id: 'case-1' }] };
  expect((await worker('result', { id: next.id, archive, output: observed })).status).toBe(200);
  expect(await replay).toMatchObject({ method: 'twright', sha: head, runId: 52, output: observed });
  await s.close();
  expect(calls.filter((p) => p.endsWith('/dispatches'))).toHaveLength(1);
  expect(calls.filter((p) => p.endsWith('/cancel'))).toHaveLength(1);
  expect(db.prepare('SELECT run FROM investigation_jobs').all()).toEqual([]);
});

it('refuses external probe destinations and recovers previously leased jobs on restart', async () => {
  const s = open();
  const args = { revision: 'base', runtime: 'node', start: 'npm start', port: 3000, actions: [] };
  for (const path of ['https://example.org', '//example.org', '/\\example.org'])
    expect((await s.tool('browser', { ...args, path })).isError).toBe(true);
  expect(calls).toEqual([]);
  db.prepare('INSERT INTO investigation_jobs VALUES (?,?,?)').run('old', dispatch, 52);
  await broker.recover();
  expect(calls.at(-1)).toContain('/cancel');
  await s.close();
});
