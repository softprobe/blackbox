import type { WorkspaceIngestionKeyRecord, WorkspaceRecord } from "../workspaceGateway";
import { getSession } from "./supabaseBrowser";
import { toWorkspaceView, type WorkspaceView } from "./workspaceView";
import { isWorkspaceUuid } from "../assertionAuth";
import type { WorkspaceInvite, WorkspaceInviteRole, WorkspaceMember } from "../workspaceInvites";

/**
 * Ephemeral plaintext connection secret for the install-prompt copy path.
 * Not SoT — durable copy is agents.ingestion_key_ciphertext (Worker decrypts on Connect/Copy).
 * Never promote to localStorage or treat as durable workspace state.
 */
const AGENT_INGESTION_KEY_STORAGE_PREFIX = "softprobe.explorer.agent.ingestionKey.v1.";

export function loadCachedAgentIngestionKey(workspaceId: string, agentId: string): string | null {
  try {
    const raw = sessionStorage.getItem(`${AGENT_INGESTION_KEY_STORAGE_PREFIX}${workspaceId}.${agentId}`);
    return raw?.trim() || null;
  } catch {
    return null;
  }
}

export function cacheAgentIngestionKey(workspaceId: string, agentId: string, ingestionKey: string): void {
  try {
    sessionStorage.setItem(`${AGENT_INGESTION_KEY_STORAGE_PREFIX}${workspaceId}.${agentId}`, ingestionKey);
  } catch {
    /* ignore quota / private mode */
  }
}

export function clearCachedAgentIngestionKey(workspaceId: string, agentId: string): void {
  try {
    sessionStorage.removeItem(`${AGENT_INGESTION_KEY_STORAGE_PREFIX}${workspaceId}.${agentId}`);
  } catch {
    /* ignore */
  }
}

/**
 * Active workspace SoT lives in this environment's workspace schema
 * (`user_workspace_state`), exposed via GET /api/workspaces.
 */
export async function loadSelectedWorkspaceId(): Promise<string | null> {
  const token = await workerAuthBearer();
  const response = await fetch("/api/workspaces", {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    },
  });
  if (!response.ok) return null;
  const parsed = (await response.json()) as { selected_workspace_id?: unknown };
  return isWorkspaceUuid(parsed.selected_workspace_id)
    ? String(parsed.selected_workspace_id).trim()
    : null;
}

/** Persist selection via workspace manager select route (not auth.users). */
export async function persistSelectedWorkspaceId(workspaceId: string | null): Promise<void> {
  if (!workspaceId) return;
  await selectWorkspace(workspaceId);
}

/** @deprecated Use persistSelectedWorkspaceId */
export async function persistSelectedTenantId(tenantId: number | string | null): Promise<void> {
  if (tenantId == null) {
    await persistSelectedWorkspaceId(null);
    return;
  }
  if (typeof tenantId === "string" && isWorkspaceUuid(tenantId)) {
    await persistSelectedWorkspaceId(tenantId);
    return;
  }
  throw new Error("selected workspace must be a uuid");
}

/** @deprecated Use loadSelectedWorkspaceId */
export function loadSelectedTenantId(): number | null {
  return null;
}

export function saveSelectedTenantId(_tenantId: number | null): void {
  /* no-op: localStorage is not SoT */
}

export async function workerAuthBearer(): Promise<string> {
  const session = await getSession();
  return session?.access_token ?? "";
}

export async function listWorkspaces(accessToken?: string): Promise<WorkspaceView[]> {
  const token = accessToken?.trim() || (await workerAuthBearer());
  const response = await fetch("/api/workspaces", {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    },
  });
  const text = await response.text();
  const parsed = text ? JSON.parse(text) : {};
  if (!response.ok) {
    const detail =
      typeof parsed.message === "string"
        ? parsed.message
        : typeof parsed.error === "string"
          ? parsed.error
          : text.slice(0, 200);
    throw new Error(detail || `Failed to list workspaces (${response.status})`);
  }
  const items = Array.isArray(parsed.workspaces) ? (parsed.workspaces as WorkspaceRecord[]) : [];
  return items.map(toWorkspaceView);
}

