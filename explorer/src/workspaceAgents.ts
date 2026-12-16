import { agentIdFromName } from "./agentSetupShared";
import {
  fetchAgents,
  loadConfig,
  type ExplorerConfig,
} from "./api";
import type { AgentRecord } from "./productData";
import { listTempoTagValues } from "./tempoApi";
import { DEFAULT_SESSION_RANGE, resolveTimeRangeSec } from "./sessionRange";

export type MergeWorkspaceAgentsOptions = {
  /**
   * When telemetry tag queries transiently fail (e.g. Tempo 502), pass prior
   * agents from the same workspace so previously discovered telemetry-only
   * agents and `capture: "receiving"` statuses are preserved instead of wiped.
   */
  preservePreviousOnDegradedTelemetry?: readonly AgentRecord[];
};

/**
 * Merge PG17/Supabase-registered agents with telemetry-observed `agent.name` values.
 *
 * - Registered agents observed in telemetry are promoted to `capture: "receiving"` unless disconnected.
 * - Telemetry-only agent names not yet registered in PG17 are appended as discovered `receiving` agents.
 * - When `preservePreviousOnDegradedTelemetry` is provided, previously discovered telemetry agents
 *   and `receiving` statuses are kept intact across transient Tempo outages.
 */
export function mergeWorkspaceAgents(
  registered: readonly AgentRecord[],
  observedTelemetryNames: readonly string[],
  options: MergeWorkspaceAgentsOptions = {},
): AgentRecord[] {
  const observedNames = new Set(
    observedTelemetryNames
      .map((name) => name.trim())
      .filter(Boolean),
  );
  const observedKeys = new Set<string>();
  for (const name of observedNames) {
    observedKeys.add(name.toLowerCase());
    observedKeys.add(agentIdFromName(name).toLowerCase());
  }

  const prevReceivingKeys = new Set<string>();
  for (const prev of options.preservePreviousOnDegradedTelemetry ?? []) {
    if (prev.capture === "receiving") {
      prevReceivingKeys.add(prev.name.trim().toLowerCase());
      prevReceivingKeys.add(prev.id.trim().toLowerCase());
    }
  }

  const merged = registered.map((agent) => {
    const nameKey = agent.name.trim().toLowerCase();
    const idKey = agent.id.trim().toLowerCase();
    const seenInTelemetry =
      observedKeys.has(nameKey) ||
      observedKeys.has(idKey) ||
      prevReceivingKeys.has(nameKey) ||
      prevReceivingKeys.has(idKey);
    return seenInTelemetry && agent.capture !== "disconnected"
      ? { ...agent, capture: "receiving" as const }
      : agent;
  });

  const knownKeys = new Set(
    merged.flatMap((agent) => [agent.name.trim().toLowerCase(), agent.id.trim().toLowerCase()]),
  );

  for (const name of observedNames) {
    const id = agentIdFromName(name);
    if (knownKeys.has(name.toLowerCase()) || knownKeys.has(id.toLowerCase())) continue;
    knownKeys.add(name.toLowerCase());
    knownKeys.add(id.toLowerCase());
    merged.push({
      id,
      name,
      framework: "Telemetry",
      environment: "production",
      capture: "receiving",
      lastCapture: null,
      slack: null,
    });
  }

  for (const prev of options.preservePreviousOnDegradedTelemetry ?? []) {
    if (prev.capture !== "receiving") continue;
    const nameKey = prev.name.trim().toLowerCase();
    const idKey = prev.id.trim().toLowerCase();
    if (knownKeys.has(nameKey) || knownKeys.has(idKey)) continue;
    knownKeys.add(nameKey);
    knownKeys.add(idKey);
    merged.push(prev);
  }

  return merged;
}

/** Preserve live telemetry `receiving` status when metadata updates return a stale DB `capture` state. */
export function preserveAgentCaptureOnUpdate(
  previous: AgentRecord,
  updated: AgentRecord,
): AgentRecord {
  if (previous.capture === "receiving" && updated.capture !== "disconnected") {
    return { ...updated, capture: "receiving" };
  }
  return updated;
}

export type LoadAgentsDeps = {
  loadConfigFn?: () => ExplorerConfig;
  fetchAgentsFn?: (token?: string, workspaceId?: string | number) => Promise<AgentRecord[]>;
  listTagValuesFn?: typeof listTempoTagValues;
  /** Prior agents for the same workspace, used only if a Tempo tag query fails transiently. */
  previousAgents?: readonly AgentRecord[];
};

/** Workspace agents come from saved metadata plus observed `agent.name` telemetry. */
export async function loadAgentsForWorkspace(
  workspaceId: string,
  deps: LoadAgentsDeps = {},
): Promise<AgentRecord[]> {
  const getConfig = deps.loadConfigFn ?? loadConfig;
  const getAgents = deps.fetchAgentsFn ?? fetchAgents;
  const getTagValues = deps.listTagValuesFn ?? listTempoTagValues;
  const config = getConfig();
  const bounds = resolveTimeRangeSec({ kind: "preset", key: DEFAULT_SESSION_RANGE });
  const [registered, telemetry] = await Promise.all([
    getAgents(undefined, workspaceId),
    getTagValues(config, "agent.name", bounds).then(
      (values) => ({ ok: true as const, values }),
      () => ({ ok: false as const, values: [] as string[] }),
    ),
  ]);
  return mergeWorkspaceAgents(registered, telemetry.values, {
    preservePreviousOnDegradedTelemetry: telemetry.ok ? undefined : deps.previousAgents,
  });
}

export type RefLike<T> = { current: T };

export type GuardedAgentsLoadParams = {
  workspaceId: string;
  seqRef: RefLike<number>;
  activeWorkspaceIdRef: RefLike<string | null>;
  agentsRef: RefLike<AgentRecord[]>;
  agentsWorkspaceIdRef: RefLike<string | null>;
  isCancelled?: () => boolean;
  /** Skip checking activeWorkspaceIdRef when called before React flushes setWorkspace (e.g. initial boot). */
  requireActiveWorkspaceMatch?: boolean;
  loadFn?: (workspaceId: string, deps?: LoadAgentsDeps) => Promise<AgentRecord[]>;
  onSuccess: (agents: AgentRecord[]) => void;
  onError: (error: unknown) => void;
};

/**
 * Execute an agent load guarded by a monotonic sequence counter + active workspace check.
 * Any older in-flight resolution/rejection is discarded if a newer load or local mutation
 * bumped `seqRef.current`, or if the active workspace changed.
 */
export async function runGuardedAgentsLoad(params: GuardedAgentsLoadParams): Promise<boolean> {
  const {
    workspaceId,
    seqRef,
    activeWorkspaceIdRef,
    agentsRef,
    agentsWorkspaceIdRef,
    isCancelled,
    requireActiveWorkspaceMatch = true,
    loadFn = loadAgentsForWorkspace,
    onSuccess,
    onError,
  } = params;

  const seq = ++seqRef.current;
  const previousAgents =
    agentsWorkspaceIdRef.current === workspaceId ? agentsRef.current : undefined;
  const isStale = () =>
    Boolean(isCancelled?.()) ||
    seq !== seqRef.current ||
    (requireActiveWorkspaceMatch && activeWorkspaceIdRef.current !== workspaceId);

  try {
    const list = await loadFn(workspaceId, { previousAgents });
    if (isStale()) return false;
    agentsWorkspaceIdRef.current = workspaceId;
    agentsRef.current = list;
    onSuccess(list);
    return true;
  } catch (err) {
    if (isStale()) return false;
    onError(err);
    return false;
  }
}
