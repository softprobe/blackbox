import { createHash, createHmac, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { type IncomingHttpHeaders, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { service } from '../src/qa-server.js';

const origin = 'https://blackbox.example',
  callbacks = 'https://worker.example';
const repository = 'team/store',
  workspace = randomUUID(),
  subject = randomUUID();
const repo = { id: 12, full_name: repository };
const head = '1'.repeat(40),
  base = '2'.repeat(40),
  tree = '3'.repeat(40);
const change = {
  number: 7,
  state: 'open',
  draft: false,
  user: { type: 'User' },
  author_association: 'OWNER',
  title: 'Display all product prices',
  body: 'Prices include tax.',
  head: { sha: head, ref: 'feature', repo },
  base: { sha: base, ref: 'main', repo },
};
const path = 'src/price.js';
const code = 'export const showTax = false;\n';
const blob = createHash('sha1')
  .update('blob ' + code.length + '\0' + code)
  .digest('hex');

it('serves signed GitHub reviews, callbacks and private evidence on the default hosted listener', async () => {
  const data = await mkdtemp(join(tmpdir(), 'qa-service-'));
  const credentials = join(data, 'app.json');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  await writeFile(
    credentials,
    JSON.stringify({ appId: 31, slug: 'reviewer', key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }),
    { mode: 0o600 },
  );
  const config = {
    origin: callbacks,
    data,
    credentials,
    webhookSecret: randomUUID(),
    cursorApiKey: randomUUID(),
    dispatchRepository: 'team/worker',
    hosted: { blackboxOrigin: origin, clientId: 'client', clientSecret: randomUUID(), slug: 'reviewer', funded: true },
  };
  const listener = await service(config);
  const port = await new Promise<number>((resolve) =>
    listener.server.listen(0, '127.0.0.1', () => {
      const addr = listener.server.address();
      if (addr && typeof addr === 'object') resolve(addr.port);
    }),
  );
  const send = (url: string, body?: string, headers: Record<string, string> = {}) => {
    const target = new URL(url);
    return new Promise<{ status: number; headers: IncomingHttpHeaders; text: string }>((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port,
          method: body === undefined ? 'GET' : 'POST',
          path: target.pathname + target.search,
          headers: { host: target.host, ...headers },
        },
        (res) => {
          const parts: Buffer[] = [];
          res.on('data', (chunk) => parts.push(chunk));
          res.on('end', () =>
            resolve({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(parts).toString() }),
          );
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  };
  const checks: Record<string, unknown>[] = [];
  const comments: { body: string }[] = [];
  const unexpected: string[] = [];
  let launched = 0,
    released = 0,
    readable = true,
    agent = '';
  let toolUrl = '',
    toolToken = '';
  let role = 'owner';
  const userComment = {
    id: 30,
    created_at: '',
    updated_at: '',
    body: '',
    issue_url: 'https://api.github.com/repos/' + repository + '/issues/7',
    user: { id: 27, type: 'User', login: 'me' },
  };
  const before = globalThis.fetch;
  vi.stubGlobal('fetch', async (raw: URL | string, opts: RequestInit) => {
    const url = new URL(raw);
    const route = url.pathname;
    const payload = opts.body ? JSON.parse(String(opts.body)) : undefined;
    const auth = new Headers(opts.headers).get('authorization');
    if (url.origin === origin && auth === 'Bearer bb') {
      if (route === '/api/workspaces')
        return Response.json({
          user_id: subject,
          workspaces: [{ id: workspace, name: 'Team', role, status: 'active' }],
        });
      if (route === '/api/workspaces/' + workspace + '/review-access') return Response.json({ workspace });
    }
    if (url.href === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'person' });
    if (url.origin === 'https://api.github.com') {
      if (route === '/user' && auth === 'Bearer person') return Response.json({ id: 27, login: 'me' });
      if (route === '/app/installations/42/access_tokens') return Response.json({ token: 'installation' });
      const prefix = '/repos/' + repository;
      if (route === prefix && auth === 'Bearer person')
        return Response.json({ ...repo, permissions: { admin: true, pull: readable, push: true } });
      if (route === prefix + '/installation')
        return Response.json({
          app_id: 31,
          id: 42,
          suspended_at: null,
          permissions: { contents: 'read', pull_requests: 'write', checks: 'write', actions: 'read' },
        });
      if (route.startsWith(prefix + '/') && auth === 'Bearer installation') {
        const api = route.slice(prefix.length);
        if (api === '/issues/comments/30') return Response.json(userComment);
        if (api === '/pulls/7') return Response.json(change);
        if (api === '/pulls/7/files') return Response.json([{ filename: path, status: 'modified', patch: '+' + code }]);
        if (api === '/actions/runs') return Response.json({ total_count: 0, workflow_runs: [] });
        if (api === '/git/trees/' + base) return Response.json({ truncated: false, tree: [] });
        if (api === '/git/commits/' + head) return Response.json({ sha: head, tree: { sha: tree } });
        if (api === '/git/trees/' + tree)
          return Response.json({
            sha: tree,
            truncated: false,
            tree: [{ type: 'blob', path, mode: '100644', size: code.length, sha: blob }],
          });
        if (api === '/git/blobs/' + blob)
          return Response.json({ sha: blob, encoding: 'base64', content: Buffer.from(code).toString('base64') });
        if (api === '/commits/' + head + '/check-runs') return Response.json({ check_runs: checks });
        if (api === '/check-runs' && opts.method === 'POST') {
          const check = { ...payload, id: 62, app: { id: 31 }, html_url: 'https://github.com/team/store/runs/62' };
          checks.push(check);
          return Response.json(check);
        }
        if (api === '/issues/7/comments') {
          if (opts.method === 'GET') return Response.json(comments);
          const comment = {
            ...payload,
            user: { type: 'Bot', login: 'reviewer[bot]' },
            id: 17,
            html_url: 'https://github.com/team/store/pull/7#issuecomment-17',
          };
          comments.push(comment);
          return Response.json(comment);
        }
      }
    }
    if (url.origin === 'https://api.cursor.com' && auth === 'Bearer ' + config.cursorApiKey) {
      if (route === '/v1/agents' && opts.method === 'POST') {
        launched++;
        agent = payload.agentId;
        toolUrl = payload.mcpServers[0].url;
        toolToken = payload.mcpServers[0].headers.Authorization;
        const live = await send(
          toolUrl,
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'read_file', arguments: { revision: 'head', path } },
          }),
          {
            Authorization: toolToken,
            Accept: 'application/json, text/event-stream',
            'Content-Type': 'application/json',
          },
        );
        const read = JSON.parse(JSON.parse(live.text).result.content[0].text);
        const question = {
          rule: change.body,
          source: 'pr',
          title: 'Displayed prices omit tax',
          impact: 'Customers see a lower price.',
          next: 'Enable tax-inclusive pricing.',
          severity: 'high',
          check: { field: 'line', line: 1, evidence: read.id, op: 'contains', value: 'true' },
          location: { line: 1, evidence: read.id },
        };
        const result = JSON.stringify({
          questions: [question],
          gaps: [],
          maintenance: 'Use the existing checkout tests.',
        });
        return Response.json({
          agent: { id: agent, env: { type: 'cloud' } },
          run: { id: 'run-1', agentId: agent, status: 'FINISHED', result },
        });
      }
      if (route === '/v1/agents/' + agent && opts.method === 'DELETE') {
        released++;
        return Response.json({ id: agent });
      }
    }
    unexpected.push(opts.method + ' ' + route);
    throw Error('Unexpected provider request');
  });
  let cookie = '';
  const browser = async (route: string, body?: string, extra: Record<string, string> = {}) => {
    const response = await send(origin + route, body, { Cookie: cookie, Origin: origin, ...extra });
    cookie = response.headers['set-cookie']?.[0]?.split(';')[0] ?? cookie;
    return response;
  };
  const signIn = async (target: string) => {
    const page = await browser(target);
    const state = /state=([\w-]+)/.exec(page.text)![1]!;
    expect((await browser('/qa/auth/github/callback?code=app&state=' + state)).status).toBe(303);
    const result = await browser('/qa/auth/link', '', { Authorization: 'Bearer bb', 'X-Twright-Link': '27' });
    expect(JSON.parse(result.text)).toEqual({ location: target });
  };
  try {
    const pod = 'http://127.0.0.1:' + port;
    expect(await send(pod + '/healthz')).toMatchObject({ status: 200, text: 'ok' });
    expect((await send(pod + '/healthz?extra=1')).status).toBe(404);
    expect((await send(pod + '/healthz', '')).status).toBe(404);
    expect((await send(pod + '/qa/available')).status).toBe(404);
    expect((await send(pod + '/api/github/webhook', '{}')).status).toBe(404);
    expect((await send(origin + '/qa/available')).status).toBe(204);
    expect((await send(origin + '/qa/api/reviews')).status).toBe(401);
    expect((await send(callbacks + '/qa/api/reviews')).status).toBe(404);
    await signIn('/qa/reviews');
    const form = new URLSearchParams({ repository, workspace, budgetMinutes: '6', consent: 'on' });
    expect(
      (await browser('/qa/connect', form.toString(), { 'Content-Type': 'application/x-www-form-urlencoded' })).status,
    ).toBe(303);
    expect(launched).toBe(0);
    const event = JSON.stringify({
      installation: { id: 42 },
      repository: repo,
      action: 'opened',
      pull_request: change,
    });
    const headers = {
      'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', config.webhookSecret).update(event).digest('hex'),
      'X-GitHub-Event': 'pull_request',
      'X-GitHub-Delivery': randomUUID(),
      'Content-Type': 'application/json',
    };
    const hook = callbacks + '/api/github/webhook';
    expect((await send(hook + '?ref=bad', event, headers)).status).toBe(413);
    expect((await send(hook, event, headers)).status).toBe(202);
    expect((await send(hook, event, headers)).status).toBe(200);
    await expect.poll(() => comments.length, { timeout: 3500 }).toBe(1);
    const list = JSON.parse((await browser('/qa/api/reviews')).text);
    const id = list.reviews[0].assessment.id;
    const detail = '/qa/api/reviews/' + id;
    await expect.poll(async () => JSON.parse((await browser(detail)).text).state).toBe('complete');
    const result = await browser(detail);
    const report = JSON.parse(result.text);
    expect(report.assessment.conclusion).toBe('failure');
    expect(report.observations[0].output.text).toBe(code);
    expect(result.headers['cache-control']).toContain('no-store');
    expect(result.text).not.toContain(toolToken);
    expect(checks).toMatchObject([{ conclusion: 'failure', head_sha: head, external_id: id }]);
    const target = '/qa/reviews/' + id + '?finding=' + report.assessment.findings[0].id;
    expect(comments[0]?.body).toContain(target);
    expect(comments[0]?.body).not.toContain(code.trim());
    expect(comments[0]?.body).toContain('/blob/' + head + '/' + path + '#L1');
    expect((await send(toolUrl, '{}', { Authorization: toolToken })).status).toBe(404);
    cookie = '';
    await signIn(target);
    expect((await browser(target)).headers['content-security-policy']).toContain("default-src 'none'");
    expect((await browser('/qa/api/watch/' + id)).status).toBe(200);
    // The same writer retains GitHub push rights after the workspace demotion.
    role = 'viewer';
    for (const command of ['full regression', 'propose tests', 'check the price']) {
      userComment.created_at = userComment.updated_at = new Date().toISOString();
      userComment.body = '@twright ' + command;
      const reply = JSON.stringify({
        installation: { id: 42 },
        repository: repo,
        action: 'created',
        sender: userComment.user,
        comment: userComment,
        issue: { number: 7, pull_request: {} },
      });
      expect(
        (
          await send(hook, reply, {
            ...headers,
            'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', config.webhookSecret).update(reply).digest('hex'),
            'X-GitHub-Event': 'issue_comment',
            'X-GitHub-Delivery': randomUUID(),
          })
        ).status,
      ).toBe(403);
    }
    expect((await browser(detail)).status).toBe(200);
    expect(checks).toHaveLength(1);
    readable = false;
    expect((await browser(detail)).status).toBe(404);
    expect((await browser(target)).status).toBe(404);
    expect((await browser('/qa/api/watch/' + id)).status).toBe(404);
    expect(launched).toBe(1);
    expect(released).toBe(1);
    expect(unexpected).toEqual([]);
    const db = new DatabaseSync(join(data, 'qa.sqlite'), { readOnly: true });
    try {
      expect(db.prepare('SELECT id FROM qa_assessments').all()).toEqual([{ id }]);
      expect(db.prepare('SELECT id FROM agents').all()).toEqual([]);
      expect(db.prepare('SELECT run FROM investigation_jobs').all()).toEqual([]);
    } finally {
      db.close();
    }
  } finally {
    await listener.close();
    vi.unstubAllGlobals();
    expect(globalThis.fetch).toBe(before);
    await rm(data, { recursive: true, force: true });
  }
}, 12000);
