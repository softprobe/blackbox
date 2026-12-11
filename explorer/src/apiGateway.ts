/**
 * Transparent in-Worker API gateway.
 *
 * Clients call /api/* with a session JWT or a Workspace/Agent Ingestion Key.
 * or X-Softprobe-Demo: 1 for read-only interactive demo mode.
 * Middleware strips spoofed identity headers, validates the credential, resolves workspace,
 * and mints a short-lived Softprobe assertion (clients never send the assertion).
 * This middleware only authorizes requests. It translates an already-issued caller
 * credential into an internal assertion and never mints an Ingestion Key.
 */

import {
  ASSERTION_HEADER,
  TENANT_HINT_HEADER,
  DEV_ASSERTION_SECRET,
  isWorkspaceUuid,
  mintSoftprobeAssertion,
} from "./assertionAuth";
import { DEMO_DEFAULT_WORKSPACE_ID, DEMO_HEADER } from "./demoWorkspace";
import { FIXTURE_BEARER_TOKEN, FIXTURE_USER_ID, FIXTURE_WORKSPACE_ID } from "./devFixture";
import {
  hashIngestionKey,
  isFixtureWorkspaceIngestionKeyRevoked,
  isOpaqueIngestionKey,
  lookupFixtureAgentIngestionKey,
  lookupFixtureWorkspaceIngestionKey,
  type ResolvedAgentIngestionKey,
} from "./workspaceGateway";
import { workspaceRestHeaders } from "./workspaceDb";
import {
  isSoftprobeApiKeyReadRequest,
  isThelakeProxyPath,
  thelakeUpstreamPath,
} from "./thelakeProxy";
import { fetchSupabaseAuthUser, isMcpIssuedJwt, verifyMcpAccessToken } from "./mcp/oauth";

export type AuthMode = "local" | "supabase";

export const DEFAULT_LOCAL_WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";

export type GatewayEnv = {
  AUTH_MODE?: string;
  LOCAL_WORKSPACE_ID?: string;
  SUPABASE_URL?: string;
  SUPABASE_ANON_KEY?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  ASSERTION_HMAC_SECRET?: string;
  DEV_FIXTURES?: string;
  ENVIRONMENT?: string;
  DEMO_WORKSPACE_ID?: string;
  DEMO_AGENT_INGESTION_KEY?: string;
};

export function authMode(env: Pick<GatewayEnv, "AUTH_MODE">): AuthMode {
  return env.AUTH_MODE?.trim().toLowerCase() === "local" ? "local" : "supabase";
}

export function localWorkspaceId(env: Pick<GatewayEnv, "LOCAL_WORKSPACE_ID">): string {
  const configured = env.LOCAL_WORKSPACE_ID;
  return isWorkspaceUuid(configured) ? configured.trim() : DEFAULT_LOCAL_WORKSPACE_ID;
}

export function isAllowedDemoReadRequest(pathname: string, method: string): boolean {
  const upper = method.toUpperCase();
  const p = pathname.replace(/\/+$/, "") || "/";
  const upstream = thelakeUpstreamPath(p);
  if (upper === "GET") {
    return (
      upstream !== null ||
      p === "/api/ops/findings" ||
      p.startsWith("/api/ops/findings/") ||
      p === "/api/ops/policies" ||
      p.startsWith("/api/ops/policies/") ||
      p === "/api/agents"
    );
  }
  if (upper === "POST") {
    return (
      upstream === "/v1/sessions/search" ||
      upstream === "/v1/spans/search" ||
      upstream === "/v1/traces/search"
    );
  }
  return false;
}

const SPOOFABLE_HEADERS = [
  ASSERTION_HEADER,
  TENANT_HINT_HEADER,
  "x-user-id",
  "x-user-email",
  "x-tenant-id",
  "x-workspace-id",
  "x-softprobe-user",
  "x-softprobe-tenant",
];

type SupabaseUser = {
  id: string;
  email?: string;
  workspaceId?: string;
  app_metadata?: Record<string, unknown>;
  user_metadata?: Record<string, unknown>;
};

function bearerToken(request: Request): string {
  const raw = request.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return m?.[1]?.trim() ?? "";
}

const INGESTION_KEY_INGEST_PATHS = new Set(["/v1/traces", "/v1/logs", "/v1/scores"]);

