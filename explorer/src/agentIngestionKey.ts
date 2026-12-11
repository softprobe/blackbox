import {
  cacheAgentIngestionKey,
  listWorkspaceIngestionKeys,
  loadCachedAgentIngestionKey,
  revealWorkspaceIngestionKey,
} from "./auth/workspaces";
import { revealAgentIngestionKey } from "./api";

export type AgentIngestionKeyCopyDependencies = {
  loadCached: typeof loadCachedAgentIngestionKey;
  reveal: typeof revealAgentIngestionKey;
  cache: typeof cacheAgentIngestionKey;
  writeClipboard: (value: string) => Promise<void>;
};

export type WorkspaceIngestionKeyCopyDependencies = {
  list: typeof listWorkspaceIngestionKeys;
  reveal: typeof revealWorkspaceIngestionKey;
  writeClipboard: (value: string) => Promise<void>;
};

const defaultDependencies: AgentIngestionKeyCopyDependencies = {
  loadCached: loadCachedAgentIngestionKey,
  reveal: revealAgentIngestionKey,
  cache: cacheAgentIngestionKey,
  writeClipboard: (value) => navigator.clipboard.writeText(value),
};

const defaultWorkspaceDependencies: WorkspaceIngestionKeyCopyDependencies = {
  list: listWorkspaceIngestionKeys,
  reveal: revealWorkspaceIngestionKey,
  writeClipboard: (value) => navigator.clipboard.writeText(value),
};

export async function copyAgentIngestionKey(
  agentId: string,
  workspaceId: string | undefined,
  dependencies: AgentIngestionKeyCopyDependencies = defaultDependencies,
): Promise<void> {
  const cachedKey = workspaceId ? dependencies.loadCached(workspaceId, agentId) : null;
  const ingestionKey = cachedKey ?? (await dependencies.reveal(agentId)).ingestionKey;
  if (!ingestionKey) {
    throw new Error("Ingestion Key is unavailable. Disconnect this Agent, then connect it again to create a new key.");
  }
  if (!cachedKey && workspaceId) dependencies.cache(workspaceId, agentId, ingestionKey);
  await dependencies.writeClipboard(ingestionKey);
}

export async function copyWorkspaceIngestionKey(
  workspaceId: string,
  keyId?: string,
  dependencies: WorkspaceIngestionKeyCopyDependencies = defaultWorkspaceDependencies,
): Promise<string> {
  let targetKeyId = keyId?.trim() || "";
  if (!targetKeyId) {
    const listed = await dependencies.list(workspaceId);
    const defaultEntry = listed.keys.find((item) => item.isDefault) ?? listed.keys[0];
    targetKeyId = listed.defaultKeyId ?? defaultEntry?.keyId ?? "";
  }
  if (!targetKeyId) {
    throw new Error("Workspace Ingestion Key is unavailable.");
  }
  const revealed = await dependencies.reveal(workspaceId, targetKeyId);
  if (!revealed.ingestionKey) {
    throw new Error("Workspace Ingestion Key secret is unavailable; rotate the key to mint a new one.");
  }
  await dependencies.writeClipboard(revealed.ingestionKey);
  return revealed.ingestionKey;
}
