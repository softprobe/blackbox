import { z } from 'zod';
import { workspaceRepositories } from './library-git.js';
import { httpsOrigin, memberships } from './qa-access.js';

export const workspaceConfig = z.strictObject({
  origin: httpsOrigin,
  workspaceId: z.uuid(),
  repositories: workspaceRepositories.optional(),
});
type Workspace = z.infer<typeof workspaceConfig>;
type Access = 'shell' | 'member' | 'admin' | 'owner';
const reject = (status: number) => new Response(null, { status });

// Blackbox also accepts scoped MCP credentials. Restrict this surface to the
// signed-in browser. Only the configured Blackbox gateway authenticates the JWT.
async function authorize(request: Request, workspace: Workspace, operator: boolean): Promise<Access | Response> {
  const authorization = request.headers.get('Authorization');
  const payload = authorization?.match(/^Bearer [\w-]+\.([\w-]+)\.[\w-]+$/)?.[1];
  if (!authorization || !payload) return reject(401);
  if (request.headers.get('X-Workspace-Id') !== workspace.workspaceId) return reject(403);
  let subject: string;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (claims.aud !== 'authenticated' || !z.uuid().safeParse(claims.sub).success) return reject(401);
    subject = claims.sub;
  } catch {
    return reject(401);
  }
  try {
    const response = await fetch(workspace.origin + '/api/workspaces', {
      headers: { Authorization: authorization, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (response.status === 401 || response.status === 403) return reject(response.status);
    if (!response.ok) return reject(503);
    const current = memberships.parse(await response.json());
    if (current.user_id !== subject) return reject(401);
    const { workspaces, selected_workspace_id } = current;
    const selected = selected_workspace_id ?? (workspaces.length === 1 ? workspaces[0]?.id : undefined);
    if (selected !== workspace.workspaceId) return reject(403);
    const role = workspaces.find((w) => w.id === selected)?.role;
    if (!role || role === 'viewer' || (operator && role === 'member')) return reject(403);
    return role;
  } catch {
    return reject(503);
  }
}

export async function workspaceDashboard(
  request: Request,
  workspace: Workspace,
  serve: (request: Request, access: Access) => Promise<Response>,
) {
  const url = new URL(request.url);
  if (url.origin !== workspace.origin || !url.pathname.startsWith('/qa/workspace/') || url.search) return reject(404);
  const path = url.pathname.slice('/qa/workspace'.length);
  const origin = request.headers.get('Origin');
  if ((origin !== null || request.method === 'POST') && origin !== url.origin) return reject(403);
  const read = request.method === 'GET';
  if (read && path === '/available') return new Response(null, { status: 204, headers: { 'X-Twright': 'available' } });
  if (read && /^\/(?:dashboard\.js|runs(?:\/[a-f0-9]{32})?)$/.test(path))
    return serve(new Request(url.origin + path), 'shell');

  const video = /^\/watch\/[a-f0-9]{64}\.webm$/.test(path);
  const operator = path === '/api/qa' || path === '/api/qa/start' || path === '/api/qa/stop';
  if (path === '/api/library') {
    if (request.method !== 'POST') return reject(405);
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) return reject(415);
  } else if (operator) {
    if (request.method !== (path === '/api/qa' ? 'GET' : 'POST')) return reject(405);
  } else if (
    !(video && (read || request.method === 'HEAD')) &&
    !(read && /^\/api\/runs(?:\/[a-f0-9]{32})?$/.test(path))
  )
    return reject(404);

  const role = await authorize(request, workspace, operator);
  if (role instanceof Response) return role;
  // The controller never receives a browser credential or caller-supplied identity.
  const headers = new Headers();
  for (const key of ['Origin', 'Range', 'Content-Type']) {
    const value = request.headers.get(key);
    if (value !== null) headers.set(key, value);
  }
  const body = request.method === 'POST' ? await request.arrayBuffer() : undefined;
  return serve(new Request(url.origin + path, { method: request.method, headers, body }), role);
}

export function runRedirect(path: string, workspace: Workspace) {
  const target = /^\/runs(?:\/([a-f0-9]{32}))?$/.exec(path);
  if (path !== '/' && !target) return reject(404);
  const url = new URL('/explorer?twright=runs', workspace.origin);
  if (target?.[1]) url.searchParams.set('run', target[1]);
  return Response.redirect(url, 303);
}
