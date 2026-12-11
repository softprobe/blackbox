/**
 * MCP OAuth 2.1 bridge on Explorer (resource server + lightweight AS).
 *
 * Clients: Cursor / Claude discover via RFC9728 + RFC8414, DCR (RFC7591),
 * authorize in the browser (Supabase login), exchange code+PKCE for an
 * Explorer-signed MCP access token and sealed refresh token, then call
 * POST /mcp with Bearer.
 */

import { DEV_ASSERTION_SECRET, isWorkspaceUuid } from "../assertionAuth";
import { FIXTURE_BEARER_TOKEN, FIXTURE_USER_ID } from "../devFixture";
import {
  signHs256Jwt,
  verifyHs256Jwt,
  sha256Base64Url,
  sealJson,
  openSealedJson,
  isAllowedRedirectUri,
  matchesRegisteredRedirectUri,
} from "./oauthCrypto";

export const MCP_OAUTH_ISS = "softprobe-explorer-mcp";
export const MCP_CLIENT_AUD = "mcp-oauth-client";
export const MCP_CODE_AUD = "mcp-oauth-code";
export const MCP_ACCESS_AUD = "mcp-oauth-access";
export const MCP_REFRESH_AUD = "mcp-oauth-refresh";
export const MCP_SCOPE = "softprobe";
export const MCP_ACCESS_TOKEN_TTL_SEC = 30 * 24 * 3600;
export const MCP_REFRESH_TOKEN_TTL_SEC = 365 * 24 * 3600;

export type McpOAuthEnv = {
  ASSERTION_HMAC_SECRET?: string;
  SUPABASE_URL?: string;
  SUPABASE_ANON_KEY?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  DEV_FIXTURES?: string;
};

export type McpTokenUser = {
  id: string;
  email?: string;
  workspaceId?: string;
};

function oauthSecret(env: McpOAuthEnv): string {
  return env.ASSERTION_HMAC_SECRET || DEV_ASSERTION_SECRET;
}

export function mcpResourceUrl(origin: string): string {
  return `${origin.replace(/\/$/, "")}/mcp`;
}

export function issuerUrl(origin: string): string {
  return origin.replace(/\/$/, "");
}

export function jsonResponse(body: unknown, status = 200, extra: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extra,
    },
  });
}

export function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("origin") || "*";
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers":
      "authorization, content-type, accept, mcp-protocol-version, mcp-session-id",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

export function protectedResourceMetadata(origin: string): Record<string, unknown> {
  const resource = mcpResourceUrl(origin);
  return {
    resource,
    authorization_servers: [issuerUrl(origin)],
    bearer_methods_supported: ["header"],
    scopes_supported: [MCP_SCOPE],
  };
}

export function authorizationServerMetadata(origin: string): Record<string, unknown> {
  const base = issuerUrl(origin);
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [MCP_SCOPE],
  };
}

export function wwwAuthenticate(origin: string): string {
  const meta = `${issuerUrl(origin)}/.well-known/oauth-protected-resource`;
  return `Bearer realm="softprobe", resource_metadata="${meta}"`;
}

type ClientPayload = {
  redirect_uris: string[];
  client_name?: string;
};

export async function registerClient(
  env: McpOAuthEnv,
  body: unknown,
): Promise<{ client_id: string; client_id_issued_at: number; redirect_uris: string[] }> {
  if (!body || typeof body !== "object") throw new Error("Invalid registration body");
  const raw = body as Record<string, unknown>;
  const uris = Array.isArray(raw.redirect_uris)
    ? raw.redirect_uris.filter((u): u is string => typeof u === "string" && u.trim().length > 0)
    : [];
  if (uris.length === 0) throw new Error("redirect_uris required");
  for (const uri of uris) {
    if (!isAllowedRedirectUri(uri)) {
      throw new Error(`redirect_uri not allowed: ${uri}`);
    }
  }
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    iss: MCP_OAUTH_ISS,
    aud: MCP_CLIENT_AUD,
    redirect_uris: uris,
    client_name: typeof raw.client_name === "string" ? raw.client_name.slice(0, 120) : "mcp-client",
    iat: now,
    exp: now + 365 * 24 * 3600,
    jti: crypto.randomUUID(),
  };
  const client_id = await signHs256Jwt(payload, oauthSecret(env));
  return { client_id, client_id_issued_at: now, redirect_uris: uris };
}

