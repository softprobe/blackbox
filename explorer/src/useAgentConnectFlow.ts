import { useEffect, useRef, useState } from "react";
import { trackAgentCreated, trackFirstTraceReceived } from "./analytics";
import {
  loadConfig,
  getSession,
  searchSessionsByAgentName,
} from "./api";
import {
  cacheWorkspaceIngestionKey,
  listWorkspaceIngestionKeys,
  loadCachedWorkspaceIngestionKey,
  revealWorkspaceIngestionKey,
} from "./auth/workspaces";
import {
  agentIdFromName,
  VERIFY_POLL_MS,
  VERIFY_TIMEOUT_MS,
  type VerifyStatus,
} from "./agentSetupShared";
import { normalizeSoftprobeEnvironment } from "./connectAgentPrompt";
import {
  buildBlackboxSetupPrompt,
  currentExplorerOrigin,
  formatBlackboxVerifyFallback,
  normalizeBlackboxFramework,
  probeBlackboxAgentVerification,
  resolveBlackboxVerificationAgentNames,
  type BlackboxFramework,
} from "./blackboxAgentSetup";
import type { AgentRecord } from "./productData";
import {
  composeTraceQlQuery,
  evaluateAgentTelemetryFallback,
  searchTempoTraces,
} from "./tempoApi";

function frameworkFromAgent(agent: AgentRecord | null | undefined): BlackboxFramework {
  return normalizeBlackboxFramework(agent?.framework);
}

type UseAgentConnectFlowArgs = {
  workspaceId: string;
  existingAgent?: AgentRecord | null;
  /** True while the Connect/Install step is visible — triggers API key prefetch. */
  connectStepActive: boolean;
  onAgentSaved: (agent: AgentRecord) => void | Promise<void>;
};

/**
 * Shared Create + Connect Agent state and handlers for onboarding and Agents setup.
 */