export async function createWorkspace(name: string): Promise<WorkspaceView> {
  const token = await workerAuthBearer();
  const response = await fetch("/api/workspaces", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ name }),
  });
  const text = await response.text();
  const parsed = text ? JSON.parse(text) : {};
  if (!response.ok) {
    throw new Error(typeof parsed.message === "string" ? parsed.message : "Failed to create workspace");
  }
  return toWorkspaceView(parsed.workspace as WorkspaceRecord);
}

async function deleteLifecycleResource(path: string): Promise<{ deleted?: unknown }> {
  const token = await workerAuthBearer();
  const response = await fetch(path, {
    method: "DELETE",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    },
  });
  const text = await response.text();
  const parsed = text ? JSON.parse(text) as { message?: unknown; deleted?: unknown } : {};
  if (!response.ok) {
    throw new Error(typeof parsed.message === "string" ? parsed.message : `Request failed (${response.status})`);
  }
  return parsed;
}

export async function deleteWorkspace(workspaceId: string): Promise<void> {
  const path = `/api/workspaces/${encodeURIComponent(workspaceId)}`;
  const result = await deleteLifecycleResource(path);
  if (result.deleted !== true) throw new Error("Workspace deletion did not complete");
}

export async function deleteMyAccount(): Promise<void> {
  await deleteLifecycleResource("/api/account");
}

export async function selectWorkspace(workspaceId: string): Promise<void> {
  const token = await workerAuthBearer();
  const response = await fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}/select`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    },
  });
  const text = await response.text();
  const parsed = text ? JSON.parse(text) : {};
  if (!response.ok) {
    throw new Error(typeof parsed.message === "string" ? parsed.message : "Failed to select workspace");
  }
}

async function workspaceInviteRequest<T>(
  path: string,
  method = "GET",
  body?: unknown,
  accessToken?: string,
): Promise<T> {
  const token = accessToken?.trim() || (await workerAuthBearer());
  const response = await fetch(path, {
    method,
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const parsed = text ? JSON.parse(text) : {};
  if (!response.ok) {
    throw new Error(
      typeof parsed.message === "string" ? parsed.message : `Workspace invitation request failed (${response.status})`,
    );
  }
  return parsed as T;
}

export async function listWorkspaceInvites(workspaceId: string): Promise<WorkspaceInvite[]> {
  const result = await workspaceInviteRequest<{ invites?: WorkspaceInvite[] }>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/invites`,
  );
  return Array.isArray(result.invites) ? result.invites : [];
}

export async function listWorkspaceMembers(workspaceId: string): Promise<WorkspaceMember[]> {
  const result = await workspaceInviteRequest<{ members?: WorkspaceMember[] }>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/members`,
  );
  return Array.isArray(result.members) ? result.members : [];
}

export async function removeWorkspaceMember(workspaceId: string, userId: string): Promise<void> {
  await workspaceInviteRequest<{ removed: boolean }>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`,
    "DELETE",
  );
}

export async function createWorkspaceInvite(
  workspaceId: string,
  email: string,
  role: WorkspaceInviteRole,
): Promise<WorkspaceInvite> {
  const result = await workspaceInviteRequest<{ invite: WorkspaceInvite }>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/invites`,
    "POST",
    { email, role },
  );
  return result.invite;
}

export async function resendWorkspaceInvite(
  workspaceId: string,
  inviteId: string,
): Promise<WorkspaceInvite> {
  const result = await workspaceInviteRequest<{ invite: WorkspaceInvite }>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/invites/${encodeURIComponent(inviteId)}/resend`,
    "POST",
  );
  return result.invite;
}

