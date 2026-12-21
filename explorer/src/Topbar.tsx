import { useT } from "./i18n";

type TopbarProps = {
  crumb: string;
  onSignOut?: () => void;
  workspaceName?: string;
  showResumeSetup?: boolean;
  onResumeSetup?: () => void;
};

export function Topbar({
  crumb,
  onSignOut,
  workspaceName,
  showResumeSetup = false,
  onResumeSetup,
}: TopbarProps) {
  const t = useT();
  const displayWorkspace = workspaceName || t("nav.workspace");

  return (
    <header className="product-topbar">
      <div className="crumb">
        {displayWorkspace} / <strong>{crumb}</strong>
      </div>
      <div className="top-actions">
        {showResumeSetup && onResumeSetup ? (
          <button type="button" className="btn primary small" onClick={onResumeSetup}>
            {t("top.resumeSetup")}
          </button>
        ) : null}

        {onSignOut ? (
          <button
            type="button"
            className="btn small ghost"
            title={t("top.signOut")}
            onClick={onSignOut}
          >
            {t("top.signOut")}
          </button>
        ) : null}
      </div>
    </header>
  );
}