/** Ingestion Keys can only write telemetry through the Explorer TheLake proxy. */
export function isIngestionKeyIngestRequest(request: Request): boolean {
  const upstreamPath = thelakeUpstreamPath(new URL(request.url).pathname);
  const canonicalPath = upstreamPath?.replace(/\/+$/, "") || "";
  return INGESTION_KEY_INGEST_PATHS.has(canonicalPath) &&
    (request.method === "POST" || request.method === "OPTIONS");
}

function isThelakeApiKeyReadRequest(request: Request): boolean {
  const upstreamPath = thelakeUpstreamPath(new URL(request.url).pathname);
  return upstreamPath !== null && isSoftprobeApiKeyReadRequest(request.method, upstreamPath);
}

/** Shared denial for Worker paths that bypass the normal API gateway. */
export function ingestionKeyScopeDenial(request: Request): Response | null {
  const accessToken = bearerToken(request);
  if (!isOpaqueIngestionKey(accessToken) || isIngestionKeyIngestRequest(request)) return null;
  return new Response(
    JSON.stringify({
      message: "Ingestion Keys are restricted to telemetry ingestion",
      code: "ingestion_key_scope_denied",
    }),
    {
      status: 403,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    },
  );
}

function isFixtureBearer(env: GatewayEnv, token: string): boolean {
  return env.DEV_FIXTURES === "true" && token === FIXTURE_BEARER_TOKEN;
}

async function fetchSupabaseUser(env: GatewayEnv, accessToken: string): Promise<SupabaseUser | null> {
  return fetchSupabaseAuthUser(env, accessToken);
}

export async function authenticateUserBearer(
  env: GatewayEnv,
  accessToken: string,
  origin?: string,
): Promise<SupabaseUser | null> {
  const mcpUser = await verifyMcpAccessToken(env, accessToken, origin);
  if (mcpUser) return mcpUser;
  if (isMcpIssuedJwt(accessToken)) return null;
  return fetchSupabaseUser(env, accessToken);
}

export async function isAuthorizedUserBearer(
  env: GatewayEnv,
  accessToken: string,
  origin?: string,
): Promise<boolean> {
  if (isOpaqueIngestionKey(accessToken)) return false;
  if (authMode(env) === "local") return true;
  if (!accessToken) return false;
  if (isFixtureBearer(env, accessToken)) return true;
  return (await authenticateUserBearer(env, accessToken, origin)) !== null;
}

async function membershipWorkspaceIds(env: GatewayEnv, userId: string): Promise<string[]> {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return [];
  const response = await fetch(
    `${env.SUPABASE_URL.replace(/\/$/, "")}/rest/v1/workspace_members?select=workspace_id&user_id=eq.${encodeURIComponent(userId)}&status=eq.active&order=workspace_id.asc`,
    { headers: workspaceRestHeaders(env) },
  );
  if (!response.ok) return [];
  const rows = (await response.json()) as Array<{ workspace_id?: unknown }>;
  if (!Array.isArray(rows)) return [];
  return [
    ...new Set(rows.map((r) => r.workspace_id).filter(isWorkspaceUuid).map((id) => id.trim())),
  ];
}

async function selectedWorkspaceIdFromDb(env: GatewayEnv, userId: string): Promise<string | null> {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return null;
  const response = await fetch(
    `${env.SUPABASE_URL.replace(/\/$/, "")}/rest/v1/user_workspace_state?select=selected_workspace_id&user_id=eq.${encodeURIComponent(userId)}&limit=1`,
    { headers: workspaceRestHeaders(env) },
  );
  if (!response.ok) return null;
  const rows = (await response.json()) as Array<{ selected_workspace_id?: unknown }>;
  const raw = Array.isArray(rows) ? rows[0]?.selected_workspace_id : null;
  return isWorkspaceUuid(raw) ? String(raw).trim() : null;
}

/**
 * Pick active workspace: selected id if membership; else sole membership.
 * Many + no valid selection → needPicker.
 */
export function pickWorkspaceId(
  memberships: string[],
  selectedWorkspaceId?: string | null,
): { workspaceId?: string; needPicker: boolean } {
  if (memberships.length === 0) return { needPicker: false };
  if (selectedWorkspaceId && memberships.includes(selectedWorkspaceId)) {
    return { workspaceId: selectedWorkspaceId, needPicker: false };
  }
  if (memberships.length === 1) return { workspaceId: memberships[0], needPicker: false };
  return { needPicker: true };
}

