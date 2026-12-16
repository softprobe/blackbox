import {
  AGENT_SETUP_ENVIRONMENTS,
  environmentLabel,
} from "./agentSetupShared";
import {
  BLACKBOX_FRAMEWORKS,
  blackboxFrameworkLabel,
  type BlackboxFramework,
} from "./blackboxAgentSetup";
import { useT } from "./i18n";

export type CreateAgentStepProps = {
  idPrefix: string;
  agentName: string;
  environment: string;
  framework: BlackboxFramework;
  onAgentNameChange: (value: string) => void;
  onEnvironmentChange: (value: string) => void;
  onFrameworkChange: (value: BlackboxFramework) => void;
  agentLocked?: boolean;
  nameReady: boolean;
  creating: boolean;
  createError: string | null;
  onCreate: () => void;
  /** When agent already exists, show Continue instead of Create. */
  onContinue?: () => void;
  workspaceName?: string;
  stepIndex?: number;
  stepTotal?: number;
  title?: string;
  lead?: string;
  createLabel?: string;
};

export function CreateAgentStep({
  idPrefix,
  agentName,
  environment,
  framework,
  onAgentNameChange,
  onEnvironmentChange,
  onFrameworkChange,
  agentLocked = false,
  nameReady,
  creating,
  createError,
  onCreate,
  onContinue,
  workspaceName,
  stepIndex = 1,
  stepTotal = 2,
  title,
  lead,
  createLabel,
}: CreateAgentStepProps) {
  const t = useT();
  const resolvedTitle = title ?? t("onb.createFirstTitle");
  const resolvedLead = lead ?? t("onb.createFirstLead");
  const resolvedCreateLabel = createLabel ?? t("onb.createTitle");
  return (
    <div className="onboarding-stage">
      <div className="onboarding-kicker">
        {t("onb.stepOf", { i: stepIndex, n: stepTotal })}
        {workspaceName ? ` · ${workspaceName}` : ""}
      </div>
      <h1>{resolvedTitle}</h1>
      <p className="onboarding-lead">{resolvedLead}</p>

      <div className="onboarding-fields">
        <div>
          <label className="signup-label" htmlFor={`${idPrefix}AgentName`}>
            {t("onb.agentName")}
          </label>
          <input
            id={`${idPrefix}AgentName`}
            className="signup-input"
            value={agentName}
            placeholder={t("onb.agentNamePh")}
            disabled={agentLocked}
            onChange={(e) => onAgentNameChange(e.target.value)}
          />
        </div>
        <div>
          <label className="signup-label" htmlFor={`${idPrefix}Environment`}>
            {t("onb.environment")}
          </label>
          <select
            id={`${idPrefix}Environment`}
            className="signup-input"
            value={environment}
            disabled={agentLocked}
            onChange={(e) => onEnvironmentChange(e.target.value)}
          >
            {AGENT_SETUP_ENVIRONMENTS.map((env) => (
              <option key={env} value={env}>
                {environmentLabel(env)}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="onboarding-framework-label">
        <span>{t("onb.appIntegration")}</span>
        <small>{t("onb.chooseFramework")}</small>
      </div>
      <div className="onboarding-frameworks" role="radiogroup" aria-label={t("onb.appIntegration")}>
        {BLACKBOX_FRAMEWORKS.map((choice) => (
          <button
            key={choice}
            type="button"
            role="radio"
            aria-checked={framework === choice}
            className={`onboarding-framework${framework === choice ? " active" : ""}${choice === "web" ? " full-span" : ""}`}
            disabled={agentLocked}
            onClick={() => onFrameworkChange(choice)}
          >
            <b>{blackboxFrameworkLabel(choice)}</b>
            <small>
              {choice === "web"
                ? t("onb.fw.web")
                : choice === "pi"
                  ? t("onb.fw.pi")
                  : choice === "mobile-e2e"
                    ? t("onb.fw.mobileE2e")
                    : choice === "mobile-otel"
                      ? t("onb.fw.mobileOtel")
                      : t("onb.fw.default")}
            </small>
          </button>
        ))}
      </div>

      {createError ? (
        <div className="signup-error" role="alert">
          {createError}
        </div>
      ) : null}

      <div className="onboarding-actions">
        {agentLocked && onContinue ? (
          <button type="button" className="btn primary primary-action" onClick={onContinue}>
            {t("onb.continueConnect")}
          </button>
        ) : (
          <button
            type="button"
            className="btn primary primary-action"
            disabled={!nameReady || creating}
            onClick={onCreate}
          >
            {creating ? t("ui.creating") : resolvedCreateLabel}
          </button>
        )}
      </div>
    </div>
  );
}
