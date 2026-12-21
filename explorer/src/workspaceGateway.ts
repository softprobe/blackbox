/**
 * Workspace control plane (Explorer). Routes sit behind the transparent gateway;
 * handlers trust X-Softprobe-Assertion for identity.
 *
 * Create inserts the workspace, then admin POST thelake /v1/workspaces for that UUID.
 */

import {
  ASSERTION_HEADER,
  assertionFromRequest,
  isWorkspaceUuid,
  verifySoftprobeAssertion,
} from "./assertionAuth";
import { DEV_ASSERTION_SECRET } from "./assertionAuth";
import { authMode, localWorkspaceId } from "./apiGateway";
import { FIXTURE_USER_ID, FIXTURE_WORKSPACE_ID } from "./devFixture";
import { decryptSecret, encryptSecret } from "./slackCrypto";

/** Opaque Ingestion Keys (`spk_…`). Not Softprobe assertion JWTs. */
export const INGESTION_KEY_PREFIX = "spk_";

export type WorkspaceEnv = {
  AUTH_MODE?: string;
  LOCAL_WORKSPACE_ID?: string;
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  /** `emailengine` (default) or `resend` */
  INVITE_EMAIL_PROVIDER?: string;
  RESEND_API_URL?: string;
  ASSERTION_HMAC_SECRET?: string;
  INGESTION_KEY_ENCRYPTION_KEY?: string;
  SLACK_TOKEN_ENCRYPTION_KEY?: string;
  RESEND_API_KEY?: string;
  RESEND_FROM_EMAIL?: string;
  EMAILENGINE_API_URL?: string;
  EMAILENGINE_API_TOKEN?: string;
  EMAILENGINE_ACCOUNT_ID?: string;
  EMAILENGINE_FROM_EMAIL?: string;
  EXPLORER_PUBLIC_URL?: string;
  DEV_FIXTURES?: string;
  THELAKE_URL?: string;
  THELAKE_ADMIN_API_KEY?: string;
  THELAKE_METADATA_SCHEMA?: string;
  THELAKE_GCS_BUCKET?: string;
  THELAKE_DATA_PREFIX?: string;
  THELAKE_DATA_PATH?: string;
  ENVIRONMENT?: string;
};

type JsonFn = (data: unknown, status?: number) => Response;
type ErrorFn = (message: string, status: number) => Response;
export type SupabaseFn = (
  env: WorkspaceEnv,
  table: string,
  search: string,
  init?: RequestInit,
) => Promise<unknown>;

export type WorkspaceRecord = {
  id: string;
  name: string;
  status: string;
  role?: "owner" | "admin" | "member" | "viewer";
};

export type WorkspaceIngestionKeyRecord = {
  keyId: string;
  workspaceId: string;
  name: string;
  isDefault: boolean;
  prefix: string;
  createdAt: string;
  revokedAt: string | null;
};

type StoredWorkspaceIngestionKey = WorkspaceIngestionKeyRecord & {
  keyHash: string;
  keyCiphertext?: string | null;
  ingestionKeyPlain?: string;
  createdBy: string;
};

type FixtureStore = {
  workspaces: WorkspaceRecord[];
  memberships: Map<string, string[]>;
  /** user id → selected workspace id */
  selections: Map<string, string>;
  /** workspace id → workspace ingestion keys (fixture / local mode). */
  workspaceIngestionKeys: Map<string, StoredWorkspaceIngestionKey[]>;
  /** Plaintext Workspace Ingestion Key to binding (fixture / local mode). */
  workspaceIngestionKeyIndex: Map<
    string,
    { workspaceId: string; createdBy: string; keyId: string; keyName: string }
  >;
  /** Plaintext Ingestion Key to binding (fixture only). */
  agentIngestionKeyIndex: Map<
    string,
    { workspaceId: string; createdBy: string; agentId: string; agentName: string }
  >;
};

const fixtureStore: FixtureStore = {
  workspaces: [
    {
      id: FIXTURE_WORKSPACE_ID,
      name: "Explorer demo workspace",
      status: "active",
    },
  ],
  memberships: new Map([[FIXTURE_USER_ID, [FIXTURE_WORKSPACE_ID]]]),
  selections: new Map([[FIXTURE_USER_ID, FIXTURE_WORKSPACE_ID]]),
  workspaceIngestionKeys: new Map(),
  workspaceIngestionKeyIndex: new Map(),
  agentIngestionKeyIndex: new Map(),
};

function isFixture(env: WorkspaceEnv): boolean {
  return env.DEV_FIXTURES === "true";
}

export async function claimsFromAssertion(
  request: Request,
  env: WorkspaceEnv,
): Promise<{
  sub: string;
  email?: string;
  workspace_id?: string;
  workspace_pinned?: boolean;
} | null> {
  const raw = assertionFromRequest(request);
  if (!raw) return null;
  const secret = env.ASSERTION_HMAC_SECRET || DEV_ASSERTION_SECRET;
  const claims = await verifySoftprobeAssertion(raw, secret);
  if (!claims) return null;
  return {
    sub: claims.sub,
    email: claims.email,
    workspace_id: claims.workspace_id,
    workspace_pinned: claims.workspace_pinned,
  };
}