export async function resolveAgentIngestionKey(
  env: GatewayEnv,
  ingestionKey: string,
): Promise<ResolvedAgentIngestionKey | null> {
  if (env.DEV_FIXTURES === "true") {
    return (
      lookupFixtureWorkspaceIngestionKey(ingestionKey) ??
      lookupFixtureAgentIngestionKey(ingestionKey)
    );
  }
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return null;
  const keyHash = await hashIngestionKey(ingestionKey);
  const base = env.SUPABASE_URL.replace(/\/$/, "");
  const headers = workspaceRestHeaders(env);

  const wsKeyRes = await fetch(
    `${base}/rest/v1/workspace_ingestion_keys?select=key_id,name,workspace_id,created_by&key_hash=eq.${encodeURIComponent(keyHash)}&revoked_at=is.null&limit=1`,
    { headers },
  );
  if (wsKeyRes.ok) {
    const wsRows = (await wsKeyRes.json()) as Array<{
      key_id?: unknown;
      name?: unknown;
      workspace_id?: unknown;
      created_by?: unknown;
    }>;
    const wsRow = Array.isArray(wsRows) ? wsRows[0] : null;
    if (wsRow && isWorkspaceUuid(wsRow.workspace_id)) {
      const workspaceId = String(wsRow.workspace_id).trim();
      const createdBy =
        typeof wsRow.created_by === "string" && wsRow.created_by.trim()
          ? wsRow.created_by.trim()
          : workspaceId;
      return {
        workspaceId,
        createdBy,
        ...(typeof wsRow.key_id === "string" && wsRow.key_id.trim()
          ? { keyId: wsRow.key_id.trim() }
          : {}),
        ...(typeof wsRow.name === "string" && wsRow.name.trim()
          ? { keyName: wsRow.name.trim() }
          : {}),
      };
    }
  }

  const agentRes = await fetch(
    `${base}/rest/v1/agents?select=agent_id,name,workspace_id&ingestion_key_hash=eq.${encodeURIComponent(keyHash)}&limit=1`,
    { headers },
  );
  if (!agentRes.ok) return null;
  const rows = (await agentRes.json()) as Array<{
    agent_id?: unknown;
    name?: unknown;
    workspace_id?: unknown;
  }>;
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row || !isWorkspaceUuid(row.workspace_id) || typeof row.agent_id !== "string" || !row.agent_id.trim()) {
    return null;
  }
  const workspaceId = String(row.workspace_id).trim();
  return {
    workspaceId,
    createdBy: workspaceId,
    agentId: row.agent_id.trim(),
    agentName: typeof row.name === "string" && row.name.trim() ? row.name.trim() : row.agent_id.trim(),
  };
}

function stripSpoofable(headers: Headers): void {
  for (const name of SPOOFABLE_HEADERS) {
    headers.delete(name);
  }
}

export function gatewayApplies(pathname: string): boolean {
  if (!pathname.startsWith("/api/") && !isThelakeProxyPath(pathname)) return false;
  if (pathname === "/api/auth/config") return false;
  if (pathname.startsWith("/api/internal/")) return false;
  // Slack OAuth callback is a browser redirect without Authorization.
  if (pathname.startsWith("/api/integrations/slack/oauth/callback")) return false;
  return true;
}

/** Paths allowed without an active workspace (workspace entry / invite acceptance). */
export function gatewayAllowsWithoutWorkspace(pathname: string, method?: string): boolean {
  const p = pathname.replace(/\/+$/, "") || "/";
  const upper = method?.toUpperCase();
  return p === "/api/workspaces" ||
    (/^\/api\/workspaces\/[^/]+\/select$/.test(p) && upper === "POST") ||
    (p === "/api/invites/accept" && upper === "POST") ||
    (p === "/api/account" && upper === "DELETE");
}

function isDisallowedForWorkspacePinnedToken(
  pathname: string,
  method: string,
  pinnedWorkspaceId?: string,
): boolean {
  const p = pathname.replace(/\/+$/, "") || "/";
  const upper = method.toUpperCase();
  if (p === "/api/account") return true;
  if (p === "/api/invites" || p.startsWith("/api/invites/")) return true;
  if (p === "/api/workspaces" || p.startsWith("/api/workspaces/")) {
    const wsMatch = /^\/api\/workspaces\/([^/]+)(\/.*)?$/.exec(p);
    if (wsMatch) {
      const targetWorkspaceId = decodeURIComponent(wsMatch[1] ?? "");
      if (!pinnedWorkspaceId || targetWorkspaceId !== pinnedWorkspaceId) return true;
      const subpath = wsMatch[2] ?? "";
      if (/^\/ingestion-keys(?:\/.*)?$/.test(subpath)) {
        return !(upper === "GET" || upper === "POST" || upper === "DELETE");
      }
      return upper !== "GET";
    }
    return upper !== "GET";
  }
  if ((p === "/api/lisa/instances" || p.startsWith("/api/lisa/instances/")) && upper !== "GET") {
    return true;
  }
  return false;
}

