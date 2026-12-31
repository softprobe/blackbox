import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { createRegressions } from '../src/hosted-regressions.js';
import { createReviewRoutes } from '../src/hosted-review.js';
import type { InvestigationObservation } from '../src/investigation.js';
import { QaStore } from '../src/qa-store.js';
import { createReviewPages } from '../src/review-pages.js';
import { describe } from '../src/review-publication.js';

const repository = 'team/service';
const ref = (name: string, char: string) => ({
  sha: char.repeat(40),
  ref: name,
  repo: { id: 104, full_name: repository },
});
const origin = 'https://bb.example',
  host = 'https://worker.example';
const open = {
  number: 7,
  state: 'open',
  draft: false,
  title: 'Return the item count',
  body: 'The total should be three.',
  user: { type: 'User' },
  author_association: 'MEMBER',
  head: ref('feature', 'a'),
  base: ref('main', 'b'),
};
const workflow =
  'jobs:\n  node:\n    runs-on: ubuntu-24.04\n    steps:\n      - uses: actions/checkout@v6\n      - name: Test\n        run: npm test\n';
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
async function setup(regressions?: Parameters<typeof createReviewRoutes>[0]['regressions']) {
  const root = mkdtempSync(join(tmpdir(), 'qa-review-'));
  const binding = {
    id: 'binding',
    workspace: 'space',
    repository,
    repositoryId: 104,
    installation: 7,
    budgetMinutes: 4,
    automaticTests: false,
    fullRegression: false,
  };
  const config = {
    origin: host,
    credentials: '',
    dispatchRepository: 'internal/review',
    cursorApiKey: '',
    webhookSecret: randomUUID(),
    hosted: { blackboxOrigin: origin, slug: 'reviewer', funded: true },
  };
  const app = { appId: 91, slug: 'reviewer' };
  let store = new QaStore(join(root, 'review.db'));
  const controls = {
    pull: structuredClone(open),
    launches: 0,
    closed: 0,
    released: 0,
    ciReads: 0,
    count: 2,
    ci: false,
    savedCI: false,
    saveCase: false,
    checkWrites: [] as string[],
    releasedOnPoll: false,
    statusOnly: false,
    action: 'synchronize',
    eligible: true,
    deny: false,
    report: true,
    raw: true,
    diff: true,
    wrongId: false,
    wait: false,
    drop: false,
    unreachable: false,
    command: '@twright check iOS Safari',
    commentTime: '',
    commentUser: 27,
    sender: 27,
    edited: false,
    commandPublish: true,
  };
  const checks: Record<string, unknown>[] = [];
  const comments: { id: number; user: { type: string; login: string }; body: string; html_url: string }[] = [];
  const query = async (path: string, method = 'GET', raw?: unknown): Promise<unknown> => {
    const body = raw as { body: string };
    if (path === '/pulls/7') return controls.pull;
    if (path.startsWith('/pulls/7/files'))
      return controls.diff ? [{ filename: 'server.js', status: 'modified', patch: '+new' }] : [];
    if (path.startsWith('/actions/runs?')) {
      controls.ciReads++;
      if (controls.savedCI && controls.ciReads === 3)
        controls.releasedOnPoll = controls.closed === 1 && controls.released === 1;
      if (controls.ci || controls.savedCI)
        return {
          total_count: 1,
          workflow_runs: [
            {
              id: 5,
              head_sha: open.head.sha,
              run_attempt: 1,
              event: 'push',
              repository: open.head.repo,
              head_repository: open.head.repo,
              pull_requests: [],
              path: '.github/workflows/ci.yml',
              status: 'completed',
              conclusion: 'failure',
            },
          ],
        };
      return { total_count: 0, workflow_runs: [] };
    }
    if (path.startsWith('/actions/runs/5/attempts/1/jobs?')) {
      const state =
        controls.savedCI && controls.ciReads < 3
          ? { status: 'in_progress', conclusion: null }
          : { status: 'completed', conclusion: 'failure' };
      return {
        total_count: 1,
        jobs: [
          {
            id: 8,
            run_id: 5,
            run_attempt: 1,
            head_sha: open.head.sha,
            name: 'node',
            labels: ['ubuntu-24.04'],
            ...state,
            steps: [
              { name: 'Run actions/checkout@v6', number: 2, status: 'completed', conclusion: 'success' },
              { name: 'Test', number: 3, ...state },
            ],
          },
        ],
      };
    }
    if (path.startsWith('/contents/.github/workflows/ci.yml?')) {
      const data = workflow;
      return {
        type: 'file',
        path: '.github/workflows/ci.yml',
        encoding: 'base64',
        sha: createHash('sha1')
          .update('blob ' + data.length + '\0' + data)
          .digest('hex'),
        content: Buffer.from(data).toString('base64'),
      };
    }
    if (path.startsWith('/check-runs') && method !== 'GET')
      controls.checkWrites.push(method + ' ' + (raw as { status: string }).status);
    if (path.startsWith('/check-runs/') && method === 'PATCH')
      return Object.assign(checks[Number(path.split('/').at(-1)) - 1]!, body);
    if (path.startsWith('/commits/')) return { check_runs: checks };
    if (path === '/check-runs' && method === 'POST') {
      checks.push({
        ...body,
        app: { id: app.appId },
        id: checks.length + 1,
        html_url: 'https://github.com/team/service/runs/42',
      });
      if (controls.drop) throw Error('Connection lost');
      return checks.at(-1);
    }
    if (path.startsWith('/issues/7/comments?')) {
      if (controls.unreachable) throw Error('Offline');
      return comments;
    }
    if (path === '/issues/7/comments' && method === 'POST') {
      comments.push({
        id: 9,
        user: { type: 'Bot', login: 'reviewer[bot]' },
        body: body.body,
        html_url: 'https://github.com/team/service/pull/7#issuecomment-9',
      });
      if (controls.drop) throw Error('Connection lost');
      return comments[0];
    }
    if (path === '/issues/comments/9' && method === 'PATCH') {
      comments[0]!.body = body.body;
      return comments[0];
    }
    if (path === '/issues/comments/42')
      return {
        id: 42,
        user: { login: 'owner', type: 'User', id: controls.commentUser },
        created_at: controls.commentTime,
        updated_at: controls.edited ? '2020-01-01T00:00:00Z' : controls.commentTime,
        issue_url: 'https://api.github.com/repos/team/service/issues/7',
        body: controls.command,
      };
    throw Error('Unexpected path ' + path);
  };
  const viewer = {
    githubId: 42,
    userId: 'u',
    bindings: async () => [binding],
    authorize: async (_id: string, _repo: string, permission: string) =>
      controls.report && (permission !== 'source' || controls.raw),
  };
  const providers: NonNullable<Parameters<typeof createReviewRoutes>[1]> = {
    github: async () => ({ query, app }),
    cloud: {
      recover: async () => {},
      workspace: (_id, signal, log) => ({
        ask: async (prompt) => {
          controls.launches++;
          log('workspace', 'run');
          if (controls.wait)
            await new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('Cancelled'))));
          if (controls.ci) {
            const context = JSON.parse(prompt.split('\n').at(-1)!);
            return { questions: [], gaps: [], maintenance: 'Owned by CI.', ci: [context.trustedCI[0].key] };
          }
          return {
            questions: [
              {
                rule: open.body,
                source: 'pr',
                title: 'Item count is missing a row',
                impact: 'The total is incorrect.',
                next: 'Include all items.',
                severity: 'high',
                ...(controls.saveCase && { save: { framework: 'twright', id: 'same', reason: 'Protect the count' } }),
                check: controls.statusOnly
                  ? { evidence: 'receipt-' + controls.launches, field: 'status', op: 'equals', value: 200 }
                  : {
                      field: 'body',
                      evidence: controls.wrongId ? 'unverified' : 'receipt-' + controls.launches,
                      op: 'equals',
                      value: 3,
                      path: ['count'],
                    },
              },
            ],
            gaps: [],
            maintenance: 'Keep the existing test.',
          };
        },
        close: async () => {
          controls.closed++;
        },
      }),
    },
    broker: {
      recover: async () => {},
      handle: async () => new Response('MCP'),
      open: ({ head }) => {
        const record: InvestigationObservation = {
          id: 'receipt-' + (controls.launches + 1),
          method: 'http',
          sha: head,
          runId: 123,
          input: { revision: 'head', runtime: 'node', requests: [{ method: 'GET', path: '/items' }] },
          output: { responses: [{ status: 200, body: JSON.stringify({ count: controls.count, other: 'private' }) }] },
        };
        return {
          observations: [record],
          server: { name: 'twright', url: host, headers: { Authorization: 'private' } },
          invoke: async () => record,
          close: async () => {
            controls.released++;
          },
        };
      },
    },
  };
  const boot = () =>
    createReviewRoutes(
      {
        config,
        store,
        regressions,
        access: {
          binding: () => (controls.eligible ? binding : undefined),
          authorizeCommand: async (_binding, id, permission) =>
            id === 27 && (permission !== 'publish' || controls.commandPublish),
          assertActive: async () => {
            if (controls.deny) throw Error('Revoked');
          },
        },
      },
      providers,
    );
  let routes = await boot();
  cleanups.push(async () => {
    await routes.close();
    store.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const send = (pr = controls.pull, id = randomUUID(), key = config.webhookSecret, isReply = false) => {
    if (isReply && !controls.commentTime) controls.commentTime = new Date().toISOString();
    const body = JSON.stringify({
      action: isReply ? 'created' : controls.action,
      repository: open.head.repo,
      installation: { id: 7 },
      ...(isReply
        ? {
            issue: { number: 7, pull_request: {} },
            sender: { id: controls.sender },
            comment: {
              id: 42,
              body: controls.command,
              created_at: controls.commentTime,
              user: { id: 27, login: 'owner', type: 'User' },
            },
          }
        : { pull_request: pr }),
    });
    return routes.machine(
      new Request(host + '/api/github/webhook', {
        method: 'POST',
        headers: {
          'x-github-event': isReply ? 'issue_comment' : 'pull_request',
          'x-hub-signature-256': 'sha256=' + createHmac('sha256', key).update(body).digest('hex'),
          'x-github-delivery': id,
        },
        body,
      }),
    );
  };
  const latest = () => store.assessments.latest(binding.id, repository, 7)!;
  return {
    useBudget: () =>
      store.db.prepare("UPDATE qa_reviews SET data=json_set(data,'$.debit.start',1,'$.debit.end',300001)").run(),
    controls,
    assessments: store.assessments,
    viewer,
    checks,
    comments,
    send,
    latest,
    idle: () => routes.idle(),
    detail: (id = latest().id) => routes.handle(new Request(origin + '/qa/api/reviews/' + id), viewer),
    restart: async () => {
      await routes.close();
      store.db.close();
      store = new QaStore(join(root, 'review.db'));
      routes = await boot();
      await routes.idle();
    },
  };
}
it('records one signed investigation, rechecks a fix and updates the same comment', async () => {
  const { send, idle, controls, comments, checks, latest, detail } = await setup();
  controls.drop = true;
  const delivery = randomUUID();
  expect((await send(open, delivery)).status).toBe(202);
  await idle();
  const first = latest();
  expect(first.conclusion).toBe('failure');
  expect(comments[0]?.body).toContain('Observed · 2');
  expect(comments[0]?.body).toContain('GET /items');
  expect(comments[0]?.body).not.toContain('private');
  await send(open, delivery);
  await send(open);
  controls.pull.head = ref('feature', 'f');
  controls.count = 3;
  await send();
  await idle();
  expect(latest().conclusion).toBe('success');
  expect(comments).toHaveLength(1);
  expect(checks).toHaveLength(2);
  expect(comments[0]?.body).toContain('fffffff');
  expect(comments[0]?.body).toContain('→ 3');
  expect(controls).toMatchObject({ launches: 2, closed: 2, released: 2, ciReads: 2 });
  expect((await (await detail(first.id)).json()).assessment).toEqual(first);
  controls.raw = false;
  expect((await (await detail()).json()).observations).toEqual([]);
  controls.report = false;
  expect((await detail()).status).toBe(404);
});
it('denies invalid and stale events and never starts a draft or empty review', async () => {
  const { send, idle, controls, latest } = await setup();
  expect((await send(open, randomUUID(), 'forged')).status).toBe(403);
  await send({ ...open, head: ref('feature', 'c') });
  controls.pull.draft = true;
  await send();
  controls.pull.draft = false;
  controls.diff = false;
  await send();
  await idle();
  expect(latest().conclusion).toBe('neutral');
  expect(controls.launches).toBe(0);
});
it('supersedes a running investigation and never publishes its late response', async () => {
  const { send, idle, controls, comments, checks } = await setup();
  controls.wait = true;
  await send();
  await expect.poll(() => controls.launches).toBe(1);
  controls.pull.head = ref('feature', 'e');
  controls.wait = false;
  await send();
  await idle();
  expect(checks).toHaveLength(1);
  expect(comments[0]?.body).toContain('eeeeeee');
  expect(controls.closed).toBe(2);
});
it('prevents a forged receipt or unsupported request from earning a pass', async () => {
  const { send, idle, controls, latest, comments } = await setup();
  controls.wrongId = true;
  await send();
  await idle();
  expect(latest().conclusion).toBe('action_required');
  await send(open, undefined, undefined, true);
  await idle();
  expect(controls.launches).toBe(1);
  expect(comments[0]?.body).toContain('Connect an approved device');
});
it('reconciles incomplete GitHub publication after a restart without extra paid work', async () => {
  const { send, idle, controls, checks, comments, restart } = await setup();
  controls.unreachable = true;
  await send();
  await idle();
  expect(comments).toHaveLength(0);
  controls.unreachable = false;
  await restart();
  expect(comments).toHaveLength(1);
  expect(checks).toHaveLength(1);
  expect(controls.launches).toBe(1);
});
it('rejects Markdown link and proposal injection', async () => {
  const { send, idle, latest } = await setup();
  await send();
  await idle();
  const a = latest();
  a.findings[0]!.next = '[attack](https://unexpected.test/)';
  const { body } = describe({
    assessment: a,
    origin,
    locations: {},
    proposal: 'https://github.com/team/service/pull/7)(https://unexpected.test/8',
  });
  expect(body).not.toContain('unexpected.test');
});
it('uses an unchanged Actions step without mistaking a command failure for an application assertion', async () => {
  const { controls, send, idle, latest, comments } = await setup();
  controls.ci = true;
  await send();
  await idle();
  expect(latest().observations).toMatchObject([{ method: 'ci', verdict: 'failed', executor: 'Actions 8' }]);
  expect(comments[0]?.body).toContain('/actions/runs/5/job/8#step:3:1');
});
it('serializes redeliveries and never grants fresh time for edited requirements or exhausted requests', async () => {
  const { controls, send, idle, latest, useBudget } = await setup();
  await Promise.all([send(), send(), send()]);
  await idle();
  expect(controls.launches).toBe(1);
  controls.action = 'edited';
  controls.pull.title += ' (clarified)';
  await send();
  await idle();
  expect(latest().questions[0]?.gap?.reason).toContain('requirements changed');
  useBudget();
  controls.command = '@twright check the result now';
  await send(undefined, undefined, undefined, true);
  await idle();
  expect(latest().questions[0]?.gap?.reason).toContain('approved time');
  expect(controls.launches).toBe(1);
});
it('retains retest obligations across missing observations and a different passing assertion', async () => {
  const { controls, send, idle, latest } = await setup();
  await send();
  await idle();
  controls.wrongId = true;
  controls.pull.head = ref('feature', 'c');
  await send();
  await idle();
  controls.wrongId = false;
  controls.statusOnly = true;
  controls.pull.head = ref('feature', 'd');
  await send();
  await idle();
  expect(latest().conclusion).toBe('action_required');
  expect(latest().questions.some((q) => q.gap?.reason.startsWith('Retest needed'))).toBe(true);
});
it('rejects a delayed command for a previous review, including a retarget using the same commits', async () => {
  const { send, idle, controls, latest, checks } = await setup();
  await send();
  await idle();
  controls.commentTime = new Date(latest().created).toISOString();
  controls.command = '@twright full regression';
  controls.pull.head = ref('feature', 'f');
  await send();
  await idle();
  const reviewed = latest();
  expect((await send(undefined, undefined, undefined, true)).status).toBe(403);
  controls.commentTime = new Date().toISOString();
  controls.pull.base.ref = 'release';
  expect((await send(undefined, undefined, undefined, true)).status).toBe(403);
  await idle();
  expect(latest().id).toBe(reviewed.id);
  expect(checks).toHaveLength(2);
});
it('rejects a different numeric comment author even with the same login and rechecks before a test PR write', async () => {
  let writes = 0;
  const { send, idle, controls, latest, checks } = await setup(async (ctx) => {
    if (ctx.request === 'propose') {
      controls.commandPublish = false;
      await ctx.authorizeWrite();
      writes++;
    }
    return { evidence: { questions: [], findings: [], observations: [] }, maintenance: 'No new tests.' };
  });
  controls.count = 3;
  await send();
  await idle();
  const target = latest().id;
  controls.command = '@twright propose tests';
  controls.commentUser = 12;
  expect((await send(undefined, undefined, undefined, true)).status).toBe(403);
  expect(latest().id).toBe(target);
  controls.commentUser = 27;
  controls.sender = 12;
  expect((await send(undefined, undefined, undefined, true)).status).toBe(403);
  controls.sender = 27;
  controls.edited = true;
  expect((await send(undefined, undefined, undefined, true)).status).toBe(403);
  expect(latest().id).toBe(target);
  controls.edited = false;
  expect((await send(undefined, undefined, undefined, true)).status).toBe(202);
  await idle();
  expect(controls.commandPublish).toBe(false);
  expect(writes).toBe(0);
  expect(checks).toHaveLength(1);
});
it('replays frozen tests without a second model run or permission to publish a test PR', async () => {
  const received: string[] = [];
  const denied: boolean[] = [];
  const { controls, send, idle, latest } = await setup(async (ctx) => {
    received.push(ctx.replayOf || ctx.request);
    denied.push(
      await ctx.authorizeWrite().then(
        () => false,
        () => true,
      ),
    );
    return { evidence: { questions: [], findings: [], observations: [] }, maintenance: 'Test review pending.' };
  });
  await send();
  await idle();
  const id = latest().id;
  controls.command = '@twright replay ' + id;
  await send(undefined, undefined, undefined, true);
  await idle();
  expect(controls.launches).toBe(1);
  expect(received).toEqual(['automatic', id]);
  expect(denied).toEqual([true, true]);
});

it('releases compute, follows a saved case to the final CI failure and updates one Check without dispatch', async () => {
  const db = new DatabaseSync(':memory:');
  cleanups.push(async () => {
    db.close();
  });
  const blob = (data: string) =>
    createHash('sha1')
      .update('blob ' + Buffer.byteLength(data) + '\0' + data)
      .digest('hex');
  const workflowBlob = blob(workflow);
  const inputs = createHash('sha256')
    .update(JSON.stringify([workflowBlob, '.github/workflows/ci.yml', 'push', 'node', 'Test', 'npm test']))
    .digest('hex');
  const file = JSON.stringify({
    title: 'Saved check',
    rule: 'All records are returned',
    method: 'http',
    input: {},
    check: { field: 'status', op: 'equals', value: 200 },
    ci: { workflowBlob, job: 'node', step: 'Test', command: 'npm test', environment: 'ubuntu-24.04', inputs },
  });
  const sha = blob(file);
  const suite = createRegressions(
    {
      store: { db },
      config: {
        origin: host,
        credentials: '',
        data: '.',
        dispatchRepository: 'internal/review',
        hosted: { blackboxOrigin: origin },
      },
    },
    async () => ({
      query: async (path) => {
        if (path === '/git/trees/' + open.base.sha + '?recursive=1')
          return {
            truncated: false,
            tree: [{ path: 'twright/regressions/items/check.json', type: 'blob', mode: '100644', sha }],
          };
        if (path === '/git/blobs/' + sha)
          return { sha, encoding: 'base64', content: Buffer.from(file).toString('base64') };
        throw Error('Unexpected request');
      },
    }),
  );
  const invoke = vi.fn(async (): Promise<never> => {
    throw Error('Unexpected dispatch');
  });
  const { send, idle, controls, checks, latest, comments } = await setup((ctx) =>
    suite.run({ ...ctx, selectedCases: ['items'], invoke }),
  );
  controls.savedCI = true;
  controls.count = 3;
  await send();
  await idle();
  expect(controls.releasedOnPoll).toBe(true);
  expect(controls.released).toBe(1);
  expect(controls.ciReads).toBe(3);
  expect(invoke).not.toHaveBeenCalled();
  const result = latest();
  expect(result.observations.filter((o) => o.method === 'ci')).toMatchObject([
    { verdict: 'failed', run: { caseId: 'items' } },
  ]);
  expect(result.questions.some((q) => q.gap)).toBe(false);
  expect(suite.store.view(result.id, true)?.cases[0]?.status).toBe('failed');
  expect(checks).toMatchObject([{ status: 'completed', conclusion: 'failure' }]);
  expect(controls.checkWrites).toEqual(['POST in_progress', 'PATCH completed']);
  expect(comments).toHaveLength(1);
  expect(comments[0]?.body).toContain('/actions/runs/5/job/8#step:3:1');
});

it('links a matching saved failure to the one-off report and retains access to the original run on a follow-up', async () => {
  const db = new DatabaseSync(':memory:');
  cleanups.push(async () => {
    db.close();
  });
  // Same title and observed value but a different assertion and no shared proposal.
  const file = JSON.stringify({
    title: 'Item count is missing a row',
    rule: open.body,
    method: 'http',
    input: { revision: 'head', runtime: 'node', requests: [{ method: 'GET', path: '/items' }] },
    check: { field: 'body', path: ['count'], op: 'equals', value: 4 },
  });
  const sha = createHash('sha1')
    .update('blob ' + Buffer.byteLength(file) + '\0' + file)
    .digest('hex');
  const suite = createRegressions(
    {
      store: { db },
      config: {
        origin: host,
        credentials: '',
        data: '.',
        dispatchRepository: 'internal/review',
        hosted: { blackboxOrigin: origin },
      },
    },
    async () => ({
      query: async (path) => {
        if (path === '/git/trees/' + open.base.sha + '?recursive=1')
          return {
            truncated: false,
            tree: [{ path: 'twright/regressions/other/check.json', type: 'blob', mode: '100644', sha }],
          };
        if (path === '/git/blobs/' + sha)
          return { sha, encoding: 'base64', content: Buffer.from(file).toString('base64') };
        throw Error('Unexpected request');
      },
    }),
  );
  const { send, idle, controls, latest, comments, assessments, viewer } = await setup((ctx) =>
    suite.run({
      ...ctx,
      selectedCases: ['other'],
      invoke: async (method, input) => ({
        id: randomUUID(),
        sha: open.head.sha,
        method,
        input,
        runId: 456,
        output: { responses: [{ status: 200, body: '{"count":2}' }] },
      }),
    }),
  );
  controls.saveCase = true;
  await send();
  await idle();
  const primary = latest();
  expect(primary.findings).toHaveLength(2);
  expect(primary.findings[0]!.observations).toHaveLength(2);
  expect(primary.findings[1]!.observations).toHaveLength(1);
  const original = primary.findings[0]!.observations[0];
  expect(primary.observations.find((o) => o.id === primary.findings[0]!.observations[1])).toMatchObject({
    run: { assessmentId: primary.id, caseId: 'same', supports: original },
  });
  expect(primary.observations.find((o) => o.id === primary.findings[1]!.observations[0])).toMatchObject({
    run: { caseId: 'other' },
  });
  const pages = createReviewPages({ assessments, regressions: suite.store });
  async function watch() {
    const link = /\[Inspect test run\]\(([^)]+)\)/.exec(comments[0]!.body)?.[1];
    expect(link).toContain('/qa/watch/' + latest().id + '?');
    return pages(new Request(link!.replace('/qa/watch/', '/qa/api/watch/')), viewer);
  }
  const result = await (await watch()).json();
  expect(result.item.id).toBe('same');
  expect(result.item.files).toBeDefined();
  await send(undefined, undefined, undefined, true);
  await idle();
  expect(latest().id).not.toBe(primary.id);
  expect(suite.store.view(latest().id, false)).toBeUndefined();
  expect((await (await watch()).json()).item.run.id).toBe(result.item.run.id);
  controls.raw = false;
  expect((await (await watch()).json()).item.files).toBeUndefined();
  controls.report = false;
  expect((await watch()).status).toBe(404);
  expect(controls.launches).toBe(1);
});
