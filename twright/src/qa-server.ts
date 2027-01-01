import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { CursorCloud } from './cursor-cloud.js';
import { connect } from './github-app.js';
import { profile, runQA } from './github-qa.js';
import { automaticReview } from './github-review.js';
import { createRegressions } from './hosted-regressions.js';
import { createReviewRoutes } from './hosted-review.js';
import { HostedAccess, type HostedConfig, hostedConfig, httpsOrigin, type Viewer } from './qa-access.js';
import { pendingChecks } from './qa-checks.js';
import { dashboardData } from './qa-dashboard.js';
import { attempts } from './qa-dispatch.js';
import { digest, hostVideos, type LocalPublisher } from './qa-hosting.js';
import { createLibrary } from './qa-library.js';
import { QaController, targets } from './qa-runner.js';
import { QaStore } from './qa-store.js';
import { runRedirect, workspaceConfig, workspaceDashboard } from './qa-workspace.js';
import { createReviewPages } from './review-pages.js';

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const path = z.string().startsWith('/');
const profileConfig = z.strictObject({
  data: path,
  profile: path,
  credentials: path,
  dispatchRepository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  origin: httpsOrigin,
  cursorApiKey: z.string().trim().min(16),
  webhookSecret: z.string().min(32),
  webhookBranchPrefix: z
    .string()
    .regex(/^[a-zA-Z0-9_/-]+$/)
    .optional(),
  goal: z.string().trim().min(1).max(2000),
});
const standalone = profileConfig
  .extend({
    viewerHashes: z.array(hash).min(1),
    operatorHashes: z.array(hash).min(1),
  })
  .refine((c) => c.operatorHashes.every((h) => c.viewerHashes.includes(h)));
const integrated = profileConfig.extend({ blackbox: workspaceConfig }).refine((c) => c.origin !== c.blackbox.origin);
export const configSchema = z.union([hostedConfig, standalone, integrated]);
type Config = z.infer<typeof configSchema>;
export type HostedRoutes = {
  handle(request: Request, viewer: Viewer): Promise<Response>;
  machine(request: Request): Promise<Response>;
  disconnect(bindingId: string): void;
  close(): Promise<void>;
};
export type HostedFactory = (services: {
  store: QaStore;
  access: HostedAccess;
  config: HostedConfig;
}) => Promise<HostedRoutes>;

async function publish(
  directory: string,
  repository: string,
  raw: unknown,
  automatic: boolean,
  credentials: string,
  publisher: LocalPublisher,
  signal: AbortSignal,
  blackboxOrigin?: string,
  draft = false,
) {
  const videos = await hostVideos(directory, repository, publisher);
  const data = await dashboardData(directory, repository, raw, videos);
  const url = publisher.origin + '/runs/' + data.id;
  const save = async () => {
    signal.throwIfAborted();
    const body = JSON.stringify(data);
    const response = await publisher.request(publisher.origin + '/api/runs/' + data.id, {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + publisher.token,
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(body)),
      },
      body,
    });
    if (response.status !== 201) throw Error('Dashboard upload failed.');
  };
  await save();
  if (automatic) {
    const dashboard = blackboxOrigin ? blackboxOrigin + '/explorer?twright=runs&run=' + data.id : url;
    const { comment, testPR } = await automaticReview(credentials, repository, raw, dashboard, signal, draft);
    data.comment = comment;
    for (const test of data.cases) if (test.origin === 'Cursor') test.regression = testPR;
    await save();
  }
  return url;
}

async function incoming(req: IncomingMessage, origin: string) {
  const path = req.url ?? '/';
  if (
    !path.startsWith('/') ||
    path.startsWith('//') ||
    path.includes('\\') ||
    (path.includes('?') && !path.startsWith('/qa/'))
  )
    return;
  const maximum =
    path === '/qa/workspace/api/library' || path.startsWith('/api/attempts/') || path.startsWith('/api/investigations/')
      ? 1024 * 1024
      : path === '/api/github/webhook'
        ? 1500000
        : 14000;
  if (Number(req.headers['content-length']) > maximum) return;
  let length = 0;
  const parts: Buffer[] = [];
  for await (const part of req) {
    length += part.length;
    if (length > maximum) return;
    parts.push(part);
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers))
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(',') : value);
  return new Request(origin + path, {
    method: req.method,
    headers,
    body: length ? new Uint8Array(Buffer.concat(parts)) : undefined,
  });
}

async function purgeRuns(root: string) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{10}-[\w-]{6}$/.test(entry.name)) continue;
    const directory = join(root, entry.name);
    if (Date.now() - (await lstat(directory)).mtimeMs > 7 * 86400000) await rm(directory, { recursive: true });
  }
}

const reviewService: HostedFactory = async (services) => {
  const regressions = createRegressions(services);
  return createReviewRoutes({
    ...services,
    regressions: regressions.run,
    catalog: regressions.catalog,
    forward: regressions.forward,
    page: createReviewPages({ assessments: services.store.assessments, regressions: regressions.store }),
  });
};

