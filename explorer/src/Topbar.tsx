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
  workspaceName = "Workspace",
  showResumeSetup = false,
  onResumeSetup,
}: TopbarProps) {
  return (
    <header className="product-topbar">
      <div className="crumb">
        {workspaceName} / <strong>{crumb}</strong>
      </div>
      <div className="top-actions">
        {showResumeSetup && onResumeSetup ? (
          <button type="button" className="btn primary small" onClick={onResumeSetup}>
            Resume setup
          </button>
        ) : null}

        {onSignOut ? (
          <button type="button" className="btn small ghost" title="Sign out" onClick={onSignOut}>
            Sign out
          </button>
        ) : null}
      </div>
    </header>
  );
}