function decodeCrossEnvClientPayload(
  clientId: string,
  nowSec: number,
): Record<string, unknown> | null {
  const parts = clientId.trim().split(".");
  if (parts.length !== 3 || !parts[2]) return null;
  const header = decodeJwtSegment(parts[0]!);
  if (header?.alg !== "HS256") return null;
  const payload = decodeJwtPayloadUnverified(clientId);
  if (!payload) return null;
  if (payload.iss !== MCP_OAUTH_ISS || payload.aud !== MCP_CLIENT_AUD) return null;
  if (typeof payload.exp === "number" && payload.exp < nowSec) return null;
  return payload;
}

export async function verifyClient(
  env: McpOAuthEnv,
  clientId: string,
): Promise<ClientPayload | null> {
  const nowSec = Math.floor(Date.now() / 1000);
  const verified = await verifyHs256Jwt(clientId, oauthSecret(env), {
    iss: MCP_OAUTH_ISS,
    aud: MCP_CLIENT_AUD,
    nowSec,
  });
  const payload = verified ?? decodeCrossEnvClientPayload(clientId, nowSec);
  if (!payload) return null;
  const rawUris = Array.isArray(payload.redirect_uris) ? payload.redirect_uris : [];
  if (rawUris.length === 0) return null;
  const uris: string[] = [];
  for (const uri of rawUris) {
    if (typeof uri !== "string" || !isAllowedRedirectUri(uri)) return null;
    uris.push(uri);
  }
  return {
    redirect_uris: uris,
    client_name: typeof payload.client_name === "string" ? payload.client_name : undefined,
  };
}

export type CompleteAuthInput = {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method?: string;
  state?: string;
  resource?: string;
  access_token: string;
};

