import {
  AGENT_SETUP_ENVIRONMENTS,
  environmentLabel,
} from "./agentSetupShared";
import {
  BLACKBOX_FRAMEWORKS,
  blackboxFrameworkLabel,
  type BlackboxFramework,
} from "./blackboxAgentSetup";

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
  title = "Create your first Agent",
  lead = "Create a Blackbox Agent for your app. Choose whether it uses an AI framework.",
  createLabel = "Create Blackbox Agent",
}: CreateAgentStepProps) {
  return (
    <div className="onboarding-stage">
      <div className="onboarding-kicker">
        Step {stepIndex} of {stepTotal}
        {workspaceName ? ` · ${workspaceName}` : ""}
      </div>
      <h1>{title}</h1>
      <p className="onboarding-lead">{lead}</p>

      <div className="onboarding-fields">
        <div>
          <label className="signup-label" htmlFor={`${idPrefix}AgentName`}>
            Agent name
          </label>
          <input
            id={`${idPrefix}AgentName`}
            className="signup-input"
            value={agentName}
            placeholder="e.g. support-refund-agent"
            disabled={agentLocked}
            onChange={(e) => onAgentNameChange(e.target.value)}
          />
        </div>
        <div>
          <label className="signup-label" htmlFor={`${idPrefix}Environment`}>
            Environment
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
        <span>App integration</span>
        <small>Choose the app's framework.</small>
      </div>
      <div className="onboarding-frameworks" role="radiogroup" aria-label="Agent framework">
        {BLACKBOX_FRAMEWORKS.map((choice) => (
          <button
            key={choice}
            type="button"
            role="radio"
            aria-checked={framework === choice}
            className={`onboarding-framework${framework === choice ? " active" : ""}`}
            disabled={agentLocked}
            onClick={() => onFrameworkChange(choice)}
          >
            <b>{blackboxFrameworkLabel(choice)}</b>
            <small>
              {choice === "web"
                ? "Browser + backend HTTP"
                : choice === "mobile-e2e"
                  ? "iOS & Android zero-SDK host capture"
                  : choice === "mobile-otel"
                    ? "React Native, Android & Swift OTel"
                    : "Browser + backend + LLM/tool spans"}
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
            Continue to Connect
          </button>
        ) : (
          <button
            type="button"
            className="btn primary primary-action"
            disabled={!nameReady || creating}
            onClick={onCreate}
          >
            {creating ? "Creating…" : createLabel}
          </button>
        )}
      </div>
    </div>
  );
}