/** Persist selection in this environment's workspace schema (not auth.users). */
export async function upsertSelectedWorkspace(
  env: WorkspaceEnv,
  supabaseRequest: SupabaseFn,
  userId: string,
  workspaceId: string | null,
): Promise<void> {
  await supabaseRequest(env, "user_workspace_state", "?on_conflict=user_id", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({
      user_id: userId,
      selected_workspace_id: workspaceId,
      updated_at: new Date().toISOString(),
    }),
  });
}

async function loadSelectedWorkspaceId(
  env: WorkspaceEnv,
  supabaseRequest: SupabaseFn,
  userId: string,
): Promise<string | null> {
  const rows = (await supabaseRequest(
    env,
    "user_workspace_state",
    `?select=selected_workspace_id&user_id=eq.${encodeURIComponent(userId)}&limit=1`,
  )) as Array<{ selected_workspace_id?: unknown }>;
  const raw = Array.isArray(rows) ? rows[0]?.selected_workspace_id : null;
  return isWorkspaceUuid(raw) ? String(raw).trim() : null;
}

/** Warehouse hints for this environment's TheLake. Not derived from the workspace name. */
export function warehouseStorageHints(env: WorkspaceEnv): {
  ducklakeMetadataSchema: string;
  ducklakeDataPath: string;
} {
  const schema = (env.THELAKE_METADATA_SCHEMA || "").trim();
  const bucket = (env.THELAKE_GCS_BUCKET || "").trim();
  const prefix = (env.THELAKE_DATA_PREFIX || "").replace(/^\/+|\/+$/g, "");
  const dataPath = (env.THELAKE_DATA_PATH || "").trim();
  if (!schema || (!dataPath && (!bucket || !prefix))) {
    throw new Error(
      "THELAKE_METADATA_SCHEMA and either THELAKE_DATA_PATH or both THELAKE_GCS_BUCKET and THELAKE_DATA_PREFIX are required",
    );
  }
  return {
    ducklakeMetadataSchema: schema,
    ducklakeDataPath: dataPath || `gs://${bucket}/${prefix}/`,
  };
}

function hasWarehouseHintEnv(env: WorkspaceEnv): boolean {
  return Boolean(
    (env.THELAKE_METADATA_SCHEMA || "").trim() ||
      (env.THELAKE_DATA_PATH || "").trim() ||
      (env.THELAKE_GCS_BUCKET || "").trim() ||
      (env.THELAKE_DATA_PREFIX || "").trim(),
  );
}

export async function provisionThelakeScope(
  env: WorkspaceEnv,
  workspaceId: string,
): Promise<{ status: string }> {
  const adminKey = (env.THELAKE_ADMIN_API_KEY || "").trim();
  if (!adminKey) throw new Error("THELAKE_ADMIN_API_KEY is not configured");
  if (!isWorkspaceUuid(workspaceId)) throw new Error("workspace id must be a UUID");
  const base = env.THELAKE_URL?.trim().replace(/\/$/, "");
  if (!base) throw new Error("THELAKE_URL is not configured");
  const payload: Record<string, unknown> = { workspaceId };
  if (hasWarehouseHintEnv(env)) {
    payload.storageHints = warehouseStorageHints(env);
  }
  const response = await fetch(`${base}/v1/workspaces`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      authorization: `Bearer ${adminKey}`,
    },
    body: JSON.stringify(payload),
  });
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    body = { message: text };
  }
  if (!response.ok) {
    const message =
      typeof body.message === "string"
        ? body.message
        : typeof (body.error as { message?: unknown } | undefined)?.message === "string"
          ? String((body.error as { message: string }).message)
          : `thelake provision failed (${response.status})`;
    throw new Error(message);
  }
  return { status: typeof body.status === "string" ? body.status : "ok" };
}