function decodeJwtSegment(segment: string): Record<string, unknown> | null {
  try {
    const padded = segment.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((segment.length + 3) % 4);
    const parsed = JSON.parse(atob(padded));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function decodeJwtPayloadUnverified(token: string): Record<string, unknown> | null {
  const parts = token.trim().split(".");
  if (parts.length !== 3) return null;
  return decodeJwtSegment(parts[1]!);
}

export function isMcpIssuedJwt(token: string): boolean {
  const payload = decodeJwtPayloadUnverified(token);
  return payload?.iss === MCP_OAUTH_ISS;
}

export async function verifyMcpAccessToken(
  env: McpOAuthEnv,
  token: string,
  expectedOrigin?: string,
  opts: { nowSec?: number } = {},
): Promise<McpTokenUser | null> {
  const payload = await verifyHs256Jwt(token, oauthSecret(env), {
    iss: MCP_OAUTH_ISS,
    aud: MCP_ACCESS_AUD,
    nowSec: opts.nowSec,
  });
  if (!payload) return null;
  if (typeof payload.sub !== "string" || !payload.sub.trim()) return null;
  if (
    expectedOrigin &&
    typeof payload.resource === "string" &&
    payload.resource.replace(/\/$/, "") !== mcpResourceUrl(expectedOrigin).replace(/\/$/, "")
  ) {
    return null;
  }
  let workspaceId: string | undefined;
  if (payload.workspace_id !== undefined) {
    if (!isWorkspaceUuid(payload.workspace_id)) return null;
    workspaceId = payload.workspace_id.trim();
  }
  const email =
    typeof payload.email === "string" && payload.email.trim() ? payload.email.trim() : undefined;
  return {
    id: payload.sub.trim(),
    ...(email ? { email } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  };
}

export async function mintWorkspaceMcpAccessToken(
  env: McpOAuthEnv,
  input: {
    sub: string;
    workspaceId: string;
    origin: string;
    email?: string;
    ttlSec?: number;
  },
): Promise<string> {
  const sub = input.sub.trim();
  const workspaceId = input.workspaceId.trim();
  if (!sub) throw new Error("Missing token subject");
  if (!isWorkspaceUuid(workspaceId)) throw new Error("Invalid workspaceId");
  const now = Math.floor(Date.now() / 1000);
  const ttlSec = input.ttlSec ?? MCP_ACCESS_TOKEN_TTL_SEC;
  return signHs256Jwt(
    {
      iss: MCP_OAUTH_ISS,
      aud: MCP_ACCESS_AUD,
      sub,
      ...(input.email ? { email: input.email } : {}),
      workspace_id: workspaceId,
      client_id: "lisa-workspace-vm",
      resource: mcpResourceUrl(input.origin),
      scope: MCP_SCOPE,
      iat: now,
      exp: now + ttlSec,
      jti: crypto.randomUUID(),
    },
    oauthSecret(env),
  );
}

export async function fetchSupabaseAuthUser(
  env: McpOAuthEnv,
  accessToken: string,
): Promise<McpTokenUser | null> {
  const supabaseUrl = env.SUPABASE_URL?.trim().replace(/\/$/, "");
  if (!supabaseUrl) return null;
  const apikey = env.SUPABASE_ANON_KEY || env.SUPABASE_SERVICE_ROLE_KEY || accessToken;
  try {
    const response = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: {
        apikey,
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
      },
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { id?: unknown; email?: unknown };
    if (typeof body?.id !== "string" || !body.id.trim()) return null;
    const email = typeof body.email === "string" && body.email.trim() ? body.email.trim() : undefined;
    return { id: body.id.trim(), ...(email ? { email } : {}) };
  } catch {
    return null;
  }
}

async function resolveAuthorizeUser(
  env: McpOAuthEnv,
  accessToken: string,
  origin: string,
): Promise<McpTokenUser> {
  const token = accessToken.trim();
  if (!token) throw new Error("Missing user access token");
  if (env.DEV_FIXTURES === "true" && token === FIXTURE_BEARER_TOKEN) {
    return { id: FIXTURE_USER_ID };
  }
  const mcpUser = await verifyMcpAccessToken(env, token, origin);
  if (mcpUser) {
    if (mcpUser.workspaceId) {
      throw new Error("Invalid or expired user access token");
    }
    return mcpUser;
  }
  if (isMcpIssuedJwt(token)) throw new Error("Invalid or expired user access token");

  if (env.SUPABASE_URL?.trim()) {
    const supabaseUser = await fetchSupabaseAuthUser(env, token);
    if (supabaseUser) return supabaseUser;
    if (env.DEV_FIXTURES !== "true") {
      throw new Error("Invalid or expired user access token");
    }
  }

  if (env.DEV_FIXTURES === "true") {
    const claims = decodeJwtPayloadUnverified(token);
    if (typeof claims?.sub === "string" && claims.sub.trim()) {
      const email =
        typeof claims.email === "string" && claims.email.trim() ? claims.email.trim() : undefined;
      return { id: claims.sub.trim(), ...(email ? { email } : {}) };
    }
    return { id: FIXTURE_USER_ID };
  }

  throw new Error("Invalid or expired user access token");
}

export async function mintAuthorizationCode(
  env: McpOAuthEnv,
  origin: string,
  input: CompleteAuthInput,
): Promise<{ redirect_url: string }> {
  const client = await verifyClient(env, input.client_id);
  if (!client) throw new Error("Invalid client_id");
  if (!matchesRegisteredRedirectUri(client.redirect_uris, input.redirect_uri)) {
    throw new Error("redirect_uri not registered for client");
  }
  if (!isAllowedRedirectUri(input.redirect_uri)) {
    throw new Error("redirect_uri not allowed");
  }
  const method = (input.code_challenge_method || "S256").toUpperCase();
  if (method !== "S256") throw new Error("Only S256 PKCE is supported");
  if (!input.code_challenge || input.code_challenge.length < 43) {
    throw new Error("code_challenge required");
  }
  if (!input.access_token?.trim()) throw new Error("Missing user access token");

  const expectedResource = mcpResourceUrl(origin);
  if (input.resource && input.resource.replace(/\/$/, "") !== expectedResource.replace(/\/$/, "")) {
    throw new Error(`resource must be ${expectedResource}`);
  }

  const user = await resolveAuthorizeUser(env, input.access_token, origin);
  const now = Math.floor(Date.now() / 1000);
  const code = await sealJson(
    {
      typ: MCP_CODE_AUD,
      client_id: input.client_id,
      redirect_uri: input.redirect_uri,
      code_challenge: input.code_challenge,
      resource: expectedResource,
      sub: user.id,
      ...(user.email ? { email: user.email } : {}),
      exp: now + 60,
      iat: now,
    },
    oauthSecret(env),
  );

  const redirect = new URL(input.redirect_uri);
  redirect.searchParams.set("code", code);
  if (input.state) redirect.searchParams.set("state", input.state);
  return { redirect_url: redirect.toString() };
}

export async function denyAuthorization(
  env: McpOAuthEnv,
  input: { client_id: string; redirect_uri: string; state?: string },
): Promise<{ redirect_url: string }> {
  const client = await verifyClient(env, input.client_id);
  if (!client) throw new Error("Invalid client_id");
  if (!matchesRegisteredRedirectUri(client.redirect_uris, input.redirect_uri)) {
    throw new Error("redirect_uri not registered for client");
  }
  if (!isAllowedRedirectUri(input.redirect_uri)) {
    throw new Error("redirect_uri not allowed");
  }
  const redirect = new URL(input.redirect_uri);
  redirect.searchParams.set("error", "access_denied");
  if (input.state) redirect.searchParams.set("state", input.state);
  return { redirect_url: redirect.toString() };
}

export async function exchangeAuthorizationCode(
  env: McpOAuthEnv,
  origin: string,
  body: unknown,
): Promise<{
  access_token: string;
  token_type: "bearer";
  expires_in: number;
  scope: string;
  refresh_token: string;
}> {
  if (!body || typeof body !== "object") throw new Error("Invalid token request");
  const raw = body as Record<string, unknown>;
  const clientId = typeof raw.client_id === "string" ? raw.client_id : "";
  if (!clientId) throw new Error("invalid_client");
  const client = await verifyClient(env, clientId);
  if (!client) throw new Error("invalid_client");

  const expectedResource = mcpResourceUrl(origin);
  const grantType = raw.grant_type;
  let sub: string;
  let email: string | undefined;

  if (grantType === "authorization_code") {
    const code = typeof raw.code === "string" ? raw.code : "";
    const redirectUri = typeof raw.redirect_uri === "string" ? raw.redirect_uri : "";
    const verifier = typeof raw.code_verifier === "string" ? raw.code_verifier : "";
    if (!code || !redirectUri || !verifier) {
      throw new Error("code, redirect_uri, and code_verifier are required");
    }
    if (!matchesRegisteredRedirectUri(client.redirect_uris, redirectUri)) throw new Error("invalid_grant");

    const payload = await openSealedJson(code, oauthSecret(env));
    if (!payload || payload.typ !== MCP_CODE_AUD) throw new Error("invalid_grant");
    if (payload.client_id !== clientId) throw new Error("invalid_grant");
    if (payload.redirect_uri !== redirectUri) throw new Error("invalid_grant");

    const challenge = typeof payload.code_challenge === "string" ? payload.code_challenge : "";
    const computed = await sha256Base64Url(verifier);
    if (computed !== challenge) throw new Error("invalid_grant");
    if (
      typeof payload.resource === "string" &&
      payload.resource.replace(/\/$/, "") !== expectedResource.replace(/\/$/, "")
    ) {
      throw new Error("invalid_grant");
    }

    if (typeof payload.sub !== "string" || !payload.sub.trim()) {
      throw new Error("invalid_grant");
    }
    sub = payload.sub.trim();
    email = typeof payload.email === "string" && payload.email.trim() ? payload.email.trim() : undefined;
  } else if (grantType === "refresh_token") {
    const token = typeof raw.refresh_token === "string" ? raw.refresh_token : "";
    if (!token) throw new Error("invalid_grant");
    const payload = await openSealedJson(token, oauthSecret(env));
    if (
      !payload ||
      payload.typ !== MCP_REFRESH_AUD ||
      payload.client_id !== clientId ||
      payload.resource !== expectedResource ||
      typeof payload.sub !== "string" ||
      !payload.sub.trim()
    ) {
      throw new Error("invalid_grant");
    }
    sub = payload.sub.trim();
    email = typeof payload.email === "string" && payload.email.trim() ? payload.email.trim() : undefined;
  } else {
    throw new Error("unsupported_grant_type");
  }

  const now = Math.floor(Date.now() / 1000);
  const accessToken = await signHs256Jwt(
    {
      iss: MCP_OAUTH_ISS,
      aud: MCP_ACCESS_AUD,
      sub,
      ...(email ? { email } : {}),
      client_id: clientId,
      resource: expectedResource,
      scope: MCP_SCOPE,
      iat: now,
      exp: now + MCP_ACCESS_TOKEN_TTL_SEC,
      jti: crypto.randomUUID(),
    },
    oauthSecret(env),
  );
  const refreshToken = await sealJson(
    {
      typ: MCP_REFRESH_AUD,
      sub,
      ...(email ? { email } : {}),
      client_id: clientId,
      resource: expectedResource,
      iat: now,
      exp: now + MCP_REFRESH_TOKEN_TTL_SEC,
      jti: crypto.randomUUID(),
    },
    oauthSecret(env),
  );
  return {
    access_token: accessToken,
    token_type: "bearer",
    expires_in: MCP_ACCESS_TOKEN_TTL_SEC,
    scope: MCP_SCOPE,
    refresh_token: refreshToken,
  };
}

/** Route matcher for MCP OAuth + discovery (not /oauth/authorize — that is SPA). */
export function isMcpOAuthApiPath(pathname: string): boolean {
  const p = pathname.replace(/\/+$/, "") || "/";
  return (
    p === "/.well-known/oauth-protected-resource" ||
    p === "/.well-known/oauth-protected-resource/mcp" ||
    p === "/.well-known/oauth-authorization-server" ||
    p === "/oauth/register" ||
    p === "/oauth/token" ||
    p === "/oauth/complete" ||
    p === "/oauth/deny"
  );
}

export async function handleMcpOAuthRequest(
  request: Request,
  env: McpOAuthEnv,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const origin = url.origin;
  const cors = corsHeaders(request);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: cors });
  }

  if (
    path === "/.well-known/oauth-protected-resource" ||
    path === "/.well-known/oauth-protected-resource/mcp"
  ) {
    return jsonResponse(protectedResourceMetadata(origin), 200, cors);
  }

  if (path === "/.well-known/oauth-authorization-server") {
    return jsonResponse(authorizationServerMetadata(origin), 200, cors);
  }

  if (path === "/oauth/register" && request.method === "POST") {
    try {
      const body = await request.json();
      const registered = await registerClient(env, body);
      return jsonResponse(registered, 201, cors);
    } catch (err) {
      return jsonResponse(
        { error: "invalid_client_metadata", error_description: err instanceof Error ? err.message : String(err) },
        400,
        cors,
      );
    }
  }

  if (path === "/oauth/complete" && request.method === "POST") {
    const auth = request.headers.get("authorization") || "";
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (!m) {
      return jsonResponse({ error: "unauthorized", error_description: "Bearer required" }, 401, cors);
    }
    try {
      const body = (await request.json()) as Record<string, unknown>;
      const result = await mintAuthorizationCode(env, origin, {
        client_id: String(body.client_id || ""),
        redirect_uri: String(body.redirect_uri || ""),
        code_challenge: String(body.code_challenge || ""),
        code_challenge_method:
          typeof body.code_challenge_method === "string" ? body.code_challenge_method : "S256",
        state: typeof body.state === "string" ? body.state : undefined,
        resource: typeof body.resource === "string" ? body.resource : undefined,
        access_token: m[1]!,
      });
      return jsonResponse(result, 200, cors);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const unauthorized = message === "Invalid or expired user access token";
      return jsonResponse(
        {
          error: unauthorized ? "unauthorized" : "invalid_request",
          error_description: message,
        },
        unauthorized ? 401 : 400,
        cors,
      );
    }
  }

  if (path === "/oauth/deny" && request.method === "POST") {
    try {
      const body = (await request.json()) as Record<string, unknown>;
      const result = await denyAuthorization(env, {
        client_id: String(body.client_id || ""),
        redirect_uri: String(body.redirect_uri || ""),
        state: typeof body.state === "string" ? body.state : undefined,
      });
      return jsonResponse(result, 200, cors);
    } catch (err) {
      return jsonResponse(
        {
          error: "invalid_request",
          error_description: err instanceof Error ? err.message : String(err),
        },
        400,
        cors,
      );
    }
  }

  if (path === "/oauth/token" && request.method === "POST") {
    try {
      const ctype = request.headers.get("content-type") || "";
      let body: unknown;
      if (ctype.includes("application/x-www-form-urlencoded")) {
        const form = await request.formData();
        body = Object.fromEntries([...form.entries()].map(([k, v]) => [k, String(v)]));
      } else {
        body = await request.json();
      }
      const token = await exchangeAuthorizationCode(env, origin, body);
      return jsonResponse(token, 200, cors);
    } catch (err) {
      return jsonResponse(
        {
          error: "invalid_grant",
          error_description: err instanceof Error ? err.message : String(err),
        },
        400,
        cors,
      );
    }
  }

  return jsonResponse({ error: "not_found" }, 404, cors);
}