async function hosted(config: HostedConfig, factory: HostedFactory = reviewService) {
  if (config.origin === config.hosted.blackboxOrigin)
    throw Error('Hosted browser and callback origins must be distinct.');
  await mkdir(config.data, { recursive: true, mode: 0o700 });
  const store = new QaStore(join(config.data, 'qa.sqlite'));
  const access = new HostedAccess(store.db, config, (id) => routes?.disconnect(id));
  const routes = await factory({ store, access, config }).catch((error) => {
    store.db.close();
    throw error;
  });
  const serve = async (request: Request) => {
    const url = new URL(request.url);
    if (url.origin === config.origin) {
      if (
        (url.pathname === '/api/github/webhook' ||
          url.pathname.startsWith('/api/attempts/') ||
          url.pathname.startsWith('/api/investigations/')) &&
        request.method === 'POST' &&
        !url.search
      )
        return routes.machine(request);
      if (url.pathname === '/' && request.method === 'GET')
        return Response.redirect(config.hosted.blackboxOrigin + '/qa', 303);
      return new Response(null, { status: 404 });
    }
    if (url.pathname === '/qa/available' && request.method === 'GET')
      return new Response(null, { status: 204, headers: { 'X-Twright': 'available' } });
    if (url.pathname === '/qa') return Response.redirect(config.hosted.blackboxOrigin + '/qa/reviews', 303);
    return access.handle(request, (r, v) => routes.handle(r, v));
  };
  const server = createServer({ requestTimeout: 30000, headersTimeout: 10000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      if (req.method === 'GET' && req.url === '/healthz') {
        res.end('ok');
        return;
      }
      const origin = 'https://' + req.headers.host;
      if (origin !== config.hosted.blackboxOrigin && origin !== config.origin) {
        res.writeHead(404);
        res.end();
        return;
      }
      const request = await incoming(req, origin);
      const result = request ? await serve(request) : new Response(null, { status: 413 });
      for (const [name, val] of result.headers)
        if (!['cache-control', 'referrer-policy'].includes(name)) res.setHeader(name, val);
      res.writeHead(result.status);
      if (result.body) {
        const reader = result.body.getReader();
        res.once('close', () => void reader.cancel().catch(() => {}));
        while (!res.destroyed) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!res.write(value))
            await new Promise<void>((resolve) => {
              const release = () => {
                res.off('drain', release);
                res.off('close', release);
                resolve();
              };
              res.once('drain', release);
              res.once('close', release);
            });
        }
      }
    } catch {
      if (!res.headersSent) res.writeHead(500);
    }
    res.end();
  });
  return {
    server,
    async close() {
      await Promise.all([routes.close(), new Promise<void>((resolve) => server.close(() => resolve()))]);
      store.db.close();
    },
  };
}