function mapWorkspaceRow(row: Record<string, unknown>): WorkspaceRecord {
  const role = row.role;
  return {
    id: String(row.id ?? ""),
    name: String(row.name ?? ""),
    status: String(row.status ?? "active"),
    ...(role === "owner" || role === "admin" || role === "member" || role === "viewer"
      ? { role }
      : {}),
  };
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Opaque `spk_…` keys for programmatic agent access (not JWTs). */
export function isOpaqueIngestionKey(token: string): boolean {
  const t = token.trim();
  if (!t.startsWith(INGESTION_KEY_PREFIX) || t.includes(".")) return false;
  return /^spk_[A-Za-z0-9_-]{24,}$/.test(t);
}

export function mintOpaqueIngestionKey(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  const secret = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return `${INGESTION_KEY_PREFIX}${secret}`;
}

export function ingestionKeyPrefix(ingestionKey: string): string {
  return ingestionKey.slice(0, Math.min(16, ingestionKey.length));
}

export type ResolvedAgentIngestionKey = {
  workspaceId: string;
  createdBy: string;
  keyId?: string;
  keyName?: string;
  agentId?: string;
  agentName?: string;
};

/** Fixture-mode lookup for gateway tests / local DEV_FIXTURES. */
export function lookupFixtureWorkspaceIngestionKey(ingestionKey: string): ResolvedAgentIngestionKey | null {
  return fixtureStore.workspaceIngestionKeyIndex.get(ingestionKey.trim()) ?? null;
}

/** Check whether a plaintext key matches a revoked fixture/local Workspace Ingestion Key. */
export async function isFixtureWorkspaceIngestionKeyRevoked(ingestionKey: string): Promise<boolean> {
  const trimmed = ingestionKey.trim();
  const keyHash = await sha256Hex(trimmed);
  for (const entries of fixtureStore.workspaceIngestionKeys.values()) {
    for (const entry of entries) {
      if (entry.revokedAt !== null && (entry.keyHash === keyHash || entry.ingestionKeyPlain === trimmed)) {
        return true;
      }
    }
  }
  return false;
}

/** Fixture-mode lookup for legacy per-Agent gateway tests / local DEV_FIXTURES. */
export function lookupFixtureAgentIngestionKey(ingestionKey: string): ResolvedAgentIngestionKey | null {
  return fixtureStore.agentIngestionKeyIndex.get(ingestionKey.trim()) ?? null;
}

export async function hashIngestionKey(ingestionKey: string): Promise<string> {
  return sha256Hex(ingestionKey.trim());
}

/** Fixture helper: register a Workspace Ingestion Key for gateway tests. */
export function rememberFixtureWorkspaceIngestionKey(input: {
  workspaceId: string;
  keyId?: string;
  keyName?: string;
  ingestionKey: string;
  createdBy?: string;
  isDefault?: boolean;
}): void {
  const keyId = input.keyId ?? crypto.randomUUID();
  const keyName = input.keyName ?? "Default";
  const createdBy = input.createdBy ?? input.workspaceId;
  fixtureStore.workspaceIngestionKeyIndex.set(input.ingestionKey, {
    workspaceId: input.workspaceId,
    createdBy,
    keyId,
    keyName,
  });
  const list = fixtureStore.workspaceIngestionKeys.get(input.workspaceId) ?? [];
  const nextList = list.filter((item) => item.keyId !== keyId);
  const isDefault = input.isDefault ?? nextList.every((item) => item.revokedAt !== null || !item.isDefault);
  nextList.push({
    keyId,
    workspaceId: input.workspaceId,
    name: keyName,
    isDefault,
    prefix: ingestionKeyPrefix(input.ingestionKey),
    createdAt: new Date().toISOString(),
    revokedAt: null,
    keyHash: input.ingestionKey,
    ingestionKeyPlain: input.ingestionKey,
    createdBy,
  });
  fixtureStore.workspaceIngestionKeys.set(input.workspaceId, nextList);
}

/** Fixture helper: register a per-Agent Ingestion Key for gateway tests. */
export function rememberFixtureAgentIngestionKey(input: {
  workspaceId: string;
  agentId: string;
  agentName: string;
  ingestionKey: string;
  createdBy?: string;
}): void {
  fixtureStore.agentIngestionKeyIndex.set(input.ingestionKey, {
    workspaceId: input.workspaceId,
    createdBy: input.createdBy ?? input.workspaceId,
    agentId: input.agentId,
    agentName: input.agentName,
  });
}

export async function listWorkspacesRoute(
  request: Request,
  env: WorkspaceEnv,
  helpers: { json: JsonFn; error: ErrorFn; supabaseRequest: SupabaseFn },
): Promise<Response> {
  if (request.method !== "GET") return helpers.error("Method not allowed", 405);
  const identity = await claimsFromAssertion(request, env);
  if (!identity) return helpers.error(`Missing or invalid ${ASSERTION_HEADER}`, 401);

  if (authMode(env) === "local" && !isFixture(env)) {
    const id = localWorkspaceId(env);
    return helpers.json({
      workspaces: [{ id, name: "Local Workspace", status: "active", role: "owner" }],
      selected_workspace_id: id,
    });
  }

  const pinnedWorkspaceId =
    identity.workspace_pinned === true && isWorkspaceUuid(identity.workspace_id)
      ? identity.workspace_id.trim()
      : null;

  if (isFixture(env) || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    const rawIds = fixtureStore.memberships.get(identity.sub) ?? [];
    const ids = pinnedWorkspaceId ? rawIds.filter((id) => id === pinnedWorkspaceId) : rawIds;
    const workspaces = fixtureStore.workspaces.filter((w) => ids.includes(w.id));
    const selected = pinnedWorkspaceId ?? fixtureStore.selections.get(identity.sub) ?? null;
    return helpers.json({
      workspaces,
      selected_workspace_id: selected && ids.includes(selected) ? selected : null,
    });
  }

  // Smoke assertion uses a non-uuid sub; never query uuid columns with it.
  if (!isWorkspaceUuid(identity.sub)) {
    return helpers.json({ workspaces: [], selected_workspace_id: null });
  }

  const memberRows = (await helpers.supabaseRequest(
    env,
    "workspace_members",
    `?select=workspace_id,role&user_id=eq.${encodeURIComponent(identity.sub)}&status=eq.active`,
  )) as Array<{ workspace_id: string; role: string }>;
  const rawIds = Array.isArray(memberRows)
    ? memberRows.map((r) => r.workspace_id).filter(isWorkspaceUuid)
    : [];
  const ids = pinnedWorkspaceId ? rawIds.filter((id) => id === pinnedWorkspaceId) : rawIds;
  const roles = new Map(
    Array.isArray(memberRows)
      ? memberRows
          .filter((r) => isWorkspaceUuid(r.workspace_id))
          .map((r) => [r.workspace_id, r.role] as const)
      : [],
  );
  if (ids.length === 0) return helpers.json({ workspaces: [], selected_workspace_id: null });

  const rows = (await helpers.supabaseRequest(
    env,
    "workspaces",
    `?select=id,name,status&id=in.(${ids.join(",")})&status=eq.active&order=name.asc`,
  )) as Record<string, unknown>[];
  const workspaces = Array.isArray(rows)
    ? rows.map((row) => {
        const workspace = mapWorkspaceRow(row);
        const role = roles.get(workspace.id);
        return role === "owner" || role === "admin" || role === "member" || role === "viewer"
          ? { ...workspace, role }
          : workspace;
      })
    : [];
  const selected =
    pinnedWorkspaceId ?? (await loadSelectedWorkspaceId(env, helpers.supabaseRequest, identity.sub));
  return helpers.json({
    workspaces,
    selected_workspace_id: selected && ids.includes(selected) ? selected : null,
  });
}

export async function createWorkspaceRoute(
  request: Request,
  env: WorkspaceEnv,
  helpers: { json: JsonFn; error: ErrorFn; supabaseRequest: SupabaseFn },
): Promise<Response> {
  if (request.method !== "POST") return helpers.error("Method not allowed", 405);
  const identity = await claimsFromAssertion(request, env);
  if (!identity) return helpers.error(`Missing or invalid ${ASSERTION_HEADER}`, 401);

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return helpers.error("Invalid JSON", 400);
  }
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 120) return helpers.error("Workspace name is required (max 120)", 400);

  const id = crypto.randomUUID();
  const workspace: WorkspaceRecord = { id, name, status: "active", role: "owner" };

  if (authMode(env) === "local" && !isFixture(env)) {
    return helpers.error("Workspace creation is disabled in local mode", 403);
  }

  if (isFixture(env) || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    fixtureStore.workspaces.push(workspace);
    const prev = fixtureStore.memberships.get(identity.sub) ?? [];
    fixtureStore.memberships.set(identity.sub, [...new Set([...prev, id])]);
    fixtureStore.selections.set(identity.sub, id);
    await createFixtureWorkspaceIngestionKey(env, id, "Default", identity.sub, true);
    return helpers.json({ workspace }, 201);
  }

  const now = new Date().toISOString();
  const inserted = (await helpers.supabaseRequest(env, "workspaces", "?select=id,name,status", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({
      id,
      name,
      status: "active",
      created_by: identity.sub,
      created_at: now,
      updated_at: now,
    }),
  })) as Record<string, unknown>[];

  const row = Array.isArray(inserted) ? inserted[0] : null;
  if (!row?.id || !isWorkspaceUuid(row.id)) {
    return helpers.error("Failed to create workspace", 500);
  }
  const created: WorkspaceRecord = { ...mapWorkspaceRow(row), role: "owner" };

  await helpers.supabaseRequest(env, "workspace_members", "", {
    method: "POST",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      workspace_id: created.id,
      user_id: identity.sub,
      role: "owner",
      status: "active",
      invited_by: identity.sub,
      joined_at: now,
      created_at: now,
      updated_at: now,
    }),
  });

  try {
    await provisionThelakeScope(env, created.id);
  } catch (err) {
    await helpers.supabaseRequest(
      env,
      "workspaces",
      `?id=eq.${encodeURIComponent(created.id)}`,
      { method: "DELETE", headers: { Prefer: "return=minimal" } },
    );
    return helpers.error(err instanceof Error ? err.message : "thelake provision failed", 502);
  }

  const defaultMinted = await mintWorkspaceIngestionKeyMaterial(env);
  await helpers.supabaseRequest(env, "workspace_ingestion_keys", "", {
    method: "POST",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      key_id: defaultMinted.keyId,
      workspace_id: created.id,
      name: "Default",
      is_default: true,
      key_hash: defaultMinted.keyHash,
      key_prefix: defaultMinted.prefix,
      key_ciphertext: defaultMinted.keyCiphertext,
      created_by: identity.sub,
      created_at: now,
      revoked_at: null,
    }),
  });

  await upsertSelectedWorkspace(env, helpers.supabaseRequest, identity.sub, created.id);

  return helpers.json({ workspace: created }, 201);
}

