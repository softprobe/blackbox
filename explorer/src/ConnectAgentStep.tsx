import {
  blackboxFrameworkLabel,
  resolveBlackboxVerificationAgentNames,
  type BlackboxFramework,
} from "./blackboxAgentSetup";
import {
  VERIFY_TIMEOUT_MS,
  environmentLabel,
  type VerifyStatus,
} from "./agentSetupShared";
import { McpCopyIcon, McpSetupCard } from "./McpSetupCard";
import { CopyButton } from "./CopyButton";
import { useT } from "./i18n";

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
  verifiedContinueLabel,
  verifiedHint,
  workspaceName,
  stepIndex = 2,
  stepTotal = 2,
  title,
  lead,
}: ConnectAgentStepProps) {
  const t = useT();
  const connected = verifyStatus === "verified";
  const envLabel = environmentLabel(environment);
  const timeoutSecs = Math.round(VERIFY_TIMEOUT_MS / 1000);
  const resolvedTitle = title ?? t("onb.connectCodingAgent");
  const resolvedContinueLabel = verifiedContinueLabel ?? t("onb.finishSetup");
  const resolvedVerifiedHint = verifiedHint ?? t("onb.verifiedHintDefault");
  const leadText = lead ?? t("onb.connectLead", { name: displayName });

  return (
    <div className="onboarding-stage">
      <div className="onboarding-kicker">
        {t("onb.stepOf", { i: stepIndex, n: stepTotal })}
        {workspaceName ? ` · ${workspaceName}` : ""}
      </div>
      <h1>{resolvedTitle}</h1>
      <p className="onboarding-lead">{leadText}</p>

      <details className="onboarding-mcp-instructions">
        <summary>{t("onb.viewMcpInstr")}</summary>
        <McpSetupCard idPrefix={`${idPrefix}ConnectMcp`} />
      </details>

      <div className="onboarding-fields">
        <div>
          <label className="signup-label" htmlFor={`${idPrefix}AgentNameLocked`}>
            {t("onb.agentName")}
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
            {t("onb.environment")}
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
          <h2>{t("onb.sendSetupPrompt")}</h2>
          <p>
            {framework === "pi" ? t("onb.promptPiDesc") : t("onb.promptDefaultDesc")}
          </p>
          <div className="onboarding-install-head">
            <span>{t("onb.setupPromptLabel", { framework: blackboxFrameworkLabel(framework) })}</span>
            <button
              type="button"
              className={`onboarding-copy-btn${copied ? " copied" : ""}`}
              disabled={ingestionKeyLoading || !hasIngestionKey}
              onClick={onCopy}
            >
              <McpCopyIcon copied={copied} />
              {copied ? t("ui.copied") : ingestionKeyLoading ? t("ui.loading") : t("onb.copySetupPrompt")}
            </button>
          </div>
          <div className="onboarding-code onboarding-prompt-preview">{prompt}</div>
        </section>
        <section className="onboarding-quick-step" aria-labelledby={`${idPrefix}IngestionKeyHeading`}>
          <h2 id={`${idPrefix}IngestionKeyHeading`}>{t("onb.ingestionKeyHeading")}</h2>
          <p>{t("onb.ingestionKeyDesc")}</p>
          <div className="onboarding-install-head">
            <span>{t("set.keys.singleTitle")}</span>
            <CopyButton
              text={ingestionKey ?? ""}
              label={t("ag.copyKey")}
              className="onboarding-copy-btn"
              disabled={ingestionKeyLoading || !hasIngestionKey || !ingestionKey}
            />
          </div>
          <div className="onboarding-code" aria-label={t("onb.ingestionKeyHeading")}>
            {ingestionKeyLoading ? t("ag.loadingKey") : ingestionKey ?? t("onb.keyUnavailable")}
          </div>
        </section>
        {ingestionKeyError ? (
          <div className="signup-error" role="alert">
            {ingestionKeyError}
          </div>
        ) : null}
        <p className="field-help">{t("onb.guideBefore")}<a href="https://docs.softprobe.ai/en/blackbox/end-to-end-session-tracing" target="_blank" rel="noreferrer">{t("onb.guideLink")}</a>{t("onb.guideAfter")}</p>
        <div className={`onboarding-capture ${connected ? "success" : ""}`}>
          <span className={`dot ${connected ? "success" : "warning"}`} />
          <div>
            <b>
              {connected
                ? t("onb.captureVerified")
                : verifyStatus === "checking"
                  ? t("onb.checking")
                  : t("onb.readyToVerify")}
            </b>
            <p>
              {connected
                ? resolvedVerifiedHint
                : framework === "pi"
                  ? t("onb.lookPi", { names: resolveBlackboxVerificationAgentNames(framework, displayName).map((n) => `“${n}”`).join(` ${t("auth.or")} `), secs: timeoutSecs })
                  : framework === "mobile-e2e" || framework === "mobile-otel"
                    ? t("onb.lookMobile", { name: displayName, secs: timeoutSecs })
                    : framework === "web"
                      ? t("onb.lookWeb", { name: displayName, secs: timeoutSecs })
                      : t("onb.lookFull", { name: displayName, secs: timeoutSecs })}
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
              {t("ui.back")}
            </button>
          ) : null}
          {!connected ? (
            <button
              type="button"
              className="btn primary small"
              disabled={verifyStatus === "checking" || ingestionKeyLoading || !hasIngestionKey}
              onClick={onVerify}
            >
              {verifyStatus === "checking" ? t("onb.checking") : t("onb.checkConn")}
            </button>
          ) : onContinueVerified ? (
            <button type="button" className="btn primary small" onClick={onContinueVerified}>
              {resolvedContinueLabel}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