export async function service(config: Config, factory?: HostedFactory) {
  if ('hosted' in config) return hosted(config, factory);
  const { repository, revision } = profile.parse(JSON.parse(await readFile(config.profile, 'utf8')));
  if (revision !== 'head') throw Error('Cloud adapter must verify the exact SHA.');
  const root = join(config.data, 'investigations');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const blackbox = 'blackbox' in config ? config.blackbox : undefined;
  const store = new QaStore(join(config.data, 'qa.sqlite'), blackbox && { ...blackbox, repository });
  const library = blackbox && createLibrary(store, { ...config, blackbox }, repository);
  const cloud = new CursorCloud(store.db, config.cursorApiKey);
  const checks = pendingChecks(store.db, config.credentials, repository);
  const adapter = attempts(config.credentials, config.dispatchRepository, config.origin);
  const client = () => connect(config.credentials, repository, { contents: 'read', pull_requests: 'read' });
  const bundle = './qa-site.mjs';
  const site = (await import(bundle)).default;
  const token = randomBytes(32).toString('hex');
  const controller = new QaController(store.db, {
    repository,
    goal: config.goal,
    webhookSecret: config.webhookSecret,
    webhookBranchPrefix: config.webhookBranchPrefix,
    automatic: library?.automatic,
    connected: library?.profileConnected,
    catalog: async () => targets(repository, (await client()).query),
    current: async (number) => (await client()).query('/pulls/' + number),
    savedFiles: async (_number, base, head) =>
      z
        .object({ merge_base_commit: z.object({ sha: z.literal(base) }), files: z.array(z.unknown()) })
        .parse(await (await client()).query('/compare/' + base + '...' + head)).files,
    savedBot: async () => (await client()).app.slug + '[bot]',
    async recover() {
      await cloud.recover();
      await checks.recover();
    },
    async execute(job, live) {
      const workspace = cloud.workspace(job.id, live.signal, (id, run) => {
        console.log('Cursor Cloud', job.id, id, run);
        live.update({ message: 'Cursor Cloud Agent is reviewing the scenario' });
      });
      try {
        const latest = profile.parse(JSON.parse(await readFile(config.profile, 'utf8')));
        if (latest.repository !== repository || latest.revision !== 'head') throw Error('Controller profile changed.');
        const publisher: LocalPublisher = {
          origin: config.origin,
          token,
          request: async (url, init) => {
            live.signal.throwIfAborted();
            if (new URL(url).origin !== config.origin) throw Error('Unexpected publisher origin.');
            const request = new Request(url, init);
            if (request.body && init.body instanceof Uint8Array)
              request.headers.set('Content-Length', String(init.body.byteLength));
            return site.fetch(request, env);
          },
        };
        live.cloud = {
          workspace,
          priorFailure: () => store.publishedFailure(repository, job.head),
          trackCheck: (check) => checks.track(job, check),
          ...adapter,
          publish: (directory, raw, automatic) =>
            publish(
              directory,
              repository,
              raw,
              automatic,
              config.credentials,
              publisher,
              live.signal,
              blackbox?.origin,
              live.publishDraft,
            ),
        };
        const args = [
          '--credentials',
          config.credentials,
          '--profile',
          config.profile,
          '--out',
          root,
          (job.kind === 'pr' ? '--pr=' : '--ref=') + job.ref,
          '--goal=' + job.goal,
        ];
        if (job.automatic || job.publish) args.push('--publish');
        await runQA(args, live, blackbox?.origin);
      } finally {
        await workspace.close();
      }
    },
  });
  const env = {
    REPOSITORY: repository,
    RECORDINGS: store,
    CONTROL: controller,
    PUBLISHER_HASH: digest('Bearer ' + token),
    VIEWER_HASHES: JSON.stringify('viewerHashes' in config ? config.viewerHashes : []),
    OPERATOR_HASHES: JSON.stringify('operatorHashes' in config ? config.operatorHashes : []),
  };
  const serve = async (request: Request) => {
    const { origin, pathname, search } = new URL(request.url);
    if (blackbox && origin === blackbox.origin) {
      return workspaceDashboard(request, blackbox, async (child, role) => {
        if (library && pathname === '/qa/workspace/api/library') return library.serve(child, role);
        if (
          library &&
          !library.profileConnected() &&
          ['/qa/workspace/api/qa', '/qa/workspace/api/qa/start'].includes(pathname)
        )
          return new Response(null, { status: 403 });
        return site.fetch(child, { ...env, WORKSPACE_ROLE: role });
      });
    }
    if (blackbox && (search || request.method !== 'POST'))
      return request.method === 'GET' && !search
        ? runRedirect(pathname, blackbox)
        : new Response(null, { status: 404 });
    if (pathname === '/api/github/webhook') return controller.webhook(request);
    if (pathname.startsWith('/api/attempts/')) return adapter.forward(request);
    if (blackbox) return new Response(null, { status: 404 });
    return site.fetch(request, env);
  };
  const server = createServer({ requestTimeout: 30000, headersTimeout: 10000 }, async (req, res) => {
    try {
      if (req.method === 'GET' && req.url === '/healthz') {
        res.end('ok');
        return;
      }
      const origin = blackbox ? 'https://' + req.headers.host : config.origin;
      if (blackbox) {
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        if (origin !== config.origin && origin !== blackbox.origin) {
          res.writeHead(404);
          res.end();
          return;
        }
      }
      const request = await incoming(req, origin);
      const response = request ? await serve(request) : new Response(null, { status: 413 });
      const body = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(body);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  let current: Promise<void> | undefined;
  let retry = 0;
  const tick = () => {
    if (current || retry > Date.now()) return;
    current = controller
      .tick()
      .catch(() => {
        console.error('Twright recovery failed. Retrying before taking work.');
        retry = Date.now() + 15000;
      })
      .finally(() => {
        current = undefined;
      });
  };
  const purge = () => {
    store.purge();
    controller.purge();
    void purgeRuns(root).catch(() => console.error('Investigation expiry failed.'));
  };
  purge();
  tick();
  const jobs = setInterval(tick, 500);
  const expiry = setInterval(purge, 3600000);
  return {
    server,
    async close() {
      clearInterval(jobs);
      clearInterval(expiry);
      controller.shutdown();
      await Promise.all([current, new Promise<void>((resolve) => server.close(() => resolve()))]);
      store.db.close();
    },
  };
}

async function main(args: string[], factory?: HostedFactory) {
  const {
    values: { config: file },
  } = parseArgs({ args, options: { config: { type: 'string' } } });
  if (!file) throw Error('Missing --config.');
  const st = await lstat(file);
  if (!st.isFile() || st.uid !== process.getuid!() || (st.mode & 0o077) !== 0)
    throw Error('Use an owner-only configuration.');
  const config = configSchema.parse(JSON.parse(await readFile(file, 'utf8')));
  const host = await service(config, factory);
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void host.close().catch(() => {
      process.exitCode = 1;
    });
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  host.server.listen(8787, '0.0.0.0', () => console.log('Twright QA listening on port 8787'));
}
export async function startServer(args: string[], factory?: HostedFactory) {
  await main(args, factory).catch((error) => {
    console.error('Cannot start Twright QA. Check config, profile and storage.', error.code ?? error.name);
    process.exitCode = 1;
  });
}
if (import.meta.main) void startServer(process.argv.slice(2));