export async function selectWorkspaceRoute(
  request: Request,
  env: WorkspaceEnv,
  workspaceId: string,
  helpers: { json: JsonFn; error: ErrorFn; supabaseRequest: SupabaseFn },
): Promise<Response> {
  if (request.method !== "POST") return helpers.error("Method not allowed", 405);
  const identity = await claimsFromAssertion(request, env);
  if (!identity) return helpers.error(`Missing or invalid ${ASSERTION_HEADER}`, 401);
  if (!isWorkspaceUuid(workspaceId)) return helpers.error("Invalid workspace id", 400);

  if (authMode(env) === "local" && !isFixture(env)) {
    if (workspaceId !== localWorkspaceId(env)) {
      return helpers.error("No workspace membership", 403);
    }
    return helpers.json({ selected_workspace_id: workspaceId });
  }

  if (isFixture(env) || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    const ids = fixtureStore.memberships.get(identity.sub) ?? [];
    if (!ids.includes(workspaceId)) return helpers.error("No workspace membership", 403);
    fixtureStore.selections.set(identity.sub, workspaceId);
    return helpers.json({ selected_workspace_id: workspaceId });
  }

  const memberRows = (await helpers.supabaseRequest(
    env,
    "workspace_members",
    `?select=workspace_id&user_id=eq.${encodeURIComponent(identity.sub)}&workspace_id=eq.${workspaceId}&status=eq.active&limit=1`,
  )) as Array<{ workspace_id?: string }>;
  if (!Array.isArray(memberRows) || memberRows.length === 0) {
    return helpers.error("No workspace membership", 403);
  }

  await upsertSelectedWorkspace(env, helpers.supabaseRequest, identity.sub, workspaceId);
  return helpers.json({ selected_workspace_id: workspaceId });
}

