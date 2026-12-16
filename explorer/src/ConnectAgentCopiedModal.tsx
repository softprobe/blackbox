import { AGENT_QA_OPENCODE_DOCS_URL } from "./connectAgentPrompt";
import { useT } from "./i18n";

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
  const t = useT();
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
          <h2 id="connectAgentCopiedTitle">{t("onb.copiedModalTitle")}</h2>
          <button
            type="button"
            className="icon-btn"
            style={{ marginLeft: "auto" }}
            aria-label={t("ui.close")}
            disabled={checking}
            onClick={onClose}
          >
            ×
          </button>
        </div>
        <div className="modal-body">
          <p className="modal-intro" style={{ marginTop: 0 }}>
            {t("onb.copiedModalP1")}
          </p>
          <p className="modal-intro" style={{ marginBottom: 0 }}>
            {t("onb.copiedModalP2")}
          </p>
        </div>
        <div className="modal-foot" style={{ flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <a
            href={AGENT_QA_OPENCODE_DOCS_URL}
            target="_blank"
            rel="noreferrer"
            style={{ marginRight: "auto" }}
          >
            {t("onb.havingTrouble")}
          </a>
          <button type="button" className="btn" disabled={checking} onClick={onClose}>
            {t("onb.comeBackLater")}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={checking}
            onClick={onFinishedSetup}
          >
            {checking ? t("onb.checking") : t("onb.finishedSetup")}
          </button>
        </div>
      </div>
    </>
  );
}
