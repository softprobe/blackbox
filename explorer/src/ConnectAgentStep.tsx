import { blackboxFrameworkLabel, type BlackboxFramework } from "./blackboxAgentSetup";
import {
  VERIFY_TIMEOUT_MS,
  environmentLabel,
  type VerifyStatus,
} from "./agentSetupShared";
import { McpCopyIcon, McpSetupCard } from "./McpSetupCard";
import { CopyButton } from "./CopyButton";

export type ConnectAgentStepProps = {
  idPrefix: string;
  displayName: string;
  environment: string;
  framework: BlackboxFramework;
  hasIngestionKey: boolean;
  ingestionKey: string | null;
  prompt: string;
  verifyStatus: VerifyStatus;
  verifyError: string | null;
  ingestionKeyError: string | null;
  ingestionKeyLoading: boolean;
  copied: boolean;
  onCopy: () => void;
  onVerify: () => void;
  onBack?: () => void;
  /** After verify, continue to the next stage. */
  onContinueVerified?: () => void;
  verifiedContinueLabel?: string;
  verifiedHint?: string;
  workspaceName?: string;
  stepIndex?: number;
  stepTotal?: number;
  title?: string;
  lead?: string;
};

export function ConnectAgentStep({
  idPrefix,
  displayName,
  environment,
  framework = "opencode",
  hasIngestionKey,
  ingestionKey,
  prompt,
  verifyStatus,
  verifyError,
  ingestionKeyError,
  ingestionKeyLoading,
  copied,
  onCopy,
  onVerify,
  onBack,
  onContinueVerified,
  verifiedContinueLabel = "Finish setup",
  verifiedHint = "Capture is verified. Finish setup to start using Softprobe.",
  workspaceName,
  stepIndex = 2,
  stepTotal = 2,
  title = "Connect your coding agent",
  lead,
}: ConnectAgentStepProps) {
  const connected = verifyStatus === "verified";
  const envLabel = environmentLabel(environment);
  const timeoutSecs = Math.round(VERIFY_TIMEOUT_MS / 1000);
  const leadText = lead ?? `Use the setup prompt below to configure ${displayName}, then connect your coding agent with Blackbox MCP.`;

  return (
    <div className="onboarding-stage">
      <div className="onboarding-kicker">
        Step {stepIndex} of {stepTotal}
        {workspaceName ? ` · ${workspaceName}` : ""}
      </div>
      <h1>{title}</h1>
      <p className="onboarding-lead">{leadText}</p>

      <details className="onboarding-mcp-instructions">
        <summary>View Blackbox MCP instructions</summary>
        <McpSetupCard idPrefix={`${idPrefix}ConnectMcp`} />
      </details>

      <div className="onboarding-fields">
        <div>
          <label className="signup-label" htmlFor={`${idPrefix}AgentNameLocked`}>
            Agent name
          </label>
          <input
            id={`${idPrefix}AgentNameLocked`}
            className="signup-input"
            value={displayName}
            disabled
          />
        </div>
        <div>
          <label className="signup-label" htmlFor={`${idPrefix}EnvironmentLocked`}>
            Environment
          </label>
          <input
            id={`${idPrefix}EnvironmentLocked`}
            className="signup-input"
            value={envLabel}
            disabled
          />
        </div>
      </div>

      <div className="onboarding-install">
        <section className="onboarding-quick-step">
          <h2>Send the Blackbox setup prompt</h2>
          <p>Paste this prompt into the application repository in your coding agent. It includes the Softprobe Blackbox architecture, SDK and OBI reference, and your Ingestion Key.</p>
          <div className="onboarding-install-head">
            <span>{blackboxFrameworkLabel(framework)} setup prompt</span>
            <button
              type="button"
              className={`onboarding-copy-btn${copied ? " copied" : ""}`}
              disabled={ingestionKeyLoading || !hasIngestionKey}
              onClick={onCopy}
            >
              <McpCopyIcon copied={copied} />
              {copied ? "Copied" : ingestionKeyLoading ? "Loading…" : "Copy setup prompt"}
            </button>
          </div>
          <div className="onboarding-code onboarding-prompt-preview">{prompt}</div>
        </section>
        <section className="onboarding-quick-step" aria-labelledby={`${idPrefix}IngestionKeyHeading`}>
          <h2 id={`${idPrefix}IngestionKeyHeading`}>Ingestion Key</h2>
          <p>Use this key in your app’s Softprobe configuration. Store it with your deployment secrets.</p>
          <div className="onboarding-install-head">
            <span>Workspace Ingestion Key</span>
            <CopyButton
              text={ingestionKey ?? ""}
              label="Copy Ingestion Key"
              className="onboarding-copy-btn"
              disabled={ingestionKeyLoading || !hasIngestionKey || !ingestionKey}
            />
          </div>
          <div className="onboarding-code" aria-label="Ingestion Key">
            {ingestionKeyLoading ? "Loading Ingestion Key…" : ingestionKey ?? "Ingestion Key unavailable"}
          </div>
        </section>
        {ingestionKeyError ? (
          <div className="signup-error" role="alert">
            {ingestionKeyError}
          </div>
        ) : null}
        <p className="field-help">Read the <a href="https://docs.softprobe.ai/en/blackbox/end-to-end-session-tracing" target="_blank" rel="noreferrer">Blackbox setup guide</a> before enabling payload capture.</p>
        <div className={`onboarding-capture ${connected ? "success" : ""}`}>
          <span className={`dot ${connected ? "success" : "warning"}`} />
          <div>
            <b>
              {connected
                ? "Blackbox capture verified"
                : verifyStatus === "checking"
                  ? "Checking…"
                  : "Ready to verify"}
            </b>
            <p>
              {connected
                ? verifiedHint
                : framework === "mobile-e2e" || framework === "mobile-otel"
                  ? `Looking for mobile UI action and HTTP spans in one Session for “${displayName}” (up to ${timeoutSecs}s).`
                  : `Looking for HTTP spans${framework === "web" ? "" : " plus framework generation and tool spans"} in one Session for “${displayName}” (up to ${timeoutSecs}s).`}
            </p>
          </div>
        </div>
        {verifyError ? (
          <div className="signup-error" role="alert">
            {verifyError}
          </div>
        ) : null}
        <div className="onboarding-check-actions">
          {onBack ? (
            <button type="button" className="btn" onClick={onBack}>
              ← Back
            </button>
          ) : null}
          {!connected ? (
            <button
              type="button"
              className="btn primary small"
              disabled={verifyStatus === "checking" || ingestionKeyLoading || !hasIngestionKey}
              onClick={onVerify}
            >
              {verifyStatus === "checking" ? "Checking…" : "Check connection"}
            </button>
          ) : onContinueVerified ? (
            <button type="button" className="btn primary small" onClick={onContinueVerified}>
              {verifiedContinueLabel}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