function ingestionKeyEncryptionKey(env: WorkspaceEnv): string {
  const configured =
    env.INGESTION_KEY_ENCRYPTION_KEY?.trim() ||
    env.SLACK_TOKEN_ENCRYPTION_KEY?.trim() ||
    env.ASSERTION_HMAC_SECRET?.trim();
  if (configured) return configured;
  if (isFixture(env) || authMode(env) === "local") return DEV_ASSERTION_SECRET;
  throw new Error("INGESTION_KEY_ENCRYPTION_KEY is not configured");
}

function publicWorkspaceIngestionKey(row: StoredWorkspaceIngestionKey): WorkspaceIngestionKeyRecord {
  return {
    keyId: row.keyId,
    workspaceId: row.workspaceId,
    name: row.name,
    isDefault: row.isDefault,
    prefix: row.prefix,
    createdAt: row.createdAt,
    revokedAt: row.revokedAt,
  };
}

async function mintWorkspaceIngestionKeyMaterial(env: WorkspaceEnv): Promise<{
  keyId: string;
  ingestionKey: string;
  prefix: string;
  keyHash: string;
  keyCiphertext: string;
}> {
  const keyId = crypto.randomUUID();
  const ingestionKey = mintOpaqueIngestionKey();
  const prefix = ingestionKeyPrefix(ingestionKey);
  const keyHash = await hashIngestionKey(ingestionKey);
  const keyCiphertext = await encryptSecret(ingestionKey, ingestionKeyEncryptionKey(env));
  return { keyId, ingestionKey, prefix, keyHash, keyCiphertext };
}

async function createFixtureWorkspaceIngestionKey(
  env: WorkspaceEnv,
  workspaceId: string,
  name: string,
  createdBy: string,
  isDefault: boolean,
): Promise<{ record: WorkspaceIngestionKeyRecord; ingestionKey: string }> {
  const minted = await mintWorkspaceIngestionKeyMaterial(env);
  const createdAt = new Date().toISOString();
  const entry: StoredWorkspaceIngestionKey = {
    keyId: minted.keyId,
    workspaceId,
    name,
    isDefault,
    prefix: minted.prefix,
    createdAt,
    revokedAt: null,
    keyHash: minted.keyHash,
    keyCiphertext: minted.keyCiphertext,
    ingestionKeyPlain: minted.ingestionKey,
    createdBy,
  };
  const existing = fixtureStore.workspaceIngestionKeys.get(workspaceId) ?? [];
  fixtureStore.workspaceIngestionKeys.set(workspaceId, [...existing, entry]);
  fixtureStore.workspaceIngestionKeyIndex.set(minted.ingestionKey, {
    workspaceId,
    createdBy,
    keyId: minted.keyId,
    keyName: name,
  });
  return { record: publicWorkspaceIngestionKey(entry), ingestionKey: minted.ingestionKey };
}

function mapWorkspaceIngestionKeyRow(row: Record<string, unknown>): WorkspaceIngestionKeyRecord {
  return {
    keyId: String(row.key_id ?? ""),
    workspaceId: String(row.workspace_id ?? ""),
    name: String(row.name ?? "Default"),
    isDefault: Boolean(row.is_default),
    prefix: String(row.key_prefix ?? ""),
    createdAt: String(row.created_at ?? ""),
    revokedAt: typeof row.revoked_at === "string" ? row.revoked_at : null,
  };
}

async function requireWorkspaceAccess(
  request: Request,
  env: WorkspaceEnv,
  workspaceId: string,
  helpers: { json: JsonFn; error: ErrorFn; supabaseRequest: SupabaseFn },
  options?: { write?: boolean },
): Promise<
  | { ok: true; mode: "local" | "fixture" | "supabase"; identity: { sub: string }; role: string }
  | { ok: false; response: Response }
