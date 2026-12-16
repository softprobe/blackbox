import { useState } from "react";
import {
  currentExplorerOrigin,
  getBlackboxMcpAgentInstruction,
  listBlackboxMcpAgentInstructions,
  type BlackboxMcpAgent,
} from "./blackboxAgentSetup";
import { useT } from "./i18n";

export type McpSetupCardProps = {
  idPrefix?: string;
  initialAgent?: BlackboxMcpAgent;
};

export function McpCopyIcon({ copied }: { copied: boolean }) {
  return (
    <svg
      className="onboarding-copy-icon"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {copied ? (
        <path d="M20 6 9 17l-5-5" />
      ) : (
        <>
          <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
        </>
      )}
    </svg>
  );
}

export function McpSetupCard({
  idPrefix = "mcp",
  initialAgent = "claude-code",
}: McpSetupCardProps) {
  const t = useT();
  const [activeAgent, setActiveAgent] = useState<BlackboxMcpAgent>(initialAgent);
  const [clientCopied, setClientCopied] = useState(false);
  const [signInCopied, setSignInCopied] = useState(false);

  const mcpUrl = `${currentExplorerOrigin()}/mcp`;
  const mcpAgents = listBlackboxMcpAgentInstructions(mcpUrl);
  const instruction = getBlackboxMcpAgentInstruction(activeAgent, mcpUrl);

  async function copyText(text: string, setCopied: (v: boolean) => void): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard access may be unavailable */
    }
  }

  return (
    <div className="onboarding-install">
      <section className="onboarding-quick-step">
        <h3>{t("mcp.step1Title")}</h3>
        <div className="onboarding-agent-tabs" role="tablist" aria-label={t("mcp.codingAgentAria")}>
          {mcpAgents.map((item) => {
            const selected = activeAgent === item.id;
            return (
              <button
                key={item.id}
                id={`${idPrefix}McpAgentTab-${item.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={`${idPrefix}McpAgentSetupPanel`}
                className={`onboarding-agent-tab${selected ? " active" : ""}`}
                onClick={() => {
                  setActiveAgent(item.id);
                  setClientCopied(false);
                  setSignInCopied(false);
                }}
              >
                {item.label}
              </button>
            );
          })}
        </div>
        <div
          id={`${idPrefix}McpAgentSetupPanel`}
          role="tabpanel"
          aria-labelledby={`${idPrefix}McpAgentTab-${instruction.id}`}
        >
          <div className="onboarding-install-head">
            <span>{instruction.setupTitle}</span>
            <button
              type="button"
              className={`onboarding-copy-btn${clientCopied ? " copied" : ""}`}
              onClick={() => void copyText(instruction.setup, setClientCopied)}
            >
              <McpCopyIcon copied={clientCopied} />
              {clientCopied ? t("ui.copied") : t("ui.copy")}
            </button>
          </div>
          <div className="onboarding-code">{instruction.setup}</div>
          <p>{instruction.setupDescription}</p>
        </div>
      </section>

      <section className="onboarding-quick-step">
        <h3>{t("mcp.step2Title")}</h3>
        <div className="onboarding-install-head">
          <span>{instruction.signInTitle}</span>
          <button
            type="button"
            className={`onboarding-copy-btn${signInCopied ? " copied" : ""}`}
            onClick={() => void copyText(instruction.signInCommand, setSignInCopied)}
          >
            <McpCopyIcon copied={signInCopied} />
            {signInCopied ? t("ui.copied") : t("ui.copy")}
          </button>
        </div>
        <div className="onboarding-code">{instruction.signInCommand}</div>
        <p>{instruction.signInDescription}</p>
        <p>
          {t("mcp.verifyHintBefore", { label: instruction.label })}<code>list_workspaces</code>
          {t("mcp.verifyHintMid")}<code>select_workspace</code>{t("mcp.verifyHintAfter")}
        </p>
      </section>
    </div>
  );
}
