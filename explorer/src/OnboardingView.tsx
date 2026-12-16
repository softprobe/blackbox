import { useState } from "react";
import type { WorkspaceView } from "./auth/workspaceView";
import { SoftprobeWordmark } from "./brand/SoftprobeWordmark";
import { ConnectAgentCopiedModal } from "./ConnectAgentCopiedModal";
import { ConnectAgentStep } from "./ConnectAgentStep";
import { CreateAgentStep } from "./CreateAgentStep";
import { useT } from "./i18n";
import type { AgentRecord } from "./productData";
import { useAgentConnectFlow } from "./useAgentConnectFlow";

type OnboardingStage = "create" | "connect";

type OnboardingViewProps = {
  workspace: WorkspaceView;
  /** When set, skip Create and open Connect for this Agent. */
  existingAgent?: AgentRecord | null;
  onExit: () => void;
  onComplete: (destination: "agents" | "findings") => void;
  onAgentSaved: (agent: AgentRecord) => void | Promise<void>;
};

/**
 * Post-signup workspace setup — Create Agent → Connect Agent.
 */
export function OnboardingView({
  workspace,
  existingAgent = null,
  onExit,
  onComplete,
  onAgentSaved,
}: OnboardingViewProps) {
  const t = useT();
  const [stage, setStage] = useState<OnboardingStage>(existingAgent ? "connect" : "create");
  const [finishing, setFinishing] = useState(false);
  const [finishError, setFinishError] = useState("");

  const flow = useAgentConnectFlow({
    workspaceId: workspace.id,
    existingAgent,
    connectStepActive: stage === "connect",
    onAgentSaved,
  });

  const connected = flow.verifyStatus === "verified";
  const createDone = flow.agentLocked;
  const connectDone = connected;
  const stepIndex = stage === "create" ? 1 : 2;

  async function finishSetup(): Promise<void> {
    if (!flow.createdAgent || finishing) return;
    setFinishing(true);
    setFinishError("");
    try {
      const updated = { ...flow.createdAgent, capture: "receiving" as const };
      flow.setCreatedAgent(updated);
      await onAgentSaved(updated);
      onComplete("agents");
    } catch (err) {
      setFinishError(err instanceof Error ? err.message : String(err));
    } finally {
      setFinishing(false);
    }
  }

  function goToStage(next: OnboardingStage): void {
    if (next === "create") {
      setStage("create");
      return;
    }
    if (next === "connect") {
      if (!createDone) return;
      setStage("connect");
    }
  }

  return (
    <div id="onboardingView" className="onboarding-view" aria-label={t("onb.workspaceSetup")}>
      <main className="onboarding-shell">
        <header className="onboarding-top">
          <SoftprobeWordmark className="onboarding-logo" />
          <button type="button" className="btn ghost small onboarding-exit" onClick={onExit}>
            {t("onb.exitSetup")}
          </button>
        </header>

        <div className="onboarding-layout">
          <aside className="onboarding-progress" aria-label={t("onb.setupProgressAria")}>
            <div className="onboarding-progress-label">{t("onb.workspaceSetup")}</div>

            <button
              type="button"
              className={`onboarding-progress-step ${stage === "create" ? "active" : ""} ${createDone ? "done" : ""} available`}
              onClick={() => goToStage("create")}
            >
              <span className="onboarding-progress-number">{createDone ? "✓" : "1"}</span>
              <span>
                  <b>{t("onb.createTitle")}</b>
                  <small>{t("onb.step1Sub")}</small>
              </span>
            </button>

            <button
              type="button"
              className={`onboarding-progress-step ${stage === "connect" ? "active" : ""} ${connectDone ? "done" : ""} ${createDone ? "available" : ""}`}
              onClick={() => goToStage("connect")}
              disabled={!createDone}
            >
                <span className="onboarding-progress-number">{connectDone ? "✓" : "2"}</span>
              <span>
                  <b>{t("onb.step2Title")}</b>
                  <small>{t("onb.step2Sub")}</small>
              </span>
            </button>
          </aside>

          <section className="onboarding-panel" data-stage={stage}>
            {stage === "create" ? (
              <CreateAgentStep
                idPrefix="onboarding"
                agentName={flow.agentName}
                environment={flow.environment}
                framework={flow.framework}
                onAgentNameChange={flow.setAgentName}
                onEnvironmentChange={flow.setEnvironment}
                onFrameworkChange={flow.setFramework}
                agentLocked={flow.agentLocked}
                nameReady={flow.nameReady}
                creating={flow.creating}
                createError={flow.createError}
                onCreate={() => {
                  void flow.createAgent().then((agent) => {
                    if (agent) setStage("connect");
                  });
                }}
                onContinue={() => setStage("connect")}
                workspaceName={workspace.name}
                stepIndex={stepIndex}
                stepTotal={2}
              />
            ) : null}

            {stage === "connect" ? (
              <ConnectAgentStep
                idPrefix="onboarding"
                displayName={flow.displayName}
                environment={flow.softprobeEnvironment}
                framework={flow.framework}
                hasIngestionKey={flow.hasIngestionKey}
                ingestionKey={flow.ingestionKey}
                prompt={flow.prompt}
                verifyStatus={flow.verifyStatus}
                verifyError={flow.verifyError ?? (finishError || null)}
                ingestionKeyError={flow.ingestionKeyError}
                ingestionKeyLoading={flow.ingestionKeyLoading}
                copied={flow.copied}
                onCopy={() => void flow.copyInstallPrompt()}
                onVerify={() => void flow.verifyConnection()}
                onBack={() => setStage("create")}
                onContinueVerified={finishing ? undefined : () => void finishSetup()}
                verifiedContinueLabel={t("onb.finishSetup")}
                verifiedHint={t("onb.verifiedHintDefault")}
                workspaceName={workspace.name}
                stepIndex={stepIndex}
                stepTotal={2}
              />
            ) : null}
          </section>
        </div>
      </main>

      <ConnectAgentCopiedModal
        open={flow.copyModalOpen}
        checking={flow.verifyStatus === "checking"}
        onClose={() => flow.setCopyModalOpen(false)}
        onFinishedSetup={() => {
          flow.setCopyModalOpen(false);
          void flow.verifyConnection();
        }}
      />
    </div>
  );
}
