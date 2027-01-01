import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { appInstallation } from './github-app.js';
import { accessPage, connectPage } from './qa-connect.js';

const id = z.number().int().positive();
const repo = z.string().regex(/^[\w.-]+\/[\w.-]+$/);
const workspace = z.object({
  id: z.uuid(),
  name: z.string(),
  role: z.enum(['owner', 'admin', 'member', 'viewer']),
  status: z.literal('active'),
});
export const memberships = z.object({
  user_id: z.uuid(),
  workspaces: z.array(workspace),
  selected_workspace_id: z.uuid().nullish(),
});
const traceDetail = z.object({
  trace: z.object({ trace_id: z.string(), session_id: z.string(), span_count: z.number().int() }),
  next_span_cursor: z.null().optional(),
  spans: z.array(
    z.object({
      trace_id: z.string(),
      session_id: z.string(),
      span_id: z.string().regex(/^[0-9a-f]{16}$/),
      span_kind: z.string().nullish(),
    }),
  ),
});

function serverSpan(value: unknown, session: string, trace: string) {
  const data = traceDetail.parse(value);
  if (
    data.trace.session_id !== session ||
    data.trace.trace_id !== trace ||
    data.trace.span_count !== data.spans.length ||
    data.spans.some((s) => s.trace_id !== trace || s.session_id !== session) ||
    new Set(data.spans.map((s) => s.span_id)).size !== data.spans.length
  )
    return;
  const servers = data.spans.filter((s) => s.span_kind === 'SERVER');
  if (servers.length === 1 && servers[0]!.span_id !== '0000000000000000') return servers[0]!.span_id;
}

const account = z.object({ id, login: z.string() });
const repository = z.object({
  id,
  full_name: repo,
  permissions: z.object({ pull: z.boolean(), push: z.boolean(), admin: z.boolean() }),
});
const choice = z.strictObject({
  workspace: z.uuid(),
  repository: repo,
  budgetMinutes: z.coerce.number().int().min(1).max(30),
  consent: z.literal('on'),
  automaticTests: z.literal('on').optional(),
  fullRegression: z.literal('on').optional(),
});
export const httpsOrigin = z
  .string()
  .refine((value) => URL.canParse(value) && new URL(value).protocol === 'https:' && new URL(value).origin === value);
