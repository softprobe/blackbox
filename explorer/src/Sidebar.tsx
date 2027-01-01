import { useEffect, useId, useRef, useState } from "react";
import type { UserProfileView } from "./auth/userProfile";
import type { WorkspaceView } from "./auth/workspaceView";
import { SoftprobeMark, SoftprobeWordmark } from "./brand/SoftprobeWordmark";
import { openQa, twrightPage, twrightPages, type TwrightPage } from "./twrightRoute";
import { useT } from "./i18n";

export type ProductScreen =
  | "findings"
  | "sessions"
  | "sql"
  | "traces"
  | "twright"
  | "agents"
  | "policies"
  | "integrations"
  | "blackbox-mcp"
  | "members"
  | "settings";

type SidebarProps = {
  activeScreen: ProductScreen;
  onNavigate: (screen: ProductScreen) => void;
  findingsCount?: number;
  workspace?: WorkspaceView | null;
  userProfile?: UserProfileView | null;
  workspaces?: WorkspaceView[];
  onSelectWorkspace?: (workspaceId: string) => Promise<void>;
  canManageMembers?: boolean;
  twrightAvailable?: boolean;
};

export function Sidebar({
  activeScreen,
  onNavigate,
  findingsCount = 1,
  workspace,
  userProfile,
  workspaces = [],
  onSelectWorkspace,
  canManageMembers = true,
  twrightAvailable = false,
}: SidebarProps) {
  const t = useT();
  const current = activeScreen === "twright" ? twrightPage() : null;
  function qaTab(page: TwrightPage, path: string) {
    const label = twrightPages[page];
    return (
      <button type="button" className={`nav-item ${current === page ? "active" : ""}`}
        aria-label={label} data-label={label} aria-current={current === page ? "page" : undefined}
        onClick={() => {
          const repo = current && page !== "repositories" && page !== "connections"
            ? new URLSearchParams(window.location.search).get("repo") ?? "" : "";
          openQa(page, { repo });
        }}>
        <span className="nav-icon"><svg viewBox="0 0 20 20" aria-hidden="true"><path d={path} /></svg></span>
        <span>{label}</span>
      </button>
    );
  }
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem("softprobe.sidebar.collapsed.v1") === "1"; }
    catch { return false; }
  });
  const [workspacePopoverOpen, setWorkspacePopoverOpen] = useState(false);
  const [hasTwright, setHasTwright] = useState(false);
  useEffect(() => {
    if (twrightAvailable || !workspacePopoverOpen || !workspace || !userProfile || hasTwright) return;
    const controller = new AbortController();
    fetch("/qa/available", { signal: controller.signal, redirect: "error" })
      .then(response => { if (response.status === 204 && response.headers.get("X-Twright") === "available") setHasTwright(true); })
      .catch(() => {});
    return () => controller.abort();
  }, [workspacePopoverOpen, workspace, userProfile, hasTwright, twrightAvailable]);
  const [workspaceSwitching, setWorkspaceSwitching] = useState(false);
  const [workspaceSwitchError, setWorkspaceSwitchError] = useState<string | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const popoverId = `${useId()}-workspace-popover`;
  const triggerId = `${popoverId}-trigger`;
  const workspaceName = workspace?.name ?? t("nav.workspace");
  const workspaceInitials = workspace?.initials ?? "WS";
  const canSwitchWorkspace = Boolean(workspace?.id && onSelectWorkspace && workspaces.length > 1);

  useEffect(() => {
    const popover = popoverRef.current;
    if (!popover) return;
    const syncOpenState = () => setWorkspacePopoverOpen(popover.matches(":popover-open"));
    popover.addEventListener("toggle", syncOpenState);
    return () => popover.removeEventListener("toggle", syncOpenState);
  }, []);

  async function handleWorkspaceSelection(nextWorkspaceId: string) {
    if (!onSelectWorkspace || !workspace?.id || nextWorkspaceId === workspace.id || workspaceSwitching) return;
    setWorkspaceSwitchError(null);
    setWorkspaceSwitching(true);
    try {
      await onSelectWorkspace(nextWorkspaceId);
    } catch (error) {
      setWorkspaceSwitchError(error instanceof Error ? error.message : t("nav.switchWsError"));
    } finally {
      setWorkspaceSwitching(false);
    }
  }

  return (
    <aside id="product-sidebar" className={`sidebar${collapsed ? " is-collapsed" : ""}`} aria-label={t("nav.productAria")}>
      <div className="brand">
        <SoftprobeWordmark className="brand-logo-full" />
        <SoftprobeMark className="brand-logo-icon" />
        <button type="button" className="sidebar-toggle" aria-controls="product-sidebar"
          aria-expanded={!collapsed} aria-label={collapsed ? t("nav.expand") : t("nav.collapse")}
          title={collapsed ? t("nav.expand") : t("nav.collapse")} onClick={() => {
            const next = !collapsed;
            setCollapsed(next);
            try { localStorage.setItem("softprobe.sidebar.collapsed.v1", next ? "1" : "0"); } catch { /* optional preference */ }
          }}>
          <svg viewBox="0 0 14 14" aria-hidden="true"><path className="toggle-arrow" d="m9 3-4 4 4 4" /></svg>
        </button>
      </div>

      <nav className="nav">
        <div className="nav-label">{t("nav.group.inspect")}</div>

        <button
          type="button"
          className={`nav-item ${activeScreen === "findings" ? "active" : ""}`}
          aria-label={t("nav.findings")} data-label={t("nav.findings")} aria-current={activeScreen === "findings" ? "page" : undefined}
          onClick={() => onNavigate("findings")}
        >
          <span className="nav-icon">
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="m10 2.5 7.5 7.5-7.5 7.5L2.5 10 10 2.5Z" />
              <path d="M7.5 10h5" />
            </svg>
          </span>
          <span>{t("nav.findings")}</span>
          {findingsCount > 0 ? <span className="nav-count">{findingsCount}</span> : null}
        </button>

        <button
          type="button"
          className={`nav-item ${activeScreen === "sessions" ? "active" : ""}`}
          aria-label={t("nav.sessions")} data-label={t("nav.sessions")} aria-current={activeScreen === "sessions" ? "page" : undefined}
          onClick={() => onNavigate("sessions")}
        >
          <span className="nav-icon">
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M6 5h10M6 10h10M6 15h10" />
              <circle cx="3.5" cy="5" r=".7" />
              <circle cx="3.5" cy="10" r=".7" />
              <circle cx="3.5" cy="15" r=".7" />
            </svg>
          </span>
          <span>{t("nav.sessions")}</span>
        </button>

        <button
          type="button"
          className={`nav-item ${activeScreen === "sql" ? "active" : ""}`}
          aria-label={t("nav.sql")} data-label={t("nav.sql")} aria-current={activeScreen === "sql" ? "page" : undefined}
          onClick={() => onNavigate("sql")}
        >
          <span className="nav-icon">
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M4 4.5h12v11H4z" />
              <path d="M7 8 4.8 10 7 12M10 12h3.5" />
            </svg>
          </span>
          <span>{t("nav.sql")}</span>
        </button>

        <button
          type="button"
          className={`nav-item ${activeScreen === "traces" ? "active" : ""}`}
          aria-label={t("nav.traces")} data-label={t("nav.traces")} aria-current={activeScreen === "traces" ? "page" : undefined}
          onClick={() => onNavigate("traces")}
        >
          <span className="nav-icon">
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M3.5 5.5h6M6.5 10h8M9.5 14.5h7" />
              <circle cx="3.5" cy="5.5" r="1.2" />
              <circle cx="6.5" cy="10" r="1.2" />
              <circle cx="9.5" cy="14.5" r="1.2" />
            </svg>
          </span>
          <span>{t("nav.traces")}</span>
        </button>

        {twrightAvailable && <>
          <div className="nav-label manage-label">Twright</div>
          {qaTab("pulls", "M5 7v6M3 5a2 2 0 1 0 4 0 2 2 0 1 0-4 0M3 15a2 2 0 1 0 4 0 2 2 0 1 0-4 0M13 15a2 2 0 1 0 4 0 2 2 0 1 0-4 0M15 13V8q0-3-3-3h-2m2.5-2.5L10 5l2.5 2.5")}
          {qaTab("flows", "M2 6V4h6l2 2h8v10H2zM2 8h16")}
          {qaTab("runs", "M4 4h12v12H4zM8 7l5 3-5 3V7z")}
        </>}

        <div className="nav-label manage-label">{t("nav.group.manage")}</div>
        {twrightAvailable && <>
          {qaTab("repositories", "M5 2h11v15H5a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2ZM3 15q0-2 2-2h11M7 5v5")}
          {qaTab("connections", "M8 12l4-4m-1 6-2 2a3.5 3.5 0 0 1-5-5l2-2m8 2 2-2a3.5 3.5 0 0 0-5-5L9 6")}
        </>}

        <button
          type="button"
          className={`nav-item ${activeScreen === "agents" ? "active" : ""}`}
          aria-label={t("nav.agents")} data-label={t("nav.agents")} aria-current={activeScreen === "agents" ? "page" : undefined}
          onClick={() => onNavigate("agents")}
        >
          <span className="nav-icon">
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <circle cx="10" cy="7" r="3" />
              <path d="M4.5 17c.5-3 2.4-4.5 5.5-4.5s5 1.5 5.5 4.5" />
            </svg>
          </span>
          <span>{t("nav.agents")}</span>
        </button>

        <button
          type="button"
          className={`nav-item ${activeScreen === "policies" ? "active" : ""}`}
          aria-label={t("nav.policies")} data-label={t("nav.policies")} aria-current={activeScreen === "policies" ? "page" : undefined}
          onClick={() => onNavigate("policies")}
        >
          <span className="nav-icon">
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M5 2.5h7l3 3V17.5H5Z" />
              <path d="M12 2.5v3h3M8 9h4M8 12h4" />
            </svg>
          </span>
          <span>{t("nav.policies")}</span>
        </button>

        <button
          type="button"
          className={`nav-item ${activeScreen === "integrations" ? "active" : ""}`}
          aria-label={t("nav.integrations")} data-label={t("nav.integrations")} aria-current={activeScreen === "integrations" ? "page" : undefined}
          onClick={() => onNavigate("integrations")}
        >
          <span className="nav-icon">
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M7.5 6.5 5 4M12.5 6.5 15 4M10 6.5v5M7 11.5h6v2a3 3 0 0 1-6 0v-2ZM10 16.5V18" />
            </svg>
          </span>
          <span>{t("nav.integrations")}</span>
        </button>

        <button
          type="button"
          className={`nav-item ${activeScreen === "blackbox-mcp" ? "active" : ""}`}
          aria-label={t("nav.blackboxMcp")} data-label={t("nav.blackboxMcp")} aria-current={activeScreen === "blackbox-mcp" ? "page" : undefined}
          onClick={() => onNavigate("blackbox-mcp")}
        >
          <span className="nav-icon">
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M6.5 4.5h7M6.5 15.5h7M4.5 7v6M15.5 7v6M6.5 4.5a2 2 0 1 0-4 0 2 2 0 0 0 4 0ZM17.5 4.5a2 2 0 1 0-4 0 2 2 0 0 0 4 0ZM6.5 15.5a2 2 0 1 0-4 0 2 2 0 0 0 4 0ZM17.5 15.5a2 2 0 1 0-4 0 2 2 0 0 0 4 0Z" />
            </svg>
          </span>
          <span>{t("nav.blackboxMcp")}</span>
        </button>

        {canManageMembers ? (
          <button
            type="button"
            className={`nav-item ${activeScreen === "members" ? "active" : ""}`}
            aria-label={t("nav.members")} data-label={t("nav.members")} aria-current={activeScreen === "members" ? "page" : undefined}
            onClick={() => onNavigate("members")}
          >
            <span className="nav-icon">
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <circle cx="7" cy="6.5" r="2.5" />
                <path d="M2.5 16c.5-2.7 2-4 4.5-4s4 1.3 4.5 4" />
                <path d="M13 4.5a2.2 2.2 0 0 1 0 4.2M14 12c2 .2 3.2 1.4 3.5 4" />
              </svg>
            </span>
            <span>{t("nav.members")}</span>
          </button>
        ) : null}

        <button
          type="button"
          className={`nav-item ${activeScreen === "settings" ? "active" : ""}`}
          aria-label={t("nav.settings")} data-label={t("nav.settings")} aria-current={activeScreen === "settings" ? "page" : undefined}
          onClick={() => onNavigate("settings")}
        >
          <span className="nav-icon">
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M11.5 2.5h-3l-.4 1.6a5.5 5.5 0 0 0-1.3.8L4.9 4.3l-2.1 2.1 1.6 1.9c-.2.4-.4.8-.5 1.3L2.5 10v3l1.6.4c.1.5.3.9.5 1.3l-1.6 1.9 2.1 2.1 1.9-1.6c.4.2.8.4 1.3.5l.4 1.6h3l.4-1.6c.5-.1.9-.3 1.3-.5l1.9 1.6 2.1-2.1-1.6-1.9c.2-.4.4-.8.5-1.3l1.6-.4v-3l-1.6-.4a5.5 5.5 0 0 0-.5-1.3l1.6-1.9-2.1-2.1-1.9 1.6a5.5 5.5 0 0 0-1.3-.8L11.5 2.5Z" />
              <circle cx="10" cy="10" r="2.2" />
            </svg>
          </span>
          <span>{t("nav.settings")}</span>
        </button>
      </nav>

      <div className="sidebar-foot">
        <button
          id={triggerId}
          type="button"
          className={`workspace-trigger${workspacePopoverOpen ? " is-open" : ""}`}
          data-label={workspaceName}
          title={workspaceName}
          aria-label={t("nav.openWsMenu")}
          aria-controls={popoverId}
          aria-expanded={workspacePopoverOpen}
          aria-busy={workspaceSwitching}
          {...({ popovertarget: popoverId } as Record<string, string>)}
        >
          <span className="workspace-avatar" aria-hidden="true">{workspaceInitials}</span>
          <div className="workspace-name">{workspaceName}</div>
          <svg className="workspace-chevron" viewBox="0 0 16 16" aria-hidden="true">
            <path d="m4 6 4 4 4-4" />
          </svg>
        </button>
        <div
          ref={popoverRef}
          id={popoverId}
          className="workspace-popover"
          aria-labelledby={triggerId}
          aria-busy={workspaceSwitching}
          {...({ popover: "auto" } as Record<string, string>)}
        >
          {userProfile ? (
            <section className="workspace-popover-section" aria-label={t("nav.yourProfile")}>
              <h2 className="workspace-popover-heading">{t("nav.yourProfile")}</h2>
              <div className="workspace-popover-profile">
                <span className="workspace-popover-avatar" aria-hidden="true">{userProfile.initials}</span>
                <div className="workspace-popover-copy">
                  <strong>{userProfile.name}</strong>
                  {userProfile.email ? <span>{userProfile.email}</span> : null}
                </div>
              </div>
            </section>
          ) : null}

          {workspace ? (
            <section className="workspace-popover-section" aria-label={t("nav.currentWorkspace")}>
              <h2 className="workspace-popover-heading">{t("nav.currentWorkspace")}</h2>
              <div className="workspace-popover-profile">
                <span className="workspace-popover-avatar" aria-hidden="true">{workspace.initials}</span>
                <div className="workspace-popover-copy">
                  <strong>{workspace.name}</strong>
                  {workspace.role ? <span className="workspace-role">{workspace.role}</span> : null}
                </div>
              </div>
            </section>
          ) : null}

          {hasTwright && workspace && userProfile ? (
            <section className="workspace-popover-section">
              <a href="/qa/reviews" target="_blank" rel="noopener noreferrer">Twright · Pull requests ↗</a>
            </section>
          ) : null}

          {canSwitchWorkspace ? (
            <section className="workspace-popover-section" aria-label={t("nav.switchWorkspace")}>
              <h2 className="workspace-popover-heading">{t("nav.switchWorkspace")}</h2>
              <div className="workspace-options">
                {workspaces.map((item) => {
                  const isCurrent = item.id === workspace?.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className="workspace-option"
                      data-workspace-id={item.id}
                      aria-current={isCurrent ? "true" : undefined}
                      disabled={workspaceSwitching}
                      onClick={() => void handleWorkspaceSelection(item.id)}
                    >
                      <span className="workspace-option-avatar" aria-hidden="true">{item.initials}</span>
                      <span className="workspace-option-copy">
                        <strong>{item.name}</strong>
                        {item.role ? <span className="workspace-role">{item.role}</span> : null}
                      </span>
                      {isCurrent ? <span className="workspace-option-current">{t("nav.current")}</span> : null}
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}

          {workspaceSwitchError ? <div className="workspace-switch-error" role="alert">{workspaceSwitchError}</div> : null}
        </div>
      </div>
    </aside>
  );
}