export type GatewayResult =
  | { ok: true; request: Request }
  | { ok: false; response: Response };

export async function applyApiGateway(request: Request, env: GatewayEnv): Promise<GatewayResult> {
  const headers = new Headers(request.headers);
  stripSpoofable(headers);

  const pathname = new URL(request.url).pathname;
  // Browser preflights do not carry Authorization. Let only the ingestion
  // routes reach the proxy's existing OPTIONS handler.
  if (request.method === "OPTIONS" && isIngestionKeyIngestRequest(request)) {
    return { ok: true, request: new Request(request, { headers }) };
  }

  const isDemoHeader = request.headers.get(DEMO_HEADER) === "1";
  const accessToken = bearerToken(request);
  const mode = authMode(env);
  if (mode === "supabase" && !accessToken && !isDemoHeader) {
    return {
      ok: false,
      response: new Response(JSON.stringify({ message: "Missing Authorization" }), {
        status: 401,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      }),
    };
  }

  const scopeDenial = ingestionKeyScopeDenial(request);
  if (scopeDenial) return { ok: false, response: scopeDenial };

  const secret = env.ASSERTION_HMAC_SECRET || DEV_ASSERTION_SECRET;

  let assertion: string;
  try {
    if (isDemoHeader && (!accessToken || isFixtureBearer(env, accessToken))) {
      if (!isAllowedDemoReadRequest(pathname, request.method)) {
        return {
          ok: false,
          response: new Response(JSON.stringify({ message: "Demo mode is read-only" }), {
            status: 403,
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
          }),
        };
      }
      let demoWorkspaceId =
        env.DEMO_WORKSPACE_ID && isWorkspaceUuid(env.DEMO_WORKSPACE_ID)
          ? env.DEMO_WORKSPACE_ID.trim()
          : DEMO_DEFAULT_WORKSPACE_ID;
      if (env.DEMO_AGENT_INGESTION_KEY && isOpaqueIngestionKey(env.DEMO_AGENT_INGESTION_KEY)) {
        const resolvedDemo = await resolveAgentIngestionKey(env, env.DEMO_AGENT_INGESTION_KEY);
        if (resolvedDemo) demoWorkspaceId = resolvedDemo.workspaceId;
      }
      assertion = await mintSoftprobeAssertion(
        {
          sub: "demo-visitor",
          workspace_id: demoWorkspaceId,
          roles: ["member"],
        },
        secret,
      );
    } else if (mode === "local") {
      if (isOpaqueIngestionKey(accessToken)) {
        const resolved =
          lookupFixtureWorkspaceIngestionKey(accessToken) ??
          lookupFixtureAgentIngestionKey(accessToken);
        if (!resolved && (await isFixtureWorkspaceIngestionKeyRevoked(accessToken))) {
          return {
            ok: false,
            response: new Response(JSON.stringify({ message: "Invalid or revoked Ingestion Key" }), {
              status: 401,
              headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
            }),
          };
        }
        assertion = await mintSoftprobeAssertion(
          resolved
            ? {
                sub: resolved.createdBy,
                workspace_id: resolved.workspaceId,
                ...(resolved.agentId ? { agent_id: resolved.agentId } : {}),
                ...(resolved.agentName ? { agent_name: resolved.agentName } : {}),
                capabilities: ["ingest"],
                roles: ["member"],
              }
            : {
                sub: "local-agent",
                workspace_id: localWorkspaceId(env),
                capabilities: ["ingest"],
                roles: ["member"],
              },
          secret,
        );
      } else {
        assertion = await mintSoftprobeAssertion(
          {
            sub: "local-user",
            workspace_id: localWorkspaceId(env),
            roles: ["owner", "member"],
          },
          secret,
        );
      }
    } else if (isFixtureBearer(env, accessToken)) {
      assertion = await mintSoftprobeAssertion(
        {
          sub: FIXTURE_USER_ID,
          workspace_id: FIXTURE_WORKSPACE_ID,
          roles: ["member"],
        },
        secret,
      );
    } else if (isOpaqueIngestionKey(accessToken)) {
      const resolved = await resolveAgentIngestionKey(env, accessToken);
      if (!resolved) {
        return {
          ok: false,
          response: new Response(JSON.stringify({ message: "Invalid or revoked Ingestion Key" }), {
            status: 401,
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
          }),
        };
      }
      assertion = await mintSoftprobeAssertion(
        {
          sub: resolved.createdBy,
          workspace_id: resolved.workspaceId,
          ...(resolved.agentId ? { agent_id: resolved.agentId } : {}),
          ...(resolved.agentName ? { agent_name: resolved.agentName } : {}),
          capabilities: ["ingest"],
          roles: ["member"],
        },
        secret,
      );
    } else {
      const origin = new URL(request.url).origin;
      const user = await authenticateUserBearer(env, accessToken, origin);
      if (!user) {
        if (isThelakeApiKeyReadRequest(request)) {
          return { ok: true, request: new Request(request, { headers }) };
        }
        return {
          ok: false,
          response: new Response(JSON.stringify({ message: "Invalid session or Ingestion Key" }), {
            status: 401,
            headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
          }),
        };
      }
      if (user.workspaceId) {
        if (isDisallowedForWorkspacePinnedToken(pathname, request.method, user.workspaceId)) {
          return {
            ok: false,
            response: new Response(
              JSON.stringify({ message: "Workspace-scoped token cannot modify account or workspaces" }),
              {
                status: 403,
                headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
              },
            ),
          };
        }
        if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) {
          const memberships = await membershipWorkspaceIds(env, user.id);
          if (!memberships.includes(user.workspaceId)) {
            return {
              ok: false,
              response: new Response(JSON.stringify({ message: "No workspace membership for this user" }), {
                status: 403,
                headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
              }),
            };
          }
        } else if (env.DEV_FIXTURES !== "true") {
          return {
            ok: false,
            response: new Response(JSON.stringify({ message: "No workspace membership for this user" }), {
              status: 403,
              headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
            }),
          };
        }
        assertion = await mintSoftprobeAssertion(
          {
            sub: user.id,
            workspace_id: user.workspaceId,
            ...(user.email ? { email: user.email } : {}),
            workspace_pinned: true,
            roles: ["member"],
          },
          secret,
        );
      } else if (user.id === FIXTURE_USER_ID && env.DEV_FIXTURES === "true") {
        assertion = await mintSoftprobeAssertion(
          {
            sub: FIXTURE_USER_ID,
            workspace_id: FIXTURE_WORKSPACE_ID,
            roles: ["member"],
          },
          secret,
        );
      } else {
        const memberships = await membershipWorkspaceIds(env, user.id);
        const selected = await selectedWorkspaceIdFromDb(env, user.id);
        const picked = pickWorkspaceId(memberships, selected);

        if (!picked.workspaceId) {
          if (gatewayAllowsWithoutWorkspace(pathname, request.method)) {
            // List/create/select workspaces or accept/delete without active lake access — handlers check membership directly.
            assertion = await mintSoftprobeAssertion(
              {
                sub: user.id,
                email: user.email,
                roles: ["member"],
              },
              secret,
            );
          } else if (picked.needPicker) {
            return {
              ok: false,
              response: new Response(
                JSON.stringify({ message: "Select a workspace", code: "workspace_picker_required" }),
                {
                  status: 409,
                  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
                },
              ),
            };
          } else {
            return {
              ok: false,
              response: new Response(JSON.stringify({ message: "No workspace membership for this user" }), {
                status: 403,
                headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
              }),
            };
          }
        } else {
          assertion = await mintSoftprobeAssertion(
            {
              sub: user.id,
              workspace_id: picked.workspaceId,
              email: user.email,
              roles: ["member"],
            },
            secret,
          );
        }
      }
    }
  } catch (err) {
    return {
      ok: false,
      response: new Response(
        JSON.stringify({ message: err instanceof Error ? err.message : "Gateway auth failed" }),
        {
          status: 500,
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
        },
      ),
    };
  }

  headers.set(ASSERTION_HEADER, assertion);
  return {
    ok: true,
    request: new Request(request, { headers }),
  };
}