export const hostedConfig = z.strictObject({
  origin: httpsOrigin,
  profile: z.string().startsWith('/').optional(),
  data: z.string().startsWith('/'),
  credentials: z.string().startsWith('/'),
  dispatchRepository: repo,
  cursorApiKey: z.string().min(16),
  webhookSecret: z.string().min(32),
  hosted: z.strictObject({
    blackboxOrigin: httpsOrigin,
    clientId: z.string().regex(/^[a-zA-Z0-9_]+$/),
    clientSecret: z.string().min(16),
    slug: z.string().regex(/^[a-z0-9-]+$/),
    funded: z.boolean(),
  }),
});
export type HostedConfig = z.infer<typeof hostedConfig>;
export type Binding = {
  id: string;
  repository: string;
  workspace: string;
  repositoryId: number;
  installation: number;
  budgetMinutes: number;
  automaticTests: boolean;
  fullRegression: boolean;
};
export type Permission = 'report' | 'source' | 'video' | 'live' | 'trace' | 'spend' | 'stop' | 'publish';
export type Viewer = {
  githubId: number;
  userId: string;
  bindings(): Promise<Binding[]>;
  traceSpan?(bindingId: string, repository: string, session: string, trace: string): Promise<string | undefined>;
  authorize(bindingId: string, repository: string, permission: Permission): Promise<boolean>;
};
type Session = {
  githubToken: string;
  github: z.infer<typeof account>;
  expires: number;
  target: string;
  blackbox?: { token: string; id: string };
};
type Login = { state: string; target: string; expires: number; verifier: string };
const secret = () => randomBytes(32).toString('base64url');
const cookieName = '__Host-twright';
function cookie(token: string, seconds: number) {
  return cookieName + '=' + token + '; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=' + seconds;
}
function redirect(location: string, token?: string, seconds = 3600) {
  return new Response(null, {
    status: 303,
    headers: { Location: location, ...(token === undefined ? {} : { 'Set-Cookie': cookie(token, seconds) }) },
  });
}
function tokenFor(request: Request) {
  const item = request.headers
    .get('cookie')
    ?.split(';')
    .map((v) => v.trim())
    .find((v) => v.startsWith(cookieName + '='));
  return item?.slice(cookieName.length + 1) ?? '';
}
async function json(url: string, token?: string, data?: unknown) {
  const response = await fetch(url, {
    method: data ? 'POST' : 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    headers: {
      Accept: 'application/json',
      'User-Agent': 'Twright',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(data ? { 'Content-Type': 'application/json' } : {}),
    },
    body: data ? JSON.stringify(data) : undefined,
  });
  if (!response.ok) throw Error('Authorization unavailable');
  return response.json();
}
function bindCookie(response: Response, token: string) {
  response.headers.set('Set-Cookie', cookie(token, 3600));
  return response;
}
function allowed(role: string, permissions: z.infer<typeof repository>['permissions'], permission: Permission) {
  if (!permissions.pull) return false;
  switch (permission) {
    case 'report':
      return true;
    case 'video':
    case 'source':
    case 'trace':
    case 'live':
      return role !== 'viewer';
    case 'spend':
    case 'stop':
    case 'publish':
      return permissions.push && (role === 'owner' || role === 'admin');
    default:
      return false;
  }
}
export class HostedAccess {
  private logins = new Map<string, Login>();
  private sessions = new Map<string, Session>();
  private origin: string;
  constructor(
    private db: DatabaseSync,
    private config: HostedConfig,
    private disconnected: (id: string) => void,
  ) {
    this.origin = config.hosted.blackboxOrigin;
    db.exec(`
      CREATE TABLE IF NOT EXISTS qa_accounts (github INTEGER PRIMARY KEY,subject TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS qa_connections (
        id TEXT PRIMARY KEY, repository TEXT NOT NULL COLLATE NOCASE, repository_id INTEGER NOT NULL,
        binding TEXT NOT NULL, active INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS qa_active_name ON qa_connections(repository) WHERE active=1;
      CREATE UNIQUE INDEX IF NOT EXISTS qa_active_repo ON qa_connections(repository_id) WHERE active=1;
    `);
  }
  binding(repository: string): Binding | undefined {
    const row = this.db.prepare('SELECT binding FROM qa_connections WHERE repository=? AND active=1').get(repository);
    return row ? JSON.parse(String(row.binding)) : undefined;
  }
  async assertActive(binding: Binding) {
    if (!this.config.hosted.funded) throw Error('Managed access is disabled.');
    const install = await appInstallation(this.config.credentials, binding.repository, this.config.hosted.slug);
    if (install.id !== binding.installation || this.binding(binding.repository)?.id !== binding.id)
      throw Error('Repository is disconnected.');
  }
  async authorizeCommand(binding: Binding, githubId: number, permission: 'spend' | 'publish') {
    const linked = this.db.prepare('SELECT subject FROM qa_accounts WHERE github=?').get(githubId);
    if (!linked) return false;
    for (const [key, session] of this.sessions) {
      if (session.github.id !== githubId || session.blackbox?.id !== linked.subject || session.expires <= Date.now())
        continue;
      if (
        (await this.viewer(session).authorize(binding.id, binding.repository, permission)) &&
        this.sessions.get(key) === session &&
        session.expires > Date.now()
      )
        return true;
    }
    return false;
  }
  private async workspaces(token: string) {
    return memberships.parse(await json(this.origin + '/api/workspaces', token));
  }
  private async current(s: Session, selectedWorkspace?: string) {
    if (!s.blackbox || s.expires <= Date.now()) throw Error('Sign in required');
    const data = await this.workspaces(s.blackbox.token);
    if (data.user_id !== s.blackbox.id) throw Error('Account changed');
    if (selectedWorkspace) {
      const selected =
        data.selected_workspace_id ?? (data.workspaces.length === 1 ? data.workspaces[0]?.id : undefined);
      if (selected !== selectedWorkspace) throw Error('Workspace changed');
    }
    return data.workspaces;
  }
  private async personal(s: Session, name: string) {
    const data = repository.parse(await json('https://api.github.com/repos/' + repo.parse(name), s.githubToken));
    if (data.full_name.toLowerCase() !== name.toLowerCase() || !data.permissions.pull)
      throw Error('No repository access');
    return data;
  }
  private viewer(s: Session): Viewer {
    const authorize = async (bindingId: string, name: string, permission: Permission) => {
      try {
        const b = this.binding(name);
        if (!b || b.id !== bindingId || (!this.config.hosted.funded && permission === 'spend')) return false;
        const [roles, personal, app] = await Promise.all([
          this.current(s, permission === 'trace' ? b.workspace : undefined),
          this.personal(s, name),
          appInstallation(this.config.credentials, name, this.config.hosted.slug),
        ]);
        const role = roles.find((w) => w.id === b.workspace)?.role;
        return Boolean(
          role &&
            personal.id === b.repositoryId &&
            app.id === b.installation &&
            this.binding(name)?.id === b.id &&
            allowed(role, personal.permissions, permission),
        );
      } catch {
        return false;
      }
    };
    return {
      githubId: s.github.id,
      userId: s.blackbox!.id,
      authorize,
      traceSpan: async (bindingId, name, session, trace) => {
        if (!/^[!-~]{1,128}$/.test(session) || !/^[0-9a-f]{32}$/.test(trace) || /^0+$/.test(trace)) return;
        if (!(await authorize(bindingId, name, 'trace'))) return;
        try {
          const qs = new URLSearchParams({ session_id: session });
          const detail = await json(this.origin + '/v1/traces/' + trace + '?' + qs, s.blackbox!.token);
          const span = serverSpan(detail, session, trace);
          if (span && (await authorize(bindingId, name, 'trace'))) return span;
        } catch {
          // Trace capture is optional and can expire independently of the test.
        }
      },
      bindings: async () => {
        const result: Binding[] = [];
        for (const row of this.db.prepare('SELECT binding FROM qa_connections WHERE active=1').all()) {
          const b: Binding = JSON.parse(String(row.binding));
          if (await authorize(b.id, b.repository, 'report')) result.push(b);
        }
        return result;
      },
    };
  }
  private async connect(request: Request, s: Session) {
    const input = choice.parse(Object.fromEntries(await request.formData()));
    if (!this.config.hosted.funded) return accessPage('funding', 403);
    const [roles, details, app] = await Promise.all([
      this.current(s),
      this.personal(s, input.repository),
      appInstallation(this.config.credentials, input.repository, this.config.hosted.slug),
    ]);
    if (
      !roles.some((w) => w.id === input.workspace && w.role === 'owner') ||
      !details.permissions.admin ||
      !details.permissions.push
    )
      throw Error('Owner permission required');
    if (this.binding(details.full_name)) return accessPage('connected', 409);
    if (input.automaticTests && app.permissions.contents !== 'write') throw Error('Test branch access required.');
    z.object({ workspace: z.literal(input.workspace) }).parse(
      await json(this.origin + '/api/workspaces/' + input.workspace + '/review-access', s.blackbox!.token, {}),
    );
    const b: Binding = {
      id: randomUUID(),
      repository: details.full_name,
      repositoryId: details.id,
      workspace: input.workspace,
      installation: app.id,
      budgetMinutes: input.budgetMinutes,
      automaticTests: !!input.automaticTests,
      fullRegression: !!input.fullRegression,
    };
    if (
      !this.db
        .prepare('INSERT OR IGNORE INTO qa_connections VALUES(?,?,?,?,1)')
        .run(b.id, b.repository, b.repositoryId, JSON.stringify(b)).changes
    )
      return accessPage('connected', 409);
    return redirect('/qa/reviews');
  }
  private async disconnect(request: Request, s: Session) {
    const form = await request.formData();
    const b = this.binding(repo.parse(form.get('repository')));
    if (!b || b.id !== form.get('binding')) throw Error('Unknown connection');
    if (!(await this.current(s)).some((w) => w.id === b.workspace && w.role === 'owner')) throw Error('Owner required');
    if (this.db.prepare('UPDATE qa_connections SET active=0 WHERE id=? AND active=1').run(b.id).changes)
      this.disconnected(b.id);
    return redirect('/qa/connect');
  }
  private login(target: string) {
    if (
      !target.startsWith('/qa/') ||
      target.startsWith('/qa/auth/') ||
      target.length > 4096 ||
      this.logins.size >= 1024
    )
      throw Error('Invalid login');
    const browser = secret(),
      state = secret(),
      verifier = secret();
    this.logins.set(browser, { target, state, expires: Date.now() + 600000, verifier });
    const params = new URLSearchParams({
      client_id: this.config.hosted.clientId,
      redirect_uri: this.origin + '/qa/auth/github/callback',
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
    return accessPage('signin', 200, 'https://github.com/login/oauth/authorize?' + params, cookie(browser, 600));
  }
  private async callback(browser: string, url: URL) {
    const login = this.logins.get(browser);
    if (!login || login.state !== url.searchParams.get('state')) throw Error('Invalid authorization');
    this.logins.delete(browser);
    const code = url.searchParams.get('code');
    if (!code || this.sessions.size >= 5000) throw Error('Authorization cancelled');
    const githubToken = z.object({ access_token: z.string().min(1) }).parse(
      await json('https://github.com/login/oauth/access_token', undefined, {
        client_id: this.config.hosted.clientId,
        client_secret: this.config.hosted.clientSecret,
        code,
        redirect_uri: this.origin + '/qa/auth/github/callback',
        code_verifier: login.verifier,
      }),
    ).access_token;
    const github = account.parse(await json('https://api.github.com/user', githubToken));
    const key = secret();
    this.sessions.set(key, { githubToken, github, target: login.target, expires: Date.now() + 600000 });
    return redirect('/explorer?twright=link', key, 600);
  }
  private async link(request: Request, key: string, s: Session) {
    const header = request.headers.get('authorization');
    if (!header?.startsWith('Bearer ') || s.blackbox) throw Error('Sign in first');
    const token = header.slice(7);
    const { user_id: subject } = await this.workspaces(token);
    if (this.sessions.get(key) !== s || s.expires <= Date.now()) throw Error('Session expired');
    const known = this.db.prepare('SELECT subject FROM qa_accounts WHERE github=?').get(s.github.id);
    if (!known && request.headers.get('x-twright-link') !== String(s.github.id))
      return Response.json({ login: s.github.login, id: s.github.id }, { status: 409 });
    if (!known) this.db.prepare('INSERT INTO qa_accounts VALUES (?,?)').run(s.github.id, subject);
    else if (known.subject !== subject) throw Error('Use the linked account');
    this.sessions.delete(key);
    const session = secret(),
      location = s.target;
    this.sessions.set(session, {
      ...s,
      blackbox: { token, id: subject },
      target: '/qa/reviews',
      expires: Date.now() + 3600000,
    });
    return bindCookie(Response.json({ location }), session);
  }
  async handle(request: Request, handler: (request: Request, viewer: Viewer) => Promise<Response>): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const get = request.method === 'GET';
    const key = tokenFor(request);
    const api = path.startsWith('/qa/api/') || path.startsWith('/qa/auth/link');
    try {
      if (
        url.origin !== this.origin ||
        !path.startsWith('/qa/') ||
        (!get && request.method !== 'HEAD' && request.headers.get('origin') !== this.origin)
      )
        throw Error('Invalid origin');
      for (const map of [this.logins, this.sessions])
        for (const [k, v] of map) if (v.expires <= Date.now()) map.delete(k);
      if (get && path === '/qa/auth/github/callback') return await this.callback(key, url);
      const session = this.sessions.get(key);
      if (!get && request.method === 'POST' && path === '/qa/auth/logout') {
        if (session) session.expires = 0;
        this.sessions.delete(key);
        return redirect('/qa/connect', '', 0);
      }
      if (session && path === '/qa/auth/link' && request.method === 'POST')
        return await this.link(request, key, session);
      if (!session?.blackbox) {
        if (!get || api || request.headers.has('range')) return new Response(null, { status: 401 });
        return this.login(path + url.search);
      }
      if (request.method === 'POST') {
        if (path === '/qa/connect') return await this.connect(request, session);
        if (path === '/qa/disconnect') return await this.disconnect(request, session);
        if (path === '/qa/workspaces') {
          const name = z
            .string()
            .trim()
            .min(1)
            .max(120)
            .parse((await request.formData()).get('name'));
          const previous = await this.workspaces(session.blackbox.token);
          if (previous.user_id !== session.blackbox.id) throw Error('Account changed');
          if (!previous.workspaces.some((w) => w.role === 'owner')) {
            await json(this.origin + '/api/workspaces', session.blackbox.token, { name });
            if (previous.selected_workspace_id)
              await json(
                this.origin + '/api/workspaces/' + previous.selected_workspace_id + '/select',
                session.blackbox.token,
                {},
              );
          }
          return redirect('/qa/connect');
        }
      }
      const viewer = this.viewer(session);
      if (get && path === '/qa/connect') {
        const workspaces = (await this.current(session)).filter((w) => w.role === 'owner');
        return connectPage(session.github.login, workspaces, await viewer.bindings(), this.config.hosted);
      }
      return await handler(request, viewer);
    } catch {
      return api ? new Response(null, { status: 403 }) : accessPage('denied', 403);
    }
  }
}
