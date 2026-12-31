import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createReviewRoutes } from '../src/hosted-review.js';
import type { InvestigationObservation } from '../src/investigation.js';
import { QaStore } from '../src/qa-store.js';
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
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
async function setup() {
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
      return { total_count: 0, workflow_runs: [] };
    }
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
    if (path === '/collaborators/owner/permission') return { user: { login: 'owner' }, permission: 'admin' };
    if (path === '/issues/comments/42')
      return {
        user: { login: 'owner' },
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
        ask: async () => {
          controls.launches++;
          log('workspace', 'run');
          if (controls.wait)
            await new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('Cancelled'))));
          return {
            questions: [
              {
                rule: open.body,
                source: 'pr',
                title: 'Item count is missing a row',
                impact: 'The total is incorrect.',
                next: 'Include all items.',
                severity: 'high',
                check: {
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
        access: {
          binding: () => (controls.eligible ? binding : undefined),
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
    const body = JSON.stringify({
      action: isReply ? 'created' : 'synchronize',
      repository: open.head.repo,
      installation: { id: 7 },
      ...(isReply
        ? {
            issue: { number: 7, pull_request: {} },
            comment: { id: 42, body: controls.command, user: { login: 'owner', type: 'User' } },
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
    controls,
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
