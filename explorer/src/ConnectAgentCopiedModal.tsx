import { AGENT_QA_OPENCODE_DOCS_URL } from "./connectAgentPrompt";

type ConnectAgentCopiedModalProps = {
  open: boolean;
  checking?: boolean;
  onClose: () => void;
  /** Primary: user finished OpenCode setup — run connection check. */
  onFinishedSetup: () => void;
};

/** Shown after Copy instructions / Copy install prompt. */
export function ConnectAgentCopiedModal({
  open,
  checking = false,
  onClose,
  onFinishedSetup,
}: ConnectAgentCopiedModalProps) {
  if (!open) return null;

  return (
    <>
      <div className="backdrop open" onClick={checking ? undefined : onClose} aria-hidden="true" />
      <div
        className="modal open"
        role="dialog"
        aria-modal="true"
        aria-labelledby="connectAgentCopiedTitle"
        style={{ maxWidth: 480 }}
      >
        <div className="modal-head">
          <h2 id="connectAgentCopiedTitle">Instructions copied</h2>
          <button
            type="button"
            className="icon-btn"
            style={{ marginLeft: "auto" }}
            aria-label="Close"
            disabled={checking}
            onClick={onClose}
          >
            ×
          </button>
        </div>
        <div className="modal-body">
          <p className="modal-intro" style={{ marginTop: 0 }}>
            Paste the prompt into an OpenCode chat and let the agent finish writing config.
          </p>
          <p className="modal-intro" style={{ marginBottom: 0 }}>
            When it finishes, restart OpenCode yourself, then come back here to continue.
          </p>
        </div>
        <div className="modal-foot" style={{ flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <a
            href={AGENT_QA_OPENCODE_DOCS_URL}
            target="_blank"
            rel="noreferrer"
            style={{ marginRight: "auto" }}
          >
            Having trouble?
          </a>
          <button type="button" className="btn" disabled={checking} onClick={onClose}>
            I&apos;ll come back later
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={checking}
            onClick={onFinishedSetup}
          >
            {checking ? "Checking…" : "I've finished setup"}
          </button>
        </div>
      </div>
    </>
  );
}