export function useAgentConnectFlow({
  workspaceId,
  existingAgent = null,
  connectStepActive,
  onAgentSaved,
}: UseAgentConnectFlowArgs) {
  const [agentName, setAgentName] = useState(existingAgent?.name ?? "");
  const [environment, setEnvironment] = useState(
    normalizeSoftprobeEnvironment(existingAgent?.environment ?? "production"),
  );
  const [framework, setFramework] = useState<BlackboxFramework>(
    frameworkFromAgent(existingAgent),
  );
  const [createdAgent, setCreatedAgent] = useState<AgentRecord | null>(existingAgent);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [ingestionKey, setIngestionKey] = useState<string | null>(null);
  const [ingestionKeyError, setIngestionKeyError] = useState<string | null>(null);
  const [ingestionKeyLoading, setIngestionKeyLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyModalOpen, setCopyModalOpen] = useState(false);
  const [verifyStatus, setVerifyStatus] = useState<VerifyStatus>("ready");
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const verifyAbortRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const nameReady = agentName.trim().length > 0;
  const displayName = createdAgent?.name ?? agentName.trim();
  const agentId = createdAgent?.id ?? agentIdFromName(displayName || "new-agent");
  const softprobeEnvironment = normalizeSoftprobeEnvironment(
    createdAgent?.environment ?? environment,
  );
  const agentLocked = Boolean(createdAgent);
  const activeFramework = agentLocked
    ? frameworkFromAgent(createdAgent)
    : framework;

  useEffect(() => {
    return () => {
      verifyAbortRef.current?.abort();
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!workspaceId || !agentLocked) {
      setIngestionKey(null);
      setIngestionKeyError(null);
      return;
    }
    setIngestionKey(loadCachedWorkspaceIngestionKey(workspaceId));
    setIngestionKeyError(null);
  }, [workspaceId, agentId, agentLocked]);

  useEffect(() => {
    if (!connectStepActive || !workspaceId || !agentLocked) return;
    if (ingestionKey || loadCachedWorkspaceIngestionKey(workspaceId)) return;
    let cancelled = false;
    void (async () => {
      setIngestionKeyLoading(true);
      try {
        const listed = await listWorkspaceIngestionKeys(workspaceId);
        const targetId =
          listed.defaultKeyId ?? listed.keys.find((k) => k.isDefault)?.keyId ?? listed.keys[0]?.keyId;
        if (!targetId) {
          if (!cancelled) {
            setIngestionKeyError("Workspace Ingestion Key unavailable. Create or rotate a key in Settings.");
          }
          return;
        }
        const result = await revealWorkspaceIngestionKey(workspaceId, targetId);
        if (cancelled) return;
        if (result.ingestionKey) {
          cacheWorkspaceIngestionKey(workspaceId, result.ingestionKey);
          setIngestionKey(result.ingestionKey);
        } else {
          setIngestionKeyError("Workspace Ingestion Key unavailable. Rotate the key in Settings.");
        }
      } catch (err) {
        if (!cancelled) {
          setIngestionKeyError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) setIngestionKeyLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [connectStepActive, workspaceId, agentId, agentLocked, ingestionKey]);

  async function resolveIngestionKey(): Promise<string | null> {
    if (!workspaceId || !agentLocked) return null;
    const cached = loadCachedWorkspaceIngestionKey(workspaceId);
    if (cached) {
      setIngestionKey(cached);
      return cached;
    }
    if (ingestionKey) return ingestionKey;

    setIngestionKeyLoading(true);
    setIngestionKeyError(null);
    try {
      const listed = await listWorkspaceIngestionKeys(workspaceId);
      const targetId =
        listed.defaultKeyId ?? listed.keys.find((k) => k.isDefault)?.keyId ?? listed.keys[0]?.keyId;
      if (!targetId) {
        setIngestionKeyError("Workspace Ingestion Key unavailable. Create or rotate a key in Settings.");
        return null;
      }
      const result = await revealWorkspaceIngestionKey(workspaceId, targetId);
      if (!result.ingestionKey) {
        setIngestionKeyError("Workspace Ingestion Key unavailable. Rotate the key in Settings.");
        return null;
      }
      cacheWorkspaceIngestionKey(workspaceId, result.ingestionKey);
      setIngestionKey(result.ingestionKey);
      return result.ingestionKey;
    } catch (err) {
      setIngestionKeyError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setIngestionKeyLoading(false);
    }
  }

  const hasIngestionKey = Boolean(ingestionKey);
  const explorerOrigin = currentExplorerOrigin();
  const prompt = !agentLocked
    ? "Create the Blackbox Agent first to generate the setup prompt."
    : ingestionKey
      ? buildBlackboxSetupPrompt({
          agentName: displayName,
          framework: activeFramework,
          environment: softprobeEnvironment,
          ingestionKey,
          explorerOrigin,
        })
      : ingestionKeyError
        ? `Could not load connection: ${ingestionKeyError}`
        : ingestionKeyLoading
          ? "Loading connection…"
          : "Copy the setup prompt to load credentials for this Blackbox Agent.";

  async function createAgent(): Promise<AgentRecord | null> {
    if (!workspaceId || !nameReady || creating || agentLocked) return null;
    setCreating(true);
    setCreateError(null);
    try {
      const listed = await listWorkspaceIngestionKeys(workspaceId);
      const targetId =
        listed.defaultKeyId ?? listed.keys.find((k) => k.isDefault)?.keyId ?? listed.keys[0]?.keyId;
      if (targetId) {
        const revealed = await revealWorkspaceIngestionKey(workspaceId, targetId);
        if (revealed.ingestionKey) {
          cacheWorkspaceIngestionKey(workspaceId, revealed.ingestionKey);
          setIngestionKey(revealed.ingestionKey);
        }
      }
      const savedAgent: AgentRecord = {
        id: agentIdFromName(agentName.trim()),
        name: agentName.trim(),
        framework,
        environment: softprobeEnvironment,
        capture: "setup-required",
        lastCapture: null,
        slack: null,
      };
      setCreatedAgent(savedAgent);
      await onAgentSaved(savedAgent);
      trackAgentCreated({ framework, environment: softprobeEnvironment });
      return savedAgent;
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setCreating(false);
    }
  }

  async function copyInstallPrompt(): Promise<void> {
    if (!agentLocked || ingestionKeyLoading || !ingestionKey) return;
    const key = await resolveIngestionKey();
    if (!key) return;
    const text = buildBlackboxSetupPrompt({
      agentName: displayName,
      framework: activeFramework,
      environment: softprobeEnvironment,
      ingestionKey: key,
      explorerOrigin,
    });
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setCopyModalOpen(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      /* ignore */
    }
  }

  async function verifyConnection(): Promise<boolean> {
    if (!agentLocked || verifyStatus === "checking" || !ingestionKey) return false;

    verifyAbortRef.current?.abort();
    const ac = new AbortController();
    verifyAbortRef.current = ac;
    setVerifyStatus("checking");
    setVerifyError(null);

    const config = loadConfig();
    const deadline = Date.now() + VERIFY_TIMEOUT_MS;
    let missingEvidence: string[] = ["Session"];

    const candidateAgentNames = resolveBlackboxVerificationAgentNames(
      activeFramework,
      displayName,
    );

    try {
      while (!ac.signal.aborted) {
        const probe = await probeBlackboxAgentVerification({
          framework: activeFramework,
          displayName,
          searchSessions: (candidateName) =>
            searchSessionsByAgentName(config, candidateName, ac.signal),
          fetchSession: (sessionId) => getSession(config, sessionId, ac.signal),
        });
        if (probe.verified) {
          setVerifyStatus("verified");
          trackFirstTraceReceived({
            workspaceId,
            agentId,
            framework: activeFramework,
            environment: softprobeEnvironment,
          });
          return true;
        }
        missingEvidence = probe.missing;
        if (Date.now() + VERIFY_POLL_MS >= deadline) break;
        await new Promise<void>((resolve) => {
          window.setTimeout(resolve, VERIFY_POLL_MS);
        });
      }
      if (!ac.signal.aborted) {
        let fallbackGuidance: string | null = null;
        try {
          const nowSec = Math.floor(Date.now() / 1000);
          for (const candidateName of candidateAgentNames) {
            const traces = await searchTempoTraces(
              config,
              {
                query: composeTraceQlQuery({ agentName: candidateName }, "{}"),
                startSec: nowSec - 3600,
                endSec: nowSec + 300,
                limit: 10,
              },
              ac.signal,
            );
            const unassignedCount = traces.filter((t) => !t.sessionId).length;
            const webFallback = evaluateAgentTelemetryFallback(candidateName, traces);
            fallbackGuidance = formatBlackboxVerifyFallback(
              activeFramework,
              candidateName,
              unassignedCount,
              webFallback,
            );
            if (fallbackGuidance) break;
          }
        } catch {
          fallbackGuidance = null;
        }
        if (ac.signal.aborted) return false;
        setVerifyStatus("ready");
        setVerifyError(
          fallbackGuidance ??
            (activeFramework === "pi"
              ? `No verified Pi Blackbox Session found for ${candidateAgentNames.map((n) => `“${n}”`).join(" or ")}. Missing evidence: ${missingEvidence.join(", ")}. Confirm OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, OTEL_EXPORTER_OTLP_TRACES_HEADERS, and OTEL_EXPORTER_OTLP_TRACES_PROTOCOL="http/json" (plus session_shutdown flush in embedded Pi), run a prompt that executes a tool, and check again.`
              : `No verified Blackbox Session found for “${displayName}”. Missing evidence: ${missingEvidence.join(", ")}. Run the app journey${activeFramework === "web" ? "" : " with a model call and tool execution"}, then check again.`),
        );
      }
    } catch (err) {
      if (ac.signal.aborted) return false;
      setVerifyStatus("ready");
      setVerifyError(err instanceof Error ? err.message : String(err));
    }
    return false;
  }

  function resetVerify(): void {
    verifyAbortRef.current?.abort();
    setVerifyStatus("ready");
    setVerifyError(null);
  }

  return {
    agentName,
    setAgentName,
    environment,
    setEnvironment,
    framework: activeFramework,
    setFramework,
    hasIngestionKey,
    ingestionKey,
    createdAgent,
    setCreatedAgent,
    nameReady,
    displayName,
    softprobeEnvironment,
    agentLocked,
    creating,
    createError,
    ingestionKeyError,
    ingestionKeyLoading,
    prompt,
    copied,
    copyModalOpen,
    setCopyModalOpen,
    verifyStatus,
    verifyError,
    createAgent,
    copyInstallPrompt,
    verifyConnection,
    resetVerify,
  };
}