> {
  const identity = await claimsFromAssertion(request, env);
  if (!identity) {
    return { ok: false, response: helpers.error(`Missing or invalid ${ASSERTION_HEADER}`, 401) };
  }
  if (!isWorkspaceUuid(workspaceId)) {
    return { ok: false, response: helpers.error("Invalid workspace id", 400) };
  }
  if (authMode(env) === "local" && !isFixture(env)) {
    if (workspaceId !== localWorkspaceId(env)) {
      return { ok: false, response: helpers.error("No workspace membership", 403) };
    }
    return { ok: true, mode: "local", identity, role: "owner" };
  }
  if (isFixture(env) || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    const ids = fixtureStore.memberships.get(identity.sub) ?? [];
    if (!ids.includes(workspaceId)) {
      return { ok: false, response: helpers.error("No workspace membership", 403) };
    }
    const wsRole = fixtureStore.workspaces.find((w) => w.id === workspaceId)?.role ?? "owner";
    if (options?.write && wsRole === "viewer") {
      return {
        ok: false,
        response: helpers.error("Viewers cannot manage Workspace Ingestion Keys", 403),
      };
    }
    return { ok: true, mode: "fixture", identity, role: wsRole };
  }
  if (!isWorkspaceUuid(identity.sub)) {
    return { ok: false, response: helpers.error("No workspace membership", 403) };
  }
  const memberRows = (await helpers.supabaseRequest(
    env,
    "workspace_members",
    `?select=workspace_id,role&user_id=eq.${encodeURIComponent(identity.sub)}&workspace_id=eq.${workspaceId}&status=eq.active&limit=1`,
  )) as Array<{ workspace_id?: string; role?: string }>;
  if (!Array.isArray(memberRows) || memberRows.length === 0) {
    return { ok: false, response: helpers.error("No workspace membership", 403) };
  }
  const role = String(memberRows[0]?.role ?? "member");
  if (options?.write && role === "viewer") {
    return {
      ok: false,
      response: helpers.error("Viewers cannot manage Workspace Ingestion Keys", 403),
    };
  }
  return { ok: true, mode: "supabase", identity, role };
}

export async function listWorkspaceIngestionKeysRoute(
  request: Request,
  env: WorkspaceEnv,
  workspaceId: string,
  helpers: { json: JsonFn; error: ErrorFn; supabaseRequest: SupabaseFn },
): Promise<Response> {
  if (request.method !== "GET") return helpers.error("Method not allowed", 405);
  const access = await requireWorkspaceAccess(request, env, workspaceId, helpers);
  if (!access.ok) return access.response;

  if (access.mode !== "supabase") {
    const existing = fixtureStore.workspaceIngestionKeys.get(workspaceId) ?? [];
    let active = existing.filter((entry) => entry.revokedAt === null);
    if (active.length === 0) {
      await createFixtureWorkspaceIngestionKey(env, workspaceId, "Default", access.identity.sub, true);
      active = (fixtureStore.workspaceIngestionKeys.get(workspaceId) ?? []).filter(
        (entry) => entry.revokedAt === null,
      );
    } else if (!active.some((entry) => entry.isDefault)) {
      active[0]!.isDefault = true;
    }
    const keys = [...active]
      .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.createdAt.localeCompare(b.createdAt))
      .map(publicWorkspaceIngestionKey);
    const defaultKey = keys.find((k) => k.isDefault) ?? keys[0] ?? null;
    return helpers.json({ keys, defaultKeyId: defaultKey?.keyId ?? null });
  }

  const rows = (await helpers.supabaseRequest(
    env,
    "workspace_ingestion_keys",
    `?select=key_id,workspace_id,name,is_default,key_prefix,created_at,revoked_at&workspace_id=eq.${workspaceId}&revoked_at=is.null&order=is_default.desc,created_at.asc`,
  )) as Record<string, unknown>[];
  let keys = Array.isArray(rows) ? rows.map(mapWorkspaceIngestionKeyRow) : [];
  if (keys.length === 0) {
    const now = new Date().toISOString();
    const minted = await mintWorkspaceIngestionKeyMaterial(env);
    await helpers.supabaseRequest(env, "workspace_ingestion_keys", "", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        key_id: minted.keyId,
        workspace_id: workspaceId,
        name: "Default",
        is_default: true,
        key_hash: minted.keyHash,
        key_prefix: minted.prefix,
        key_ciphertext: minted.keyCiphertext,
        created_by: access.identity.sub,
        created_at: now,
        revoked_at: null,
      }),
    });
    keys = [
      {
        keyId: minted.keyId,
        workspaceId,
        name: "Default",
        isDefault: true,
        prefix: minted.prefix,
        createdAt: now,
        revokedAt: null,
      },
    ];
  } else if (!keys.some((k) => k.isDefault)) {
    const promote = keys[0]!;
    await helpers.supabaseRequest(
      env,
      "workspace_ingestion_keys",
      `?workspace_id=eq.${workspaceId}&key_id=eq.${encodeURIComponent(promote.keyId)}`,
      {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ is_default: true }),
      },
    );
    keys[0] = { ...promote, isDefault: true };
  }
  const defaultKey = keys.find((k) => k.isDefault) ?? keys[0] ?? null;
  return helpers.json({ keys, defaultKeyId: defaultKey?.keyId ?? null });
}

