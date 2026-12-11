import { useState } from "react";
import type { AgentRecord } from "./productData";
import { ConnectAgentCopiedModal } from "./ConnectAgentCopiedModal";
import { ConnectAgentStep } from "./ConnectAgentStep";
import { CreateAgentStep } from "./CreateAgentStep";
import { useAgentConnectFlow } from "./useAgentConnectFlow";

type ConnectAgentSetupViewProps = {
  workspaceId: string;
  workspaceName?: string;
  /** When set, skip Create and open Install for this Agent. */
  existingAgent?: AgentRecord | null;
  onCancel: () => void;
  /** Called after Create and after final save so the Agents list stays current. */
  onAgentSaved: (agent: AgentRecord) => void | Promise<void>;
  onOpenFindings: () => void;
};

type Stage = "create" | "install" | "ready";

export function ConnectAgentSetupView({
  workspaceId,
  workspaceName,
  existingAgent = null,
  onCancel,
  onAgentSaved,
  onOpenFindings,
}: ConnectAgentSetupViewProps) {
  const reconnecting = Boolean(existingAgent);
  const [stage, setStage] = useState<Stage>(reconnecting ? "install" : "create");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const flow = useAgentConnectFlow({
    workspaceId,
    existingAgent,
    connectStepActive: stage === "install",
    onAgentSaved,
  });

  async function finish(): Promise<void> {
    if (saving || !flow.createdAgent) return;
    const record: AgentRecord = {
      ...flow.createdAgent,
      name: flow.displayName,
      environment: flow.softprobeEnvironment,
      capture: "receiving",
      lastCapture: "just now",
    };
    setSaving(true);
    setSaveError(null);
    try {
      await onAgentSaved(record);
      setStage("ready");
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  function handleReadyDone(next: "agents" | "findings") {
    if (next === "findings") onOpenFindings();
    else onCancel();
  }

  const createDone = stage !== "create";
  const installDone = stage === "ready";
  const stepIndex = stage === "create" ? 1 : 2;

  return (
    <div className="page setup-wrap">
      <div className="page-head">
        <div>
              <h1>{reconnecting ? "Connect Blackbox Agent" : "Create Blackbox Agent"}</h1>
          <div className="page-sub">
            {reconnecting
              ? "Add Blackbox MCP access, generate the setup prompt, and verify a captured Session."
              : "Create an app integration, connect your coding client, and verify capture."}
          </div>
        </div>
        <div className="page-head-actions">
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>

      <div className="stepper">
        <div
          className={`setup-step ${stage === "create" ? "active" : ""} ${createDone ? "done" : ""}`}
        >
          <div className="step-mark">{createDone ? "✓" : "1"}</div>
          <div>
            <b>Create Blackbox Agent</b>
            <small>App type</small>
          </div>
        </div>
        <div
          className={`setup-step ${stage === "install" ? "active" : ""} ${installDone ? "done" : ""}`}
        >
          <div className="step-mark">{installDone ? "✓" : "2"}</div>
          <div>
            <b>Connect coding client</b>
            <small>MCP, OAuth &amp; setup prompt</small>
          </div>
        </div>
      </div>

      {stage === "create" ? (
        <CreateAgentStep
          idPrefix="setup"
          agentName={flow.agentName}
          environment={flow.environment}
          framework={flow.framework}
          onAgentNameChange={flow.setAgentName}
          onEnvironmentChange={flow.setEnvironment}
          onFrameworkChange={flow.setFramework}
          nameReady={flow.nameReady}
          creating={flow.creating}
          createError={flow.createError}
          onCreate={() => {
            void flow.createAgent().then((agent) => {
              if (agent) setStage("install");
            });
          }}
          onContinue={() => setStage("install")}
          workspaceName={workspaceName}
          stepIndex={stepIndex}
          stepTotal={2}
          title="Create a Blackbox Agent"
          lead="Choose the app integration for your Blackbox Agent."
          createLabel="Create"
        />
      ) : null}

      {stage === "install" ? (
        <ConnectAgentStep
          idPrefix="setup"
          displayName={flow.displayName}
          environment={flow.softprobeEnvironment}
          framework={flow.framework}
          hasIngestionKey={flow.hasIngestionKey}
          ingestionKey={flow.ingestionKey}
          prompt={flow.prompt}
          verifyStatus={flow.verifyStatus}
          verifyError={flow.verifyError ?? saveError}
          ingestionKeyError={flow.ingestionKeyError}
          ingestionKeyLoading={flow.ingestionKeyLoading}
          copied={flow.copied}
          onCopy={() => void flow.copyInstallPrompt()}
          onVerify={() => void flow.verifyConnection()}
          onBack={reconnecting ? undefined : () => setStage("create")}
          onContinueVerified={saving ? undefined : () => void finish()}
          verifiedContinueLabel="Finish setup"
          verifiedHint="Capture is verified. Finish setup to return to Agents."
          workspaceName={workspaceName}
          stepIndex={stepIndex}
          stepTotal={2}
        />
      ) : null}

      {stage === "ready" ? (
        <div className="setup-card ready">
          <div className="ready-mark">✓</div>
          <h2>Softprobe is ready</h2>
          <p>{flow.displayName} is capturing</p>
          <div style={{ display: "flex", justifyContent: "center", gap: 8 }}>
            <button type="button" className="btn" onClick={() => handleReadyDone("agents")}>
              Back to Agents
            </button>
            <button type="button" className="btn primary" onClick={() => handleReadyDone("findings")}>
              Open Findings
            </button>
          </div>
        </div>
      ) : null}

      <ConnectAgentCopiedModal
        open={flow.copyModalOpen}
        checking={flow.verifyStatus === "checking"}
        onClose={() => flow.setCopyModalOpen(false)}
        onFinishedSetup={() => {
          flow.setCopyModalOpen(false);
          void flow.verifyConnection().then((ok) => {
            if (ok) void finish();
          });
        }}
      />
    </div>
  );
}