export async function revokeWorkspaceInvite(workspaceId: string, inviteId: string): Promise<void> {
  await workspaceInviteRequest<{ revoked: boolean }>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/invites/${encodeURIComponent(inviteId)}`,
    "DELETE",
  );
}

export async function acceptWorkspaceInvite(
  inviteToken: string,
  accessToken?: string,
): Promise<WorkspaceView> {
  const token = accessToken?.trim() || (await workerAuthBearer());
  const response = await fetch("/api/invites/accept", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ token: inviteToken }),
  });
  const text = await response.text();
  const parsed = text ? JSON.parse(text) : {};
  if (!response.ok) {
    throw new Error(typeof parsed.message === "string" ? parsed.message : "Unable to accept invitation");
  }
  return toWorkspaceView(parsed.workspace as WorkspaceRecord);
}

const WORKSPACE_INGESTION_KEY_STORAGE_PREFIX = "softprobe.explorer.workspace.ingestionKey.v1.";

export function loadCachedWorkspaceIngestionKey(workspaceId: string): string | null {
  try {
    const raw = sessionStorage.getItem(`${WORKSPACE_INGESTION_KEY_STORAGE_PREFIX}${workspaceId}`);
    return raw?.trim() || null;
  } catch {
    return null;
  }
}

export function cacheWorkspaceIngestionKey(workspaceId: string, ingestionKey: string): void {
  try {
    sessionStorage.setItem(`${WORKSPACE_INGESTION_KEY_STORAGE_PREFIX}${workspaceId}`, ingestionKey);
  } catch {
    /* ignore quota / private mode */
  }
}

export function clearCachedWorkspaceIngestionKey(workspaceId: string): void {
  try {
    sessionStorage.removeItem(`${WORKSPACE_INGESTION_KEY_STORAGE_PREFIX}${workspaceId}`);
  } catch {
    /* ignore */
  }
}

export async function listWorkspaceIngestionKeys(
  workspaceId: string,
  accessToken?: string,
): Promise<{ keys: WorkspaceIngestionKeyRecord[]; defaultKeyId: string | null }> {
  const result = await workspaceInviteRequest<{
    keys?: WorkspaceIngestionKeyRecord[];
    defaultKeyId?: string | null;
  }>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/ingestion-keys`,
    "GET",
    undefined,
    accessToken,
  );
  return {
    keys: Array.isArray(result.keys) ? result.keys : [],
    defaultKeyId: typeof result.defaultKeyId === "string" ? result.defaultKeyId : null,
  };
}

export async function createWorkspaceIngestionKey(
  workspaceId: string,
  name: string,
  accessToken?: string,
): Promise<{ key: WorkspaceIngestionKeyRecord; ingestionKey: string }> {
  return workspaceInviteRequest<{ key: WorkspaceIngestionKeyRecord; ingestionKey: string }>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/ingestion-keys`,
    "POST",
    { name },
    accessToken,
  );
}

export async function revealWorkspaceIngestionKey(
  workspaceId: string,
  keyId: string,
  accessToken?: string,
): Promise<{
  keyId: string;
  workspaceId: string;
  name: string;
  isDefault: boolean;
  ingestionKey: string;
  ingestionKeyPrefix: string;
}> {
  return workspaceInviteRequest(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/ingestion-keys/${encodeURIComponent(keyId)}/reveal`,
    "POST",
    {},
    accessToken,
  );
}

export async function rotateWorkspaceIngestionKey(
  workspaceId: string,
  keyId: string,
  accessToken?: string,
): Promise<{ key: WorkspaceIngestionKeyRecord; ingestionKey: string }> {
  return workspaceInviteRequest<{ key: WorkspaceIngestionKeyRecord; ingestionKey: string }>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/ingestion-keys/${encodeURIComponent(keyId)}/rotate`,
    "POST",
    {},
    accessToken,
  );
}

export async function revokeWorkspaceIngestionKey(
  workspaceId: string,
  keyId: string,
  accessToken?: string,
): Promise<{ revoked: boolean; keyId: string }> {
  return workspaceInviteRequest<{ revoked: boolean; keyId: string }>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/ingestion-keys/${encodeURIComponent(keyId)}`,
    "DELETE",
    undefined,
    accessToken,
  );
}