export async function createWorkspaceIngestionKeyRoute(
  request: Request,
  env: WorkspaceEnv,
  workspaceId: string,
  helpers: { json: JsonFn; error: ErrorFn; supabaseRequest: SupabaseFn },
): Promise<Response> {
  if (request.method !== "POST") return helpers.error("Method not allowed", 405);
  const access = await requireWorkspaceAccess(request, env, workspaceId, helpers, { write: true });
  if (!access.ok) return access.response;

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return helpers.error("Invalid JSON", 400);
  }
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 120) {
    return helpers.error("Key name is required (max 120)", 400);
  }

  if (access.mode !== "supabase") {
    const existing = fixtureStore.workspaceIngestionKeys.get(workspaceId) ?? [];
    const hasDefault = existing.some((entry) => entry.revokedAt === null && entry.isDefault);
    const created = await createFixtureWorkspaceIngestionKey(
      env,
      workspaceId,
      name,
      access.identity.sub,
      !hasDefault,
    );
    return helpers.json({ key: created.record, ingestionKey: created.ingestionKey }, 201);
  }

  const activeRows = (await helpers.supabaseRequest(
    env,
    "workspace_ingestion_keys",
    `?select=key_id&workspace_id=eq.${workspaceId}&is_default=eq.true&revoked_at=is.null&limit=1`,
  )) as Array<{ key_id?: string }>;
  const isDefault = !Array.isArray(activeRows) || activeRows.length === 0;

  const now = new Date().toISOString();
  const minted = await mintWorkspaceIngestionKeyMaterial(env);
  await helpers.supabaseRequest(env, "workspace_ingestion_keys", "", {
    method: "POST",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      key_id: minted.keyId,
      workspace_id: workspaceId,
      name,
      is_default: isDefault,
      key_hash: minted.keyHash,
      key_prefix: minted.prefix,
      key_ciphertext: minted.keyCiphertext,
      created_by: access.identity.sub,
      created_at: now,
      revoked_at: null,
    }),
  });
  return helpers.json(
    {
      key: {
        keyId: minted.keyId,
        workspaceId,
        name,
        isDefault,
        prefix: minted.prefix,
        createdAt: now,
        revokedAt: null,
      },
      ingestionKey: minted.ingestionKey,
    },
    201,
  );
}

export async function revealWorkspaceIngestionKeyRoute(
  request: Request,
  env: WorkspaceEnv,
  workspaceId: string,
  keyId: string,
  helpers: { json: JsonFn; error: ErrorFn; supabaseRequest: SupabaseFn },
): Promise<Response> {
  if (request.method !== "POST") return helpers.error("Method not allowed", 405);
  const access = await requireWorkspaceAccess(request, env, workspaceId, helpers);
  if (!access.ok) return access.response;

  if (access.mode !== "supabase") {
    const entry = (fixtureStore.workspaceIngestionKeys.get(workspaceId) ?? []).find(
      (item) => item.keyId === keyId && item.revokedAt === null,
    );
    if (!entry) return helpers.error("Ingestion Key not found", 404);
    const ingestionKey =
      entry.ingestionKeyPlain ??
      (entry.keyCiphertext
        ? await decryptSecret(entry.keyCiphertext, ingestionKeyEncryptionKey(env))
        : null);
    if (!ingestionKey) {
      return helpers.error("Ingestion Key secret unavailable; rotate the key to mint a new one.", 409);
    }
    return helpers.json({
      keyId: entry.keyId,
      workspaceId: entry.workspaceId,
      name: entry.name,
      isDefault: entry.isDefault,
      ingestionKey,
      ingestionKeyPrefix: entry.prefix,
    });
  }

  const rows = (await helpers.supabaseRequest(
    env,
    "workspace_ingestion_keys",
    `?select=key_id,workspace_id,name,is_default,key_prefix,key_ciphertext&workspace_id=eq.${workspaceId}&key_id=eq.${encodeURIComponent(keyId)}&revoked_at=is.null&limit=1`,
  )) as Array<{
    key_id?: string;
    workspace_id?: string;
    name?: string;
    is_default?: boolean;
    key_prefix?: string;
    key_ciphertext?: string | null;
  }>;
  const row = Array.isArray(rows) ? rows[0] : undefined;
  if (!row?.key_id) return helpers.error("Ingestion Key not found", 404);
  if (!row.key_ciphertext) {
    return helpers.error("Ingestion Key secret unavailable; rotate the key to mint a new one.", 409);
  }
  const ingestionKey = await decryptSecret(row.key_ciphertext, ingestionKeyEncryptionKey(env));
  return helpers.json({
    keyId: row.key_id,
    workspaceId,
    name: row.name ?? "Default",
    isDefault: Boolean(row.is_default),
    ingestionKey,
    ingestionKeyPrefix: row.key_prefix ?? ingestionKeyPrefix(ingestionKey),
  });
}

