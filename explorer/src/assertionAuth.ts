/**
 * Softprobe edge identity assertion (see softprobe/sp-llm#39).
 *
 * Explorer Worker gateway validates Authorization, mints this JWT, and injects
 * X-Softprobe-Assertion. Product handlers verify only.
 */

export const ASSERTION_HEADER = "X-Softprobe-Assertion";

/** @deprecated Spoofable; gateway strips this. */
export const TENANT_HINT_HEADER = "X-Sp-Tenant-Id";

/** @deprecated Alias; do not send from clients. */
export const TENANT_HEADER = TENANT_HINT_HEADER;

export const DEV_ASSERTION_SECRET = "sp-llm-dev-fixture-assertion";

export const ASSERTION_ISS = "softprobe-edge";
export const ASSERTION_AUD = "sp-backend";

export const ASSERTION_TTL_SEC = 5 * 60;

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isWorkspaceUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

export type SoftprobeAssertionClaims = {
  iss: string;
  aud: string | string[];
  sub: string;
  workspace_id?: string;
  /** @deprecated Softprobe numeric id — omit for greenfield workspaces */
  tenant_id?: number;
  agent_id?: string;
  agent_name?: string;
  capabilities?: SoftprobeCapability[];
  workspace_pinned?: boolean;
  roles?: string[];
  email?: string;
  exp?: number;
};

/** Capabilities carried by internal assertions for machine credentials. */
export type SoftprobeCapability = "ingest" | "resolve_ingestion_key";

export type MintAssertionInput = {
  sub: string;
  workspace_id?: string;
  tenant_id?: number;
  agent_id?: string;
  agent_name?: string;
  capabilities?: SoftprobeCapability[];
  workspace_pinned?: boolean;
  roles?: string[];
  email?: string;
  ttlSec?: number;
};

function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((input.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function audienceIncludes(aud: unknown, expected: string): boolean {
  if (typeof aud === "string") return aud === expected;
  if (Array.isArray(aud)) return aud.includes(expected);
  return false;
}

export async function mintSoftprobeAssertion(
  input: MintAssertionInput,
  secret: string = DEV_ASSERTION_SECRET,
): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const ttl = input.ttlSec ?? ASSERTION_TTL_SEC;
  const header = { alg: "HS256", typ: "JWT" };
  const payload: Record<string, unknown> = {
    iss: ASSERTION_ISS,
    aud: ASSERTION_AUD,
    sub: input.sub,
    roles: input.roles ?? ["member"],
    exp: nowSec + ttl,
  };
  if (isWorkspaceUuid(input.workspace_id)) {
    payload.workspace_id = input.workspace_id.trim();
  }
  if (typeof input.tenant_id === "number" && input.tenant_id > 0) {
    payload.tenant_id = input.tenant_id;
  }
  if (typeof input.agent_id === "string" && input.agent_id.trim()) {
    payload.agent_id = input.agent_id.trim();
  }
  if (typeof input.agent_name === "string" && input.agent_name.trim()) {
    payload.agent_name = input.agent_name.trim();
  }
  if (input.capabilities) payload.capabilities = [...input.capabilities];
  if (input.workspace_pinned === true) payload.workspace_pinned = true;
  if (input.email) payload.email = input.email;

  const headerB64 = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(header)));
  const payloadB64 = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const signingInput = `${headerB64}.${payloadB64}`;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput)));
  return `${signingInput}.${bytesToBase64Url(sig)}`;
}

export async function verifySoftprobeAssertion(
  token: string,
  secret: string = DEV_ASSERTION_SECRET,
  opts: { iss?: string; aud?: string; nowSec?: number } = {},
): Promise<SoftprobeAssertionClaims | null> {
  const iss = opts.iss ?? ASSERTION_ISS;
  const aud = opts.aud ?? ASSERTION_AUD;
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);

  const parts = token.trim().split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;

  let header: { alg?: string; typ?: string };
  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlToBytes(headerB64)));
  } catch {
    return null;
  }
  if (header.alg !== "HS256") return null;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const ok = await crypto.subtle.verify(
    "HMAC",
    key,
    base64UrlToBytes(sigB64),
    new TextEncoder().encode(`${headerB64}.${payloadB64}`),
  );
  if (!ok) return null;

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(payloadB64)));
  } catch {
    return null;
  }

  if (payload.iss !== iss) return null;
  if (!audienceIncludes(payload.aud, aud)) return null;
  if (typeof payload.exp === "number" && payload.exp < nowSec) return null;
  if (typeof payload.sub !== "string" || !payload.sub) return null;

  const capabilities = parseCapabilities(payload.capabilities);
  if (capabilities === null) return null;

  return {
    iss: String(payload.iss),
    aud: payload.aud as string | string[],
    sub: payload.sub,
    workspace_id: isWorkspaceUuid(payload.workspace_id) ? String(payload.workspace_id).trim() : undefined,
    tenant_id: typeof payload.tenant_id === "number" ? payload.tenant_id : undefined,
    agent_id:
      typeof payload.agent_id === "string" && payload.agent_id.trim()
        ? payload.agent_id.trim()
        : undefined,
    agent_name:
      typeof payload.agent_name === "string" && payload.agent_name.trim()
        ? payload.agent_name.trim()
        : undefined,
    capabilities,
    ...(payload.workspace_pinned === true ? { workspace_pinned: true } : {}),
    roles: Array.isArray(payload.roles)
      ? payload.roles.filter((r): r is string => typeof r === "string")
      : undefined,
    email: typeof payload.email === "string" ? payload.email : undefined,
    exp: typeof payload.exp === "number" ? payload.exp : undefined,
  };
}

function isSoftprobeCapability(value: unknown): value is SoftprobeCapability {
  return value === "ingest" || value === "resolve_ingestion_key";
}

function parseCapabilities(value: unknown): SoftprobeCapability[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  const parsed: SoftprobeCapability[] = [];
  for (const capability of value) {
    if (!isSoftprobeCapability(capability)) return null;
    parsed.push(capability);
  }
  return parsed;
}

export function assertionFromRequest(request: Request): string {
  return (request.headers.get(ASSERTION_HEADER) ?? "").trim();
}

/** Read workspace_id from assertion payload (call after verify). */
export function workspaceIdFromAssertionPayload(token: string): string | null {
  const parts = token.trim().split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[1]!))) as {
      workspace_id?: unknown;
    };
    if (isWorkspaceUuid(payload.workspace_id)) return String(payload.workspace_id).trim();
  } catch {
    /* ignore */
  }
  return null;
}

/** @deprecated Prefer workspaceIdFromAssertionPayload */
export function tenantIdFromAssertionPayload(token: string): number | null {
  const parts = token.trim().split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(parts[1]!))) as {
      tenant_id?: unknown;
    };
    if (typeof payload.tenant_id === "number" && payload.tenant_id > 0) return payload.tenant_id;
  } catch {
    /* ignore */
  }
  return null;
}