export async function rotateWorkspaceIngestionKeyRoute(
  request: Request,
  env: WorkspaceEnv,
  workspaceId: string,
  keyId: string,
  helpers: { json: JsonFn; error: ErrorFn; supabaseRequest: SupabaseFn },
): Promise<Response> {
  if (request.method !== "POST") return helpers.error("Method not allowed", 405);
  const access = await requireWorkspaceAccess(request, env, workspaceId, helpers, { write: true });
  if (!access.ok) return access.response;

  if (access.mode !== "supabase") {
    const existing = fixtureStore.workspaceIngestionKeys.get(workspaceId) ?? [];
    const idx = existing.findIndex((item) => item.keyId === keyId && item.revokedAt === null);
    if (idx < 0) return helpers.error("Ingestion Key not found", 404);
    const target = existing[idx]!;
    const now = new Date().toISOString();
    if (target.ingestionKeyPlain) {
      fixtureStore.workspaceIngestionKeyIndex.delete(target.ingestionKeyPlain);
    }
    existing[idx] = { ...target, isDefault: false, revokedAt: now };
    fixtureStore.workspaceIngestionKeys.set(workspaceId, existing);
    const replacement = await createFixtureWorkspaceIngestionKey(
      env,
      workspaceId,
      target.name,
      access.identity.sub,
      target.isDefault,
    );
    return helpers.json({ key: replacement.record, ingestionKey: replacement.ingestionKey });
  }

  const rows = (await helpers.supabaseRequest(
    env,
    "workspace_ingestion_keys",
    `?select=key_id,workspace_id,name,is_default&workspace_id=eq.${workspaceId}&key_id=eq.${encodeURIComponent(keyId)}&revoked_at=is.null&limit=1`,
  )) as Array<{ key_id?: string; name?: string; is_default?: boolean }>;
  const row = Array.isArray(rows) ? rows[0] : undefined;
  if (!row?.key_id) return helpers.error("Ingestion Key not found", 404);

  const now = new Date().toISOString();
  const keyName = typeof row.name === "string" && row.name.trim() ? row.name.trim() : "Default";
  const wasDefault = Boolean(row.is_default);
  const minted = await mintWorkspaceIngestionKeyMaterial(env);

  await helpers.supabaseRequest(
    env,
    "workspace_ingestion_keys",
    `?workspace_id=eq.${workspaceId}&key_id=eq.${encodeURIComponent(keyId)}`,
    {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ revoked_at: now, is_default: false }),
    },
  );
  await helpers.supabaseRequest(env, "workspace_ingestion_keys", "", {
    method: "POST",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({
      key_id: minted.keyId,
      workspace_id: workspaceId,
      name: keyName,
      is_default: wasDefault,
      key_hash: minted.keyHash,
      key_prefix: minted.prefix,
      key_ciphertext: minted.keyCiphertext,
      created_by: access.identity.sub,
      created_at: now,
      revoked_at: null,
    }),
  });
  return helpers.json({
    key: {
      keyId: minted.keyId,
      workspaceId,
      name: keyName,
      isDefault: wasDefault,
      prefix: minted.prefix,
      createdAt: now,
      revokedAt: null,
    },
    ingestionKey: minted.ingestionKey,
  });
}

export async function revokeWorkspaceIngestionKeyRoute(
  request: Request,
  env: WorkspaceEnv,
  workspaceId: string,
  keyId: string,
  helpers: { json: JsonFn; error: ErrorFn; supabaseRequest: SupabaseFn },
): Promise<Response> {
  if (request.method !== "DELETE") return helpers.error("Method not allowed", 405);
  const access = await requireWorkspaceAccess(request, env, workspaceId, helpers, { write: true });
  if (!access.ok) return access.response;

  if (access.mode !== "supabase") {
    const existing = fixtureStore.workspaceIngestionKeys.get(workspaceId) ?? [];
    const active = existing.filter((item) => item.revokedAt === null);
    const target = active.find((item) => item.keyId === keyId);
    if (!target) return helpers.error("Ingestion Key not found", 404);
    if (active.length <= 1) {
      return helpers.error("Cannot revoke the only active Ingestion Key; rotate it instead.", 409);
    }
    const now = new Date().toISOString();
    const wasDefault = target.isDefault;
    target.revokedAt = now;
    target.isDefault = false;
    if (target.ingestionKeyPlain) {
      fixtureStore.workspaceIngestionKeyIndex.delete(target.ingestionKeyPlain);
    }
    if (wasDefault) {
      const replacementDefault = existing.find((item) => item.revokedAt === null && item.keyId !== keyId);
      if (replacementDefault) replacementDefault.isDefault = true;
    }
    return helpers.json({ revoked: true, keyId });
  }

  const rows = (await helpers.supabaseRequest(
    env,
    "workspace_ingestion_keys",
    `?select=key_id,workspace_id,name,is_default,key_prefix,created_at,revoked_at&workspace_id=eq.${workspaceId}&revoked_at=is.null&order=is_default.desc,created_at.asc`,
  )) as Record<string, unknown>[];
  const active = Array.isArray(rows) ? rows.map(mapWorkspaceIngestionKeyRow) : [];
  const target = active.find((item) => item.keyId === keyId);
  if (!target) return helpers.error("Ingestion Key not found", 404);
  if (active.length <= 1) {
    return helpers.error("Cannot revoke the only active Ingestion Key; rotate it instead.", 409);
  }

  const now = new Date().toISOString();
  await helpers.supabaseRequest(
    env,
    "workspace_ingestion_keys",
    `?workspace_id=eq.${workspaceId}&key_id=eq.${encodeURIComponent(keyId)}`,
    {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ revoked_at: now, is_default: false }),
    },
  );
  if (target.isDefault) {
    const replacementDefault = active.find((item) => item.keyId !== keyId);
    if (replacementDefault) {
      await helpers.supabaseRequest(
        env,
        "workspace_ingestion_keys",
        `?workspace_id=eq.${workspaceId}&key_id=eq.${encodeURIComponent(replacementDefault.keyId)}`,
        {
          method: "PATCH",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ is_default: true }),
        },
      );
    }
  }
  return helpers.json({ revoked: true, keyId });
}
