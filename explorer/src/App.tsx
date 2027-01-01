import { currentExplorerPath } from "./blackboxAgentSetup";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { SessionDetailView } from "./SessionDetailView";
import { ProductSessionListView } from "./ProductSessionListView";
import { ProductSessionDetailView } from "./ProductSessionDetailView";
import { parseSpanNodeId, resolveSpanSelection } from "./e2eForest";
import {
  parseSessionViewMode,
  preferredSessionViewMode,
  type SessionViewMode,
} from "./sessionTrajectory";
import { coalesceHttpBodySpans, effectiveSpanType } from "./spanSemantics";
import {
  TracesView,
  type TracesRunSearchArgs,
} from "./TracesView";
import { SqlView } from "./SqlView";
import { TraceViewer } from "./TraceViewer";
import {
  appendAttributeToTraceQl,
  createTempoTagDiscovery,
  getTempoTrace,
  isTempoSpanReplay,
  searchTempoTraces,
  type TempoSearchSummary,
  type TempoTraceDetail,
} from "./tempoApi";
import {
  isArexReplaySpan,
  queryExplicitlyReferencesReplay,
  type ReplayTrafficFilter,
} from "./spUnifiedTrace";
import { CommandPalette } from "./CommandPalette";
import { SettingsView } from "./SettingsView";
import { Sidebar, type ProductScreen } from "./Sidebar";
import { Topbar } from "./Topbar";
import { FindingsView } from "./FindingsView";
import { AgentsView } from "./AgentsView";
import { PoliciesView } from "./PoliciesView";
import { IntegrationsView } from "./IntegrationsView";
import { BlackboxMcpView } from "./BlackboxMcpView";
import { MembersView } from "./MembersView";
import { ConnectAgentSetupView } from "./ConnectAgentSetupView";
import { SignupView } from "./SignupView";
import { TwrightWorkspace } from "./TwrightWorkspace";
import { useTwrightAvailability } from "./TwrightRuns";
import { currentTwrightUrl, twrightPage, twrightPages } from "./twrightRoute";
import { TwrightLink } from "./TwrightLink";
import { AuthCallbackView } from "./AuthCallbackView";
import { InviteRouteView } from "./InviteRouteView";
import { AuthCliView } from "./AuthCliView";
import { AuthMcpAuthorizeView } from "./AuthMcpAuthorizeView";
import { OnboardingView } from "./OnboardingView";
import {
  type FindingItem,
  type FindingStatus,
  type AgentRecord,
} from "./productData";
import { findingsRecordFromReviews } from "./findingMap";
import { foldChildSessions, splitTurns } from "./derive";
import {
  translate,
  useT,
  type T,
} from "./i18n";
import {
  ApiError,
  DEMO_DEFAULT_WORKSPACE_ID,
  applyRouteToSearchParams,
  defaultFilters,
  fetchPolicies,
  filtersFromSearchParams,
  filtersToSearchParams,
  getSpan,
  getSession,
  isDemoMode,
  listReviewFindings,
  loadConfig,
  routeFromSearchParams,
  searchSessions,
  disconnectAgentApi,
  writeExplorerUrl,
  type ExplorerConfig,
  type ExplorerRoute,
  type SpanSummary,
  type SpanDetail,
  type SearchFilters,
  type SessionDetail,
  type SessionSort,
  type SessionSummary,
  type TraceViewerMode,
} from "./api";
import {
  timeRangePartsFromValue,
  resolveTimeRangeSec,
  timeRangeValueFromParts,
  type SessionRangeKey,
  type TimeRangeValue,
} from "./sessionRange";
import {
  fetchServerAuthMode,
  getSession as getAuthSession,
  localAuthMode,
  onAuthSessionChange,
  signOut,
  supabaseConfigured,
} from "./auth/supabaseBrowser";
import {
  clearCachedAgentIngestionKey,
  deleteMyAccount,
  deleteWorkspace,
  listWorkspaces,
  loadSelectedWorkspaceId,
  persistSelectedWorkspaceId,
} from "./auth/workspaces";
import { toUserProfileView, type UserProfileView } from "./auth/userProfile";
import type { WorkspaceView } from "./auth/workspaceView";
import { applyThemeAttribute, loadStoredTheme, saveStoredTheme, type ExplorerTheme } from "./theme";
import {
  loadAgentsForWorkspace,
  preserveAgentCaptureOnUpdate,
  runGuardedAgentsLoad,
} from "./workspaceAgents";

/** Connected = at least one Agent with capture receiving. */
function hasConnectedAgent(agents: AgentRecord[]): boolean {
  return agents.some((a) => a.capture === "receiving");
}

async function loadFindingsForWorkspace(
  workspaceId: string,
  agents: AgentRecord[],
): Promise<Record<string, FindingItem>> {
  const names = new Map(agents.map((a) => [a.id, a.name]));
  const [active, dismissed, policies] = await Promise.all([
    listReviewFindings(undefined, { workspaceId }),
    listReviewFindings(undefined, { workspaceId, status: "dismissed" }),
    fetchPolicies(undefined, workspaceId).catch(() => []),
  ]);
  const record = findingsRecordFromReviews([...active, ...dismissed], names);
  const policyNames = new Map(policies.map((policy) => [policy.id, policy.name]));
  for (const finding of Object.values(record)) {
    finding.policy = policyNames.get(finding.policyId ?? "") || finding.policy;
  }
  return record;
}

/** Prefer an unfinished Agent when resuming setup at Connect (step 2). */
function pickUnconnectedAgent(agents: AgentRecord[]): AgentRecord | null {
  if (hasConnectedAgent(agents)) return null;
  return (
    agents.find((a) => a.capture === "setup-required") ??
    agents.find((a) => a.capture === "disconnected") ??
    agents[0] ??
    null
  );
}

type UiError = {
  kind: ApiError["kind"] | "unknown";
  title: string;
  detail?: string;
};

/** 把异常翻译成用户看得懂、且知道下一步该干什么的话。 */
/** 错误文案固定英文。
 *
 *  它是给开发者看的技术信息：要能直接搜索、直接贴进 issue 或发给后端，
 *  也要和「请求详情」里的 METHOD / path / status 原文保持同一种语言 ——
 *  半中半英的 "POST /v1/sessions/search · 504 网关超时" 两头不讨好。 */
const tErr: T = (key, vars) => translate("en", key, vars);

function toUiError(err: unknown): UiError {
  if (!(err instanceof ApiError)) {
    return { kind: "unknown", title: tErr("err.queryFailed"), detail: String(err) };
  }
  const where = `${err.method} ${err.path}`;
  switch (err.kind) {
    case "auth":
      return { kind: err.kind, title: tErr("err.auth"), detail: where };
    case "forbidden":
      return { kind: err.kind, title: tErr("err.forbidden"), detail: where };
    case "not-found":
      return { kind: err.kind, title: tErr("err.notFound"), detail: where };
    case "rate-limited":
      return { kind: err.kind, title: tErr("err.rateLimited"), detail: where };
    case "timeout":
      return { kind: err.kind, title: tErr("err.timeout"), detail: `${where} · ${tErr("err.timeoutHint")}` };
    case "network":
      // 浏览器不会告诉前端到底是 DNS、连接失败还是 CORS —— 不能假装能诊断
      return {
        kind: err.kind,
        title: tErr("err.network"),
        detail: tErr("err.networkDetail"),
      };
    default:
      return {
        kind: err.kind,
        title: tErr("err.server", { status: err.status ?? "error" }),
        detail: `${where} · ${err.message}`,
      };
  }
}

type ProductTab = Exclude<ProductScreen, "settings">;

function resolveEffectiveReplayTraffic(
  replay: ReplayTrafficFilter | undefined,
  tq: string | undefined,
): ReplayTrafficFilter {
  const base: ReplayTrafficFilter = replay ?? "recorded";
  if (base === "recorded" && tq && queryExplicitlyReferencesReplay(tq)) {
    return "all";
  }
  return base;
}

type Screen =
  | { kind: "tab"; tab: ProductTab; tq?: string; replay?: ReplayTrafficFilter }
  | { kind: "trace"; traceId: string; traceView: TraceViewerMode; tq?: string; replay?: ReplayTrafficFilter }
  | { kind: "session"; sessionId: string }
  | { kind: "product-session"; sessionId: string; findingId?: string; returnTo?: "findings" | "sessions" }
  | { kind: "settings" };

function productTabLabel(tab: ProductTab, t: (k: import("./i18n").TKey) => string): string {
  switch (tab) {
    case "findings": return t("nav.findings");
    case "sessions": return t("nav.sessions");
    case "sql": return t("nav.sql");
    case "traces": return t("nav.traces");
    case "twright": {
      const page = twrightPage() ?? "runs";
      return (page === "repositories" || page === "connections" ? "Manage" : "Twright") + " / " + twrightPages[page];
    }
    case "agents": return t("nav.agents");
    case "policies": return t("nav.policies");
    case "integrations": return t("nav.integrations");
    case "blackbox-mcp": return t("nav.blackboxMcp");
    case "members": return t("nav.members");
  }
}

/** 错误描述说人话：哪个资源、在什么条件下没找到；原始请求信息收进 disclosure。
    详情屏 404 的 id 由 errbox 里的 mono chip 渲染（descNotFoundPre/Post） */
function errorDescription(error: UiError): string {
  if (error.kind === "not-found") return tErr("err.descNotFoundGeneric");
  if (error.kind === "auth") return tErr("err.descAuth");
  if (error.kind === "forbidden") return tErr("err.descForbidden");
  if (error.kind === "network") return tErr("err.networkDetail");
  return tErr("err.descRetryable");
}

/** 全屏状态共用：图标描边参数 + 圆形徽章（错误态淡红 / 空态中性灰） */
const stateSvgProps = {
  width: 22,
  height: 22,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

/** 错误态图标：404 = 放大镜（中性色）；连接/权限 = 断连插头；其余 = 警示三角（淡红） */
function ErrIcon({ kind }: { kind: UiError["kind"] }) {
  const tone = kind === "not-found" ? "neutral" : "danger";
  return (
    <span className="state-badge" data-tone={tone}>
      {kind === "not-found" ? (
        <svg {...stateSvgProps}>
          <circle cx="11" cy="11" r="6.5" />
          <line x1="15.6" y1="15.6" x2="20" y2="20" />
          <line x1="8.5" y1="13.5" x2="13.5" y2="8.5" />
        </svg>
      ) : kind === "auth" || kind === "forbidden" || kind === "network" ? (
        <svg {...stateSvgProps}>
          <path d="M9 7V3.5" />
          <path d="M15 7V3.5" />
          <path d="M7 7h10v4a5 5 0 0 1-10 0Z" />
          <path d="M12 16v4.5" />
          <line x1="4" y1="4" x2="20" y2="20" />
        </svg>
      ) : (
        <svg {...stateSvgProps}>
          <path d="M12 4 21 20H3Z" />
          <line x1="12" y1="10" x2="12" y2="14" />
          <circle cx="12" cy="17" r="0.4" fill="currentColor" stroke="none" />
        </svg>
      )}
    </span>
  );
}

function screenFromRoute(route: ExplorerRoute): Screen {
  if (route.kind === "session") {
    return { kind: "session", sessionId: route.sessionId };
  }
  if (route.kind === "product-session") {
    return { kind: "product-session", sessionId: route.sessionId, findingId: route.findingId, returnTo: route.returnTo };
  }
  if (route.kind === "trace") {
    return {
      kind: "trace",
      traceId: route.traceId,
      traceView: route.traceView ?? "waterfall",
      tq: route.tq,
      replay: route.replay,
    };
  }
  if (route.kind === "settings") return { kind: "settings" };
  if (route.kind === "tab") {
    return { kind: "tab", tab: route.tab, tq: route.tq, replay: route.replay };
  }
  return { kind: "tab", tab: "sessions" };
}

function routeFromScreen(
  screen: Screen,
  spanId?: string,
  view?: SessionViewMode,
): ExplorerRoute {
  if (screen.kind === "session") {
    return { kind: "session", sessionId: screen.sessionId, spanId };
  }
  if (screen.kind === "product-session") {
    return {
      kind: "product-session",
      sessionId: screen.sessionId,
      stepId: spanId,
      findingId: screen.findingId,
      returnTo: screen.returnTo,
      view: view && view !== "trajectory" ? view : undefined,
    };
  }
  if (screen.kind === "trace") {
    return {
      kind: "trace",
      traceId: screen.traceId,
      spanId,
      traceView: screen.traceView !== "waterfall" ? screen.traceView : undefined,
      tq: screen.tq,
      replay: screen.replay && screen.replay !== "recorded" ? screen.replay : undefined,
    };
  }
  if (screen.kind === "settings") return { kind: "settings" };
  if (screen.kind === "tab") {
    return {
      kind: "tab",
      tab: screen.tab,
      tq: screen.tab === "traces" ? screen.tq : undefined,
      replay:
        screen.tab === "traces" && screen.replay && screen.replay !== "recorded"
          ? screen.replay
          : undefined,
    };
  }
  return { kind: "list" };
}

/** filters.status → 服务端 has_errors(openapi SessionSearchRequest)。
    降级路径(端点缺失走 404/405 兜底、或带 span 级条件走客户端
    聚合)不读 sort,传了也不改变那两条路的行为 */
function statusSort(f: SearchFilters): SessionSort | undefined {
  if (!f.status) return undefined;
  return {
    orderBy: "start_time",
    order: "desc",
    hasErrors: f.status === "errors",
  };
}

export function App() {
  const t = useT();
  const bootParams = useMemo(
    () => new URLSearchParams(window.location.search),
    [],
  );
  const bootRoute = useMemo(
    () => routeFromSearchParams(bootParams),
    [bootParams],
  );
  const authPath = window.location.pathname.replace(/\/+$/, "") || "/";
  const isAuthCallback = authPath === "/auth/callback";
  const isAuthCli = authPath === "/auth/cli";
  const isMcpAuthorize = authPath === "/oauth/authorize";
  const inviteRouteMatch = authPath.match(/^\/invite\/([A-Za-z0-9_-]{40,64})$/);
  const isInviteRoute = inviteRouteMatch !== null;
  const authEnabled = supabaseConfigured();
  const isTwright = !isAuthCallback && bootParams.get("twright") === "link";
  const isStandaloneAuth = isTwright || isAuthCallback || isAuthCli || isMcpAuthorize || isInviteRoute;
  const onAuthReady = useCallback(() => {
    // Reboot through the regular workspace resolver after the callback has
    // persisted the selected workspace.
    window.location.replace(currentExplorerPath());
  }, []);

  type Shell = "loading" | "signup" | "onboarding" | "product";
  // Always resolve session before product; missing/cleared session → signup.
  const [shell, setShell] = useState<Shell>("loading");
  const [workspace, setWorkspace] = useState<WorkspaceView | null>(null);
  const [availableWorkspaces, setAvailableWorkspaces] = useState<WorkspaceView[]>([]);
  const [userProfile, setUserProfile] = useState<UserProfileView | null>(null);
  const twrightAvailable = useTwrightAvailability(Boolean(workspace && userProfile && shell === "product"));
  const [signupInitial, setSignupInitial] = useState<"access" | "create" | "noWorkspace">("access");
  const [agents, setAgents] = useState<AgentRecord[]>([]);
  const [agentsLoadError, setAgentsLoadError] = useState<string | null>(null);
  const agentsLoadSeqRef = useRef(0);
  const agentsRef = useRef<AgentRecord[]>([]);
  agentsRef.current = agents;
  const agentsWorkspaceIdRef = useRef<string | null>(null);
  const activeWorkspaceIdRef = useRef<string | null>(null);
  activeWorkspaceIdRef.current = workspace?.id ?? null;

  const updateAgentsLocal = useCallback(
    (updater: React.SetStateAction<AgentRecord[]>) => {
      agentsLoadSeqRef.current += 1;
      setAgents((prev) => {
        const next = typeof updater === "function" ? updater(prev) : updater;
        agentsRef.current = next;
        return next;
      });
    },
    [],
  );

  const clearActiveWorkspace = useCallback(() => {
    agentsLoadSeqRef.current += 1;
    activeWorkspaceIdRef.current = null;
    agentsWorkspaceIdRef.current = null;
    setWorkspace(null);
  }, []);

  const refreshWorkspaceAgents = useCallback(async (explicitWorkspaceId?: string) => {
    const targetWorkspaceId = explicitWorkspaceId ?? activeWorkspaceIdRef.current;
    if (!targetWorkspaceId) return;
    await runGuardedAgentsLoad({
      workspaceId: targetWorkspaceId,
      seqRef: agentsLoadSeqRef,
      activeWorkspaceIdRef,
      agentsRef,
      agentsWorkspaceIdRef,
      loadFn: loadAgentsForWorkspace,
      onSuccess: (list) => {
        setAgents(list);
        setAgentsLoadError(null);
      },
      onError: (err) => {
        console.warn("Could not refresh agents:", err);
        setAgentsLoadError(err instanceof Error ? err.message : String(err));
      },
    });
  }, []);

  useEffect(() => {
    if (isStandaloneAuth) return;
    let cancelled = false;
    let activeUserId: string | null = null;
    let authGeneration = 0;

    async function enterWithSession(generation: number): Promise<void> {
      try {
        const workspaces = await listWorkspaces();
        if (cancelled || generation !== authGeneration) return;
        setAvailableWorkspaces(workspaces);
        if (workspaces.length === 0) {
          clearActiveWorkspace();
          setSignupInitial("create");
          setShell("signup");
          return;
        }
        const selectedId = await loadSelectedWorkspaceId();
        const selected =
          (selectedId ? workspaces.find((w) => w.id === selectedId) : undefined) ??
          (workspaces.length === 1 ? workspaces[0] : undefined);
        if (!selected) {
          if (cancelled || generation !== authGeneration) return;
          clearActiveWorkspace();
          setSignupInitial("access");
          setShell("signup");
          return;
        }
        if (selectedId !== selected.id) await persistSelectedWorkspaceId(selected.id);
        if (cancelled || generation !== authGeneration) return;
        setAgents([]);
        setAgentsLoadError(null);
        setWorkspace(selected);
        activeWorkspaceIdRef.current = selected.id;
        setShell("product");
      } catch {
        if (!cancelled && generation === authGeneration) {
          setAvailableWorkspaces([]);
          clearActiveWorkspace();
          setSignupInitial("access");
          setShell("signup");
        }
      }
    }

    function enterDemoProduct(): void {
      activeUserId = "demo-visitor";
      authGeneration += 1;
      setUserProfile(null);
      setAvailableWorkspaces([]);
      setWorkspace({
        id: DEMO_DEFAULT_WORKSPACE_ID,
        name: "Interactive Demo",
        status: "active",
        initials: "ID",
        role: "member",
      });
      activeWorkspaceIdRef.current = DEMO_DEFAULT_WORKSPACE_ID;
      agentsLoadSeqRef.current += 1;
      agentsWorkspaceIdRef.current = DEMO_DEFAULT_WORKSPACE_ID;
      agentsRef.current = [];
      setAgents([]);
      setAgentsLoadError(null);
      setShell("product");
    }

    function goSignedOut(): void {
      if (isDemoMode()) {
        enterDemoProduct();
        return;
      }
      activeUserId = null;
      authGeneration += 1;
      setUserProfile(null);
      setAvailableWorkspaces([]);
      clearActiveWorkspace();
      void persistSelectedWorkspaceId(null);
      setSignupInitial("access");
      setShell("signup");
    }

    if (localAuthMode()) {
      activeUserId = "local-user";
      const generation = ++authGeneration;
      void enterWithSession(generation);
      return;
    }

    if (!authEnabled) {
      // Check runtime auth config so prebuilt bundles without VITE_AUTH_MODE=local
      // still enter local mode automatically when served with AUTH_MODE=local.
      void fetchServerAuthMode().then((mode) => {
        if (cancelled) return;
        if (mode === "local") {
          activeUserId = "local-user";
          const generation = ++authGeneration;
          void enterWithSession(generation);
          return;
        }
        goSignedOut();
      });
      return;
    }

    (async () => {
      const session = await getAuthSession();
      if (cancelled) return;
      if (!session) {
        goSignedOut();
        return;
      }
      setUserProfile(toUserProfileView(session.user));
      activeUserId = session.user.id;
      const generation = ++authGeneration;
      await enterWithSession(generation);
    })();

    const unsubscribe = onAuthSessionChange((session) => {
      if (cancelled) return;
      if (!session) {
        goSignedOut();
        return;
      }
      setUserProfile(toUserProfileView(session.user));
      // TOKEN_REFRESHED events keep the same identity. Re-resolving the
      // workspace on every refresh resets product navigation and can eject a
      // user from the screen they are working in.
      if (session.user.id === activeUserId) return;
      activeUserId = session.user.id;
      const generation = ++authGeneration;
      void enterWithSession(generation);
    });

    const onStorage = (event: StorageEvent) => {
      // Supabase persists auth in localStorage; other tabs clearing it fire this.
      if (!event.key || !event.key.includes("auth-token")) return;
      if (event.newValue == null) goSignedOut();
    };
    window.addEventListener("storage", onStorage);

    // Same-tab clear (Application → Local Storage) does not emit `storage`; re-check on focus.
    const recheckSession = () => {
      void getAuthSession().then((session) => {
        if (cancelled) return;
        if (!session) {
          goSignedOut();
          return;
        }
        setUserProfile(toUserProfileView(session.user));
        if (session.user.id === activeUserId) return;
        activeUserId = session.user.id;
        const generation = ++authGeneration;
        void enterWithSession(generation);
      });
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") recheckSession();
    };
    window.addEventListener("focus", recheckSession);
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      cancelled = true;
      unsubscribe();
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("focus", recheckSession);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [authEnabled, isStandaloneAuth]);

  const [config] = useState<ExplorerConfig>(() => loadConfig());
  const [filters, setFilters] = useState<SearchFilters>(() => {
    return Object.keys(Object.fromEntries(bootParams)).length
      ? filtersFromSearchParams(bootParams)
      : defaultFilters();
  });
  const [items, setItems] = useState<SessionSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<UiError | null>(null);
  const [dense, setDense] = useState(() => localStorage.getItem("softprobe.explorer.dense.v1") === "1");
  const setDensePersist = (v: boolean) => {
    localStorage.setItem("softprobe.explorer.dense.v1", v ? "1" : "0");
    setDense(v);
  };
  const [cmdOpen, setCmdOpen] = useState(false);
  const [keysOpen, setKeysOpen] = useState(false);
  const [connectSetupOpen, setConnectSetupOpen] = useState(false);
  const [connectExistingAgent, setConnectExistingAgent] = useState<AgentRecord | null>(null);
  // Real findings from /api/ops/findings — never seed from INITIAL_FINDINGS.
  const [findings, setFindings] = useState<Record<string, FindingItem>>({});
  const [findingTabFilter, setFindingTabFilter] = useState<FindingStatus>("needs-review");
  const sessionListScroll = useRef(0);
  const [findingsLoading, setFindingsLoading] = useState(false);
  const [findingsLoadError, setFindingsLoadError] = useState<string | null>(null);
  const [theme, setTheme] = useState<ExplorerTheme>(() => loadStoredTheme());
  const setThemePersist = (v: ExplorerTheme) => {
    saveStoredTheme(v);
    setTheme(v);
  };
  // 请求序号管理整页加载（runSearch / openSession）。
  const loadSeq = useRef(0);
  /** openSession 的取消开关：goToList / 下一次 openSession 掐断在途加载 */
  const sessionAbort = useRef<AbortController | null>(null);
  // popstate 回调挂在 effect 里、依赖不含这两个 state，直接读会闭包捕获旧值
  const searchedRef = useRef(false);
  const loadingRef = useRef(false);
  /** loadMore 用的 filters 快照:游标只在这份条件下取来;筛选栏的编辑会
      立即改 filters 但不触发搜索,实时 filters 配旧游标会静默错数据 */
  const searchFiltersRef = useRef<SearchFilters | null>(null);

  // Discover Agents after opening the authenticated workspace.
  useEffect(() => {
    if (shell !== "product" || !workspace) return;
    const targetWorkspaceId = workspace.id;
    let cancelled = false;
    void runGuardedAgentsLoad({
      workspaceId: targetWorkspaceId,
      seqRef: agentsLoadSeqRef,
      activeWorkspaceIdRef,
      agentsRef,
      agentsWorkspaceIdRef,
      isCancelled: () => cancelled,
      loadFn: loadAgentsForWorkspace,
      onSuccess: (list) => {
        setAgents(list);
        setAgentsLoadError(null);
      },
      onError: (err) => {
        console.warn("Could not load agents from /api/agents:", err);
        setAgentsLoadError(err instanceof Error ? err.message : String(err));
      },
    });
    return () => {
      cancelled = true;
    };
  }, [shell, workspace]);

  // Load Findings from eval_findings once product + workspace are ready.
  useEffect(() => {
    if (shell !== "product" || !workspace) return;
    let cancelled = false;
    setFindingsLoading(true);
    void loadFindingsForWorkspace(workspace.id, agents)
      .then((record) => {
        if (cancelled) return;
        setFindings(record);
        setFindingsLoadError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        console.warn("Could not load findings from /api/ops/findings:", err);
        setFindingsLoadError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setFindingsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [shell, workspace, agents]);

  // 主题：null = 跟随系统，其余固定。layout effect:绘制前就把 data-theme
  // 同时挂在 <html> 与 .spd 上,刷新不会闪一帧旧主题
  useLayoutEffect(() => {
    applyThemeAttribute(theme);
  }, [theme]);

  // 全局快捷键：⌘K 命令面板、? 快捷键、esc 逐级关闭
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tagName = e.target instanceof HTMLElement ? e.target.tagName : "";
      const inField = /^(INPUT|TEXTAREA|SELECT)$/.test(tagName);
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdOpen((v) => !v);
      } else if (!inField && e.key === "?") {
        setKeysOpen(true);
      } else if (e.key === "Escape") {
        setKeysOpen(false);
        setCmdOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // 区分「还没查过」和「查了没结果」—— 两者该说的话完全不同
  const [searched, setSearched] = useState(false);
  // 结果被页数上限截断了 —— 必须显示出来，否则用户以为看到的是全部
  // 列表与详情的截断语义分开两个 state:共用时详情(openSession 写 false/
  // 半截 true)会覆盖列表搜索结果 —— 返回列表后「200+」变「200」、截断横幅
  // 按详情语义错乱显示
  const [listTruncated, setListTruncated] = useState(false);
  /** 服务端游标：非 null = 还有下一页可追加（降级路径没有游标，入口不出现） */
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  // 服务端 sessions/search 支持 has_errors；只有降级到客户端聚合时，
  // 状态筛选才只作用于已加载的行。之前这个限制被写成常驻标签，
  // 端点上线后就一直在说谎。
  const [, setServerSide] = useState(true);
  const [screen, setScreen] = useState<Screen>(() =>
    screenFromRoute(bootRoute),
  );
  const [session, setSession] = useState<SessionDetail | null>(null);
  const [sessionSpans, setSessionSpans] = useState<SpanDetail[]>([]);
  const [traceItems, setTraceItems] = useState<TempoSearchSummary[]>([]);
  const [traceDetail, setTraceDetail] = useState<TempoTraceDetail | null>(null);
  const [tracesLoading, setTracesLoading] = useState(false);
  const [tracesError, setTracesError] = useState<string | null>(null);
  const [knownTempoTags, setKnownTempoTags] = useState<string[]>([]);
  const [traceQuery, setTraceQuery] = useState<string>(() =>
    bootRoute.kind === "tab" && bootRoute.tab === "traces"
      ? bootRoute.tq || "{}"
      : bootRoute.kind === "trace"
        ? bootRoute.tq || "{}"
        : "{}",
  );
  const [traceReplayTraffic, setTraceReplayTraffic] = useState<ReplayTrafficFilter>(() =>
    bootRoute.kind === "tab" && bootRoute.tab === "traces"
      ? resolveEffectiveReplayTraffic(bootRoute.replay, bootRoute.tq)
      : bootRoute.kind === "trace"
        ? resolveEffectiveReplayTraffic(bootRoute.replay, bootRoute.tq)
        : "recorded",
  );
  const [traceTimeRange, setTraceTimeRange] = useState<TimeRangeValue>(() =>
    timeRangeValueFromParts(filters.range, filters.from, filters.to),
  );
  useEffect(() => {
    setTraceTimeRange(timeRangeValueFromParts(filters.range, filters.from, filters.to));
  }, [filters.range, filters.from, filters.to]);
  const [traceMinDuration, setTraceMinDuration] = useState<string>("");
  const tracesSearchedRef = useRef(false);
  const traceAbort = useRef<AbortController | null>(null);
  const tempoTagDiscoveryRef = useRef(createTempoTagDiscovery());
  useEffect(() => {
    setKnownTempoTags([]);
    tempoTagDiscoveryRef.current.dispose();
  }, [workspace?.id]);
  useEffect(() => {
    const discovery = tempoTagDiscoveryRef.current;
    return () => discovery.dispose();
  }, []);
  const [selectedSpanId, setSelectedSpanId] = useState<string | undefined>(
    () =>
      bootRoute.kind === "session" || bootRoute.kind === "trace"
        ? bootRoute.spanId
        : bootRoute.kind === "product-session"
          ? bootRoute.stepId
          : undefined,
  );
  const [productViewMode, setProductViewMode] = useState<SessionViewMode>(() =>
    bootRoute.kind === "product-session"
      ? parseSessionViewMode(bootRoute.view)
      : "trajectory",
  );
  /** When true, next URL sync is skipped (browser back/forward already set the URL). */
  const suppressUrlWrite = useRef(false);

  // 只同步筛选条件，不同步 screen。
  //
  // 之前依赖里带着 screen，而 openSession 为了消除点击假死会先 setScreen
  // 再取数 —— 这个 effect 抢在 await 之前跑了一次 replace，把「列表」那条
  // history entry 原地改写成了 session URL；随后正常的 pushState 又推一条
  // session URL。两条都是详情页，浏览器后退就再也回不到列表。
  //
  // 屏幕切换本来就由各 action 自己 push/replace，这里重复做一遍只会打架。
  useEffect(() => {
    if (isStandaloneAuth) return;
    if (suppressUrlWrite.current) {
      suppressUrlWrite.current = false;
      return;
    }
    writeExplorerUrl(
      filters,
      routeFromScreen(
        screenRef.current,
        selectedSpanIdRef.current,
        productViewModeRef.current,
      ),
      "replace",
    );
  }, [filters, isStandaloneAuth]);

  // effect 只依赖 filters，但写 URL 时仍需当前屏幕 —— 用 ref 读最新值，
  // 避免把 screen 放回依赖数组
  const screenRef = useRef(screen);
  const selectedSpanIdRef = useRef(selectedSpanId);
  const productViewModeRef = useRef(productViewMode);
  useEffect(() => {
    searchedRef.current = searched;
    loadingRef.current = loading;
  }, [searched, loading]);

  useEffect(() => {
    screenRef.current = screen;
    selectedSpanIdRef.current = selectedSpanId;
    productViewModeRef.current = productViewMode;
  }, [screen, selectedSpanId, productViewMode]);

  // Product Sessions has no free-text search box. Agent filtering is server-side
  // via `filters.agent` / `agent=` — never re-filter with leftover `query=`.
  const visibleItems = useMemo(() => {
    const status = filters.status || "all";
    if (status === "all") return items;
    return items.filter((s) =>
      status === "errors" ? s.error_count > 0 : s.error_count === 0,
    );
  }, [items, filters.status]);

  async function runSearch(nextFilters?: SearchFilters) {
    const f = nextFilters ?? filters;
    setLoading(true);
    setError(null);
    const seq = ++loadSeq.current;
    const stale = () => seq !== loadSeq.current;
    // 逐页结果只暂存，不逐页上屏 —— 客户端聚合要翻十几页，每页都渲染会让行数
    // 在眼皮底下一路跳（2 条→3 条→…），读起来像列表在乱闪。加载中显示骨架即可；
    // 这些部分结果只在失败时兜底，让「翻到一半 503」还能看到已经拿到的那些。
    let partialItems: SessionSummary[] = [];
    try {
      // status 映射成服务端 has_errors:只筛已加载页会把截断外的会话藏起来。
      // 降级路径(端点缺失/span 级条件)不读 sort,行为不变
      const result = await searchSessions(config, f, undefined, statusSort(f), (partial) => {
        if (stale()) return;
        partialItems = partial;
      });
      if (stale()) return;
      setItems(result.items);
      setSearched(true);
      setListTruncated(result.truncated);
      setServerSide(result.serverSide);
      setNextCursor(result.nextCursor);
      // 游标只在这份条件下取来 —— loadMore 必须用快照,不能配实时 filters
      searchFiltersRef.current = f;
      setScreen((prev) => (prev.kind === "tab" && prev.tab === "sessions" ? prev : prev));
      setSelectedSpanId(undefined);
    } catch (err) {
      if (stale()) return;
      // 已经翻到的那部分不该跟着报错一起丢掉
      if (partialItems.length > 0) {
        setItems(partialItems);
        setSearched(true);
      }
      setError(toUiError(err));
    } finally {
      // stale 请求返回时不能把在途新请求的加载态清掉
      if (!stale()) setLoading(false);
    }
  }

  /** 服务端游标翻页：把下一页追加到列表尾，按 session_id 去重。
      降级路径没有游标 —— 那时不会出现加载更多入口 */
  async function loadMore() {
    // 筛选栏编辑会立即改 filters 但不触发搜索;拿实时 filters 配上次搜索的
    // 游标,后端会把旧位置游标套进新过滤集 —— 静默错数据。用搜索时的快照
    const f = searchFiltersRef.current;
    if (!nextCursor || loading || !f) return;
    setLoading(true);
    setError(null);
    const seq = ++loadSeq.current;
    const stale = () => seq !== loadSeq.current;
    try {
      const result = await searchSessions(
        config,
        f,
        undefined,
        statusSort(f),
        undefined,
        nextCursor,
      );
      if (stale()) return;
      setItems((prev) => {
        const seen = new Set(prev.map((s) => s.session_id));
        const merged = [...prev, ...result.items.filter((s) => !seen.has(s.session_id))];
        // 父子会话可能被游标拆到两页：合并后重折一次。foldChildSessions
        // 幂等，已经折过的行不会重复计数
        return result.childOf ? foldChildSessions(merged, result.childOf) : merged;
      });
      setListTruncated(result.truncated);
      setNextCursor(result.nextCursor);
    } catch (err) {
      if (stale()) return;
      // 列表已有内容 —— 走 inlineError 横幅，不抹掉已加载的行
      setError(toUiError(err));
    } finally {
      if (!stale()) setLoading(false);
    }
  }

  async function runTraceSearch(
    args?: Partial<TracesRunSearchArgs>,
    opts?: { pushUrl?: boolean; urlMode?: "push" | "replace" },
  ) {
    const query = (args?.query ?? traceQuery).trim() || "{}";
    const activeReplayTraffic: ReplayTrafficFilter =
      args?.replayTraffic ?? traceReplayTraffic;
    const activeTimeRange = args?.timeRange ?? traceTimeRange;
    const minDur =
      args && "minDuration" in args
        ? args.minDuration?.trim() || undefined
        : traceMinDuration.trim() || undefined;
    const { startSec, endSec } = resolveTimeRangeSec(activeTimeRange);
    if (args?.timeRange) setTraceTimeRange(args.timeRange);
    if (args && "minDuration" in args) setTraceMinDuration(args.minDuration ?? "");
    if (args?.replayTraffic) setTraceReplayTraffic(args.replayTraffic);
    setTraceQuery(query);
    setTracesLoading(true);
    setTracesError(null);
    traceAbort.current?.abort();
    const ac = new AbortController();
    traceAbort.current = ac;
    const tagCacheKey =
      activeTimeRange.kind === "preset"
        ? activeTimeRange.key
        : `${activeTimeRange.from}..${activeTimeRange.to}`;
    void tempoTagDiscoveryRef.current.ensureLoaded(
      config,
      `${workspace?.id ?? config.baseUrl}:${tagCacheKey}`,
      { startSec, endSec },
      (tags) => setKnownTempoTags(tags),
    );
    if (
      opts?.pushUrl !== false &&
      screenRef.current.kind === "tab" &&
      screenRef.current.tab === "traces"
    ) {
      const replayParam = activeReplayTraffic !== "recorded" ? activeReplayTraffic : undefined;
      const nextScreen: Screen = {
        kind: "tab",
        tab: "traces",
        tq: query !== "{}" ? query : undefined,
        replay: replayParam,
      };
      setScreen(nextScreen);
      const nextFilters = {
        ...filters,
        ...timeRangePartsFromValue(activeTimeRange),
      };
      setFilters(nextFilters);
      writeExplorerUrl(
        nextFilters,
        {
          kind: "tab",
          tab: "traces",
          tq: query !== "{}" ? query : undefined,
          replay: replayParam,
        },
        opts?.urlMode ?? "replace",
      );
      suppressUrlWrite.current = true;
    }
    try {
      const results = await searchTempoTraces(
        config,
        {
          query,
          startSec,
          endSec,
          minDuration: minDur,
          maxDuration: args?.maxDuration,
          limit: 60,
          replayTraffic: activeReplayTraffic,
        },
        ac.signal,
      );
      if (ac.signal.aborted) return;
      setTraceItems(results);
      tracesSearchedRef.current = true;
    } catch (err) {
      if (ac.signal.aborted) return;
      if (err instanceof ApiError && err.kind === "aborted") return;
      setTracesError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!ac.signal.aborted) setTracesLoading(false);
    }
  }

  async function openTrace(
    traceId: string,
    opts?: {
      spanId?: string;
      traceView?: TraceViewerMode;
      tq?: string;
      replay?: ReplayTrafficFilter;
      pushUrl?: boolean;
    },
  ) {
    const view: TraceViewerMode = opts?.traceView ?? "waterfall";
    const activeTq = opts?.tq ?? traceQuery;
    const activeReplay = resolveEffectiveReplayTraffic(
      opts?.replay ?? traceReplayTraffic,
      activeTq,
    );
    const replayParam = activeReplay !== "recorded" ? activeReplay : undefined;
    setTraceQuery(activeTq);
    setTraceReplayTraffic(activeReplay);
    const nextScreen: Screen = {
      kind: "trace",
      traceId,
      traceView: view,
      tq: activeTq !== "{}" ? activeTq : undefined,
      replay: replayParam,
    };
    setScreen(nextScreen);
    setTraceDetail(null);
    setTracesError(null);
    setTracesLoading(true);
    setSelectedSpanId(opts?.spanId);
    if (opts?.pushUrl !== false) {
      writeExplorerUrl(
        filters,
        {
          kind: "trace",
          traceId,
          spanId: opts?.spanId,
          traceView: view !== "waterfall" ? view : undefined,
          tq: activeTq !== "{}" ? activeTq : undefined,
          replay: replayParam,
        },
        "push",
      );
      suppressUrlWrite.current = true;
    }
    traceAbort.current?.abort();
    const ac = new AbortController();
    traceAbort.current = ac;
    try {
      const detail = await getTempoTrace(config, traceId, ac.signal);
      if (ac.signal.aborted) return;
      setTraceDetail(detail);
      const defaultSpans =
        activeReplay === "recorded"
          ? detail.spans.filter((s) => !isTempoSpanReplay(s))
          : detail.spans;
      const chosenSpan =
        (opts?.spanId && defaultSpans.some((s) => s.spanId === opts.spanId)
          ? opts.spanId
          : defaultSpans[0]?.spanId) ?? undefined;
      setSelectedSpanId(chosenSpan);
    } catch (err) {
      if (ac.signal.aborted) return;
      if (err instanceof ApiError && err.kind === "aborted") return;
      setTracesError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!ac.signal.aborted) setTracesLoading(false);
    }
  }

  async function openSession(
    sessionId: string,
    opts?: { spanId?: string; pushUrl?: boolean; product?: boolean; findingId?: string; returnTo?: "findings" | "sessions"; filters?: SearchFilters; explicitView?: string | null },
  ) {
    // 先切屏再取数。等数据回来才切的话，点击后好几秒界面毫无反应，
    // 用户会以为没点上 —— 详情页自己会显示骨架。
    const product = opts?.product === true;
    const detailScreen: Screen = product
      ? { kind: "product-session", sessionId, findingId: opts?.findingId, returnTo: opts?.returnTo }
      : { kind: "session", sessionId };
    const activeFilters = opts?.filters ?? filters;
    const scroll = document.querySelector(".session-table-wrap .table-scroll");
    if (scroll) sessionListScroll.current = scroll.scrollTop;
    setScreen(
      detailScreen,
    );
    setSession(null);
    setSessionSpans([]);
    setLoading(true);
    setError(null);
    if (opts?.pushUrl !== false) {
      writeExplorerUrl(
        activeFilters,
        product
          ? {
              kind: "product-session",
              sessionId,
              stepId: opts?.spanId,
              findingId: opts?.findingId,
              returnTo: opts?.returnTo,
              view:
                productViewModeRef.current !== "trajectory"
                  ? productViewModeRef.current
                  : undefined,
            }
          : { kind: "session", sessionId, spanId: opts?.spanId },
        "push",
      );
      suppressUrlWrite.current = true;
    }
    // 上一次 openSession 的在途加载全部作废：序号 + AbortController 双保险
    sessionAbort.current?.abort();
    const ac = new AbortController();
    sessionAbort.current = ac;
    const seq = ++loadSeq.current;
    const stale = () => seq !== loadSeq.current;
    try {
      const detail = await getSession(config, sessionId, ac.signal);
      if (stale()) return;
      setSession(detail);

      const spans = detail.spans;
      if (stale()) return;
      setSessionSpans(spans);
      const coalesced = coalesceHttpBodySpans(spans);
      const replayKeys = new Set<string>();
      for (const s of coalesced.spans) {
        if (isArexReplaySpan(s, coalesced.details.get(s.span_id))) {
          replayKeys.add(`${s.trace_id}:${s.span_id}`);
          if (/^[0-9a-fA-F]{16}$/.test(s.span_id)) {
            replayKeys.add(`${s.trace_id}:${s.span_id.toLowerCase()}`);
          }
        }
      }
      const isHiddenReplayOrHelper = (s: SpanDetail): boolean => {
        if (replayKeys.has(`${s.trace_id}:${s.span_id}`)) return true;
        if (
          effectiveSpanType(s, coalesced.details.get(s.span_id)) === "http_body" &&
          s.parent_span_id
        ) {
          const trimmed = s.parent_span_id.trim();
          if (
            replayKeys.has(`${s.trace_id}:${trimmed}`) ||
            (/^[0-9a-fA-F]{16}$/.test(trimmed) &&
              replayKeys.has(`${s.trace_id}:${trimmed.toLowerCase()}`))
          ) {
            return true;
          }
        }
        return false;
      };
      const defaultVisibleSpans = coalesced.spans.filter((s) => !isHiddenReplayOrHelper(s));
      const initialSpans =
        defaultVisibleSpans.length > 0 ? defaultVisibleSpans : coalesced.spans;
      if (product && !opts?.explicitView) {
        const autoMode = preferredSessionViewMode(initialSpans);
        setProductViewMode(autoMode);
        productViewModeRef.current = autoMode;
      }
      selectPreferred(detail, defaultVisibleSpans, opts);
      setScreen(
        detailScreen,
      );
      setLoading(false);
    } catch (err) {
      if (stale()) return;
      // 主动取消是正常控制流（goToList / 下一次 openSession），不是错误
      if (err instanceof ApiError && err.kind === "aborted") return;
      setError(toUiError(err));
    } finally {
      // stale 请求(被 goToList / 下一次 openSession 取代)不能把在途
      // 新请求的加载态清掉;取消方的加载态由 goToList/popstate 自己清
      if (!stale()) setLoading(false);
    }
  }

  /** 打开 session 后的初始选中：URL 指定的 span > 顶层 turn 根 > 首个 generation。
   *  有子 turn 时 spans 里第一个 agent 可能是子 turn 的根(API 分页顺序
   *  不保证根在前)—— 落在子 agent 身上,打开会话上下文就错了 */
  function selectPreferred(
    detail: SessionDetail,
    spans: SpanSummary[],
    opts?: { spanId?: string; pushUrl?: boolean; product?: boolean; findingId?: string; returnTo?: "findings" | "sessions"; filters?: SearchFilters },
  ) {
    const requested = resolveSpanSelection(spans, opts?.spanId);
    const preferred =
      requested ||
      splitTurns(spans, new Map()).top[0] ||
      spans.find((o) => o.span_type === "agent") ||
      spans.find((o) => o.span_type === "generation") ||
      spans[0];
    const selectedId = requested && parseSpanNodeId(opts?.spanId) ? opts?.spanId : preferred?.span_id;
    setSelectedSpanId(selectedId);
    if (opts?.pushUrl !== false) {
      writeExplorerUrl(
        opts?.filters ?? filters,
        opts?.product
          ? {
              kind: "product-session",
              sessionId: detail.session_id,
              stepId: selectedId,
              findingId: opts.findingId,
              returnTo: opts.returnTo,
              view: productViewModeRef.current !== "trajectory"
                ? productViewModeRef.current
                : undefined,
            }
          : {
              kind: "session",
              sessionId: detail.session_id,
              spanId: preferred?.span_id,
            },
        "replace",
      );
      suppressUrlWrite.current = true;
    }
  }

  function openSettings() {
    setConnectSetupOpen(false);
    setConnectExistingAgent(null);
    setError(null);
    setSelectedSpanId(undefined);
    sessionAbort.current?.abort();
    loadSeq.current++;
    setLoading(false);
    setScreen({ kind: "settings" });
    writeExplorerUrl(filters, { kind: "settings" }, "push");
    suppressUrlWrite.current = true;
  }

  function goToTab(tab: ProductScreen, mode: "push" | "replace" = "push") {
    if (tab === "settings") {
      openSettings();
      return;
    }
    setConnectSetupOpen(false);
    setConnectExistingAgent(null);
    const activeTq = tab === "traces" && traceQuery !== "{}" ? traceQuery : undefined;
    const activeReplay =
      tab === "traces" && traceReplayTraffic !== "recorded"
        ? traceReplayTraffic
        : undefined;
    setScreen({ kind: "tab", tab, tq: activeTq, replay: activeReplay });
    setSelectedSpanId(undefined);
    setError(null);
    sessionAbort.current?.abort();
    traceAbort.current?.abort();
    loadSeq.current++;
    setLoading(false);
    setTracesLoading(false);
    writeExplorerUrl(
      filters,
      { kind: "tab", tab, tq: activeTq, replay: activeReplay },
      mode,
    );
    suppressUrlWrite.current = true;
    if (tab === "sessions" && !searched && !loading) void runSearch();
    if (tab === "traces" && !tracesSearchedRef.current) {
      void runTraceSearch(
        { query: traceQuery, replayTraffic: traceReplayTraffic },
        { pushUrl: false },
      );
    }
  }

  function selectSpan(spanId: string) {
    setSelectedSpanId(spanId);
    if (screen.kind === "product-session") {
      writeExplorerUrl(
        filters,
        {
          kind: "product-session",
          sessionId: screen.sessionId,
          stepId: spanId,
          findingId: screen.findingId,
          returnTo: screen.returnTo,
          view: productViewMode !== "trajectory" ? productViewMode : undefined,
        },
        "replace",
      );
      suppressUrlWrite.current = true;
    } else if (screen.kind === "session") {
      writeExplorerUrl(
        filters,
        { kind: "session", sessionId: screen.sessionId, spanId },
        "replace",
      );
      suppressUrlWrite.current = true;
    } else if (screen.kind === "trace") {
      writeExplorerUrl(
        filters,
        {
          kind: "trace",
          traceId: screen.traceId,
          spanId,
          traceView: screen.traceView !== "waterfall" ? screen.traceView : undefined,
          tq: screen.tq,
          replay: screen.replay,
        },
        "replace",
      );
      suppressUrlWrite.current = true;
    }
  }

  function setTraceViewerMode(mode: TraceViewerMode) {
    if (screen.kind !== "trace") return;
    const nextScreen: Screen = { ...screen, traceView: mode };
    setScreen(nextScreen);
    writeExplorerUrl(
      filters,
      {
        kind: "trace",
        traceId: screen.traceId,
        spanId: selectedSpanId,
        traceView: mode !== "waterfall" ? mode : undefined,
        tq: screen.tq,
        replay: screen.replay,
      },
      "replace",
    );
    suppressUrlWrite.current = true;
  }

  function setProductView(mode: SessionViewMode) {
    setProductViewMode(mode);
    if (screen.kind === "product-session") {
      writeExplorerUrl(
        filters,
        {
          kind: "product-session",
          sessionId: screen.sessionId,
          stepId: selectedSpanId,
          findingId: screen.findingId,
          returnTo: screen.returnTo,
          view: mode !== "trajectory" ? mode : undefined,
        },
        "replace",
      );
      suppressUrlWrite.current = true;
    }
  }

  // Deep-link / first sessions load — only after product shell + workspace are ready.
  // Running this on App mount (during signup) 403s with no membership and leaves a
  // sticky "token has no access to the tenant" error on the first product visit.
  const productBooted = useRef(false);
  useEffect(() => {
    if (shell !== "product" || !workspace) return;
    if (productBooted.current) return;
    productBooted.current = true;
    setError(null);
    if (bootRoute.kind === "session") {
      void openSession(bootRoute.sessionId, {
        spanId: bootRoute.spanId,
        pushUrl: false,
      });
    } else if (bootRoute.kind === "product-session") {
      setProductViewMode(parseSessionViewMode(bootRoute.view));
      void openSession(bootRoute.sessionId, {
        spanId: bootRoute.stepId,
        findingId: bootRoute.findingId,
        returnTo: bootRoute.returnTo,
        pushUrl: false,
        product: true,
        explicitView: bootRoute.view,
      });
    } else if (bootRoute.kind === "trace") {
      const initialTq = bootRoute.tq ?? "{}";
      const initialReplay = resolveEffectiveReplayTraffic(bootRoute.replay, initialTq);
      void openTrace(bootRoute.traceId, {
        spanId: bootRoute.spanId,
        traceView: bootRoute.traceView,
        tq: initialTq,
        replay: initialReplay,
        pushUrl: false,
      });
    } else if (bootRoute.kind === "tab" && bootRoute.tab === "traces") {
      const initialTq = bootRoute.tq || "{}";
      const initialReplay = resolveEffectiveReplayTraffic(bootRoute.replay, initialTq);
      setTraceQuery(initialTq);
      setTraceReplayTraffic(initialReplay);
      setScreen({
        kind: "tab",
        tab: "traces",
        tq: bootRoute.tq,
        replay: initialReplay !== "recorded" ? initialReplay : undefined,
      });
      void runTraceSearch(
        { query: initialTq, replayTraffic: initialReplay },
        { pushUrl: false },
      );
    } else if (bootRoute.kind === "list" || (bootRoute.kind === "tab" && bootRoute.tab === "sessions")) {
      void runSearch();
    } else if (bootRoute.kind === "tab") {
      setScreen({ kind: "tab", tab: bootRoute.tab });
    } else if (bootRoute.kind === "settings") {
      setScreen({ kind: "settings" });
    } else {
      void runSearch();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- boot once when product becomes ready
  }, [shell, workspace]);

  // Browser back/forward restores list ↔ session.
  useEffect(() => {
    function onPopState() {
      const restoredFilters = filtersFromSearchParams(new URLSearchParams(window.location.search));
      const currentSearch = searchFiltersRef.current;
      const searchChanged = !currentSearch || ["range", "from", "to", "agent", "status"].some((key) => currentSearch[key as keyof SearchFilters] !== restoredFilters[key as keyof SearchFilters]);
      setFilters(restoredFilters);
      const restoredTimeRange = timeRangeValueFromParts(
        restoredFilters.range,
        restoredFilters.from,
        restoredFilters.to,
      );
      setTraceTimeRange(restoredTimeRange);
      const route = routeFromSearchParams(
        new URLSearchParams(window.location.search),
      );
      suppressUrlWrite.current = true;
      if (route.kind === "session") {
        void openSession(route.sessionId, {
          spanId: route.spanId,
          filters: restoredFilters,
          pushUrl: false,
        });
      } else if (route.kind === "product-session") {
        setProductViewMode(parseSessionViewMode(route.view));
        void openSession(route.sessionId, {
          spanId: route.stepId,
          findingId: route.findingId,
          returnTo: route.returnTo,
          filters: restoredFilters,
          pushUrl: false,
          product: true,
          explicitView: route.view,
        });
      } else if (route.kind === "trace") {
        const nextTq = route.tq ?? "{}";
        const nextReplay = resolveEffectiveReplayTraffic(route.replay, nextTq);
        void openTrace(route.traceId, {
          spanId: route.spanId,
          traceView: route.traceView,
          tq: nextTq,
          replay: nextReplay,
          pushUrl: false,
        });
      } else if (route.kind === "settings") {
        setScreen({ kind: "settings" });
        setLoading(false);
      } else if (route.kind === "tab") {
        const restoredReplay =
          route.tab === "traces"
            ? resolveEffectiveReplayTraffic(route.replay, route.tq)
            : route.replay;
        setScreen({
          kind: "tab",
          tab: route.tab,
          tq: route.tq,
          replay: restoredReplay && restoredReplay !== "recorded" ? restoredReplay : undefined,
        });
        setSelectedSpanId(undefined);
        sessionAbort.current?.abort();
        traceAbort.current?.abort();
        loadSeq.current++;
        setLoading(false);
        setTracesLoading(false);
        if (route.tab === "sessions" && (searchChanged || !searchedRef.current)) void runSearch(restoredFilters);
        if (route.tab === "traces") {
          const nextTq = route.tq || "{}";
          const nextReplay = resolveEffectiveReplayTraffic(route.replay, nextTq);
          setTraceQuery(nextTq);
          setTraceReplayTraffic(nextReplay);
          void runTraceSearch(
            { query: nextTq, timeRange: restoredTimeRange, replayTraffic: nextReplay },
            { pushUrl: false },
          );
        }
      } else {
        setScreen({ kind: "tab", tab: "sessions" });
        setSelectedSpanId(undefined);
        sessionAbort.current?.abort();
        loadSeq.current++;
        setLoading(false);
        if (searchChanged || !searchedRef.current) void runSearch(restoredFilters);
      }
    }
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config, filters.range, filters.from, filters.to, filters.agent]);

  /** 错误态的「重试」：按当前屏重发对应请求 —— 各 action 开头会清掉 error，
      error → loading → 结果 的切换因此是干净的（404 重试仍是 404，所以
      错误态同时提供「返回列表」出口） */
  function retryLast() {
    if (screen.kind === "session") {
      void openSession(screen.sessionId, { spanId: selectedSpanId, pushUrl: false });
    } else if (screen.kind === "product-session") {
      void openSession(screen.sessionId, {
        spanId: selectedSpanId,
        pushUrl: false,
        product: true,
        findingId: screen.findingId,
        returnTo: screen.returnTo,
      });
    } else if (screen.kind === "trace") {
      void openTrace(screen.traceId, {
        spanId: selectedSpanId,
        traceView: screen.traceView,
        tq: screen.tq ?? "{}",
        replay: screen.replay ?? "recorded",
        pushUrl: false,
      });
    } else {
      void runSearch();
    }
  }

  const isSessionsScreen = screen.kind === "tab" && screen.tab === "sessions";

  const inlineError = error != null && isSessionsScreen && items.length > 0;

  const bareMain =
    (error != null && !inlineError) || (isSessionsScreen && items.length === 0 && !loading);

  const sessionLocked =
    (screen.kind === "session" || screen.kind === "product-session") &&
    session != null &&
    !error;

  const activeTab: ProductScreen =
    screen.kind === "settings"
      ? "settings"
      : screen.kind === "trace"
        ? "traces"
      : screen.kind === "product-session"
        ? screen.returnTo ?? "sessions"
      : screen.kind === "session"
        ? "sessions"
        : screen.kind === "tab"
          ? screen.tab
          : "sessions";

  const topbarCrumb =
    screen.kind === "session" || screen.kind === "product-session"
      ? `${screen.kind === "product-session" && screen.returnTo === "findings" ? t("nav.findings") : t("nav.sessions")} / ${screen.sessionId}`
      : screen.kind === "trace"
        ? `${t("nav.traces")} / ${screen.traceId.slice(0, 12)}…`
      : screen.kind === "tab" && screen.tab === "agents" && connectSetupOpen
        ? `${t("nav.agents")} / ${t("nav.connectAgent")}`
      : screen.kind === "tab"
        ? productTabLabel(screen.tab, t)
        : screen.kind === "settings"
          ? t("nav.settings")
          : t("nav.sessions");

  const listSummaryForDetail = useMemo(() => {
    if (screen.kind !== "product-session") return null;
    return items.find((s) => s.session_id === screen.sessionId) ?? null;
  }, [screen, items]);

  const needsReviewCount = Object.values(findings).filter((f) => f.status === "needs-review").length;

  function signOutFromExplorer() {
    void (async () => {
      setError(null);
      productBooted.current = false;
      await signOut();
      setUserProfile(null);
      clearActiveWorkspace();
      setAvailableWorkspaces([]);
      setSignupInitial("access");
      setShell("signup");
      window.history.replaceState({}, "", currentExplorerPath());
    })();
  }

  async function handleWorkspaceSelection(workspaceId: string) {
    if (!workspace || workspaceId === workspace.id) return;
    await persistSelectedWorkspaceId(workspaceId);
    window.location.replace(currentTwrightUrl() ?? currentExplorerPath());
  }

  return (
    <>
      {isTwright ? <TwrightLink /> : null}
      {isAuthCli ? <AuthCliView /> : null}
      {isMcpAuthorize ? <AuthMcpAuthorizeView /> : null}

      {isInviteRoute ? (
        <InviteRouteView token={inviteRouteMatch?.[1] ?? ""} onReady={onAuthReady} />
      ) : null}

      {isAuthCallback ? (
        <AuthCallbackView onReady={onAuthReady} />
      ) : null}

      {!isStandaloneAuth && shell === "loading" ? (
        <div className="signup-view" aria-label={t("top.loading")}>
          <main className="signup-shell">
            <section className="signup-card">
              <div className="signup-kicker">Softprobe</div>
              <h1>{t("top.loading")}</h1>
            </section>
          </main>
        </div>
      ) : null}

      {!isStandaloneAuth && shell === "signup" ? (
        <SignupView
          initialStage={signupInitial}
          onDeleteAccount={async () => {
            await deleteMyAccount();
            await signOut();
            window.location.replace(currentExplorerPath());
          }}
          onReady={(ws) => {
            setWorkspace(ws);
            activeWorkspaceIdRef.current = ws.id;
            setAvailableWorkspaces((current) =>
              current.some((item) => item.id === ws.id) ? current : [...current, ws],
            );
            agentsWorkspaceIdRef.current = ws.id;
            updateAgentsLocal([]);
            setAgentsLoadError(null);
            // Workspaces open directly into the product shell with their Default Ingestion Key.
            setShell("product");
          }}
        />
      ) : null}

      {!isStandaloneAuth && shell === "onboarding" && workspace ? (
        <OnboardingView
          workspace={workspace}
          existingAgent={pickUnconnectedAgent(agents)}
          onExit={() => setShell("product")}
          onComplete={(destination) => {
            setShell("product");
            goToTab(destination === "findings" ? "findings" : "agents", "replace");
          }}
          onAgentSaved={async (newAgent) => {
            updateAgentsLocal((prev) => {
              const idx = prev.findIndex((a) => a.id === newAgent.id);
              if (idx >= 0) {
                const next = [...prev];
                next[idx] = preserveAgentCaptureOnUpdate(prev[idx]!, newAgent);
                return next;
              }
              return [...prev, newAgent];
            });
          }}
        />
      ) : null}

      {!isStandaloneAuth && shell === "product" ? (
    <div className="product-shell">
      <Sidebar
        workspace={workspace}
        userProfile={userProfile}
        workspaces={availableWorkspaces}
        onSelectWorkspace={handleWorkspaceSelection}
        activeScreen={activeTab}
        twrightAvailable={twrightAvailable === true}
        onNavigate={(tab) => goToTab(tab, "push")}
        findingsCount={needsReviewCount}
        canManageMembers={workspace?.role === "owner" || workspace?.role === "admin"}
      />

      <div className="product-main">
        <Topbar
          crumb={topbarCrumb}
          workspaceName={workspace?.name}
          showResumeSetup={false}
          onResumeSetup={() => setShell("onboarding")}
          onSignOut={isDemoMode() ? undefined : signOutFromExplorer}
        />

        {screen.kind === "tab" && screen.tab === "twright" && workspace ? (
          <TwrightWorkspace key={workspace.id} workspace={workspace} available={twrightAvailable} />
        ) : null}

        {/* Tab 1: Findings */}
        {screen.kind === "tab" && screen.tab === "findings" ? (
          <FindingsView
            findings={findings}
            filter={findingTabFilter}
            onFilterChange={setFindingTabFilter}
            onFindingUpdated={(finding) => setFindings((prev) => ({ ...prev, [finding.id]: finding }))}
            loading={findingsLoading}
            loadError={findingsLoadError}
            onRetryLoad={() => {
              if (!workspace) return;
              setFindingsLoading(true);
              void loadFindingsForWorkspace(workspace.id, agents)
                .then((record) => {
                  setFindings(record);
                  setFindingsLoadError(null);
                })
                .catch((err) => {
                  setFindingsLoadError(err instanceof Error ? err.message : String(err));
                })
                .finally(() => setFindingsLoading(false));
            }}
            findingHref={(finding) => `?${applyRouteToSearchParams(filtersToSearchParams(filters), { kind: "product-session", sessionId: finding.session, findingId: finding.id, returnTo: "findings", stepId: finding.spanId ?? finding.steps.find((step) => step.spanId)?.spanId })}`}
            onOpenFinding={(finding) => void openSession(finding.session, { product: true, findingId: finding.id, returnTo: "findings", spanId: finding.spanId ?? finding.steps.find((step) => step.spanId)?.spanId })}
          />
        ) : null}

        {/* Tab 2: Agents (or full-page Connect setup from prototype) */}
        {screen.kind === "tab" && screen.tab === "agents" ? (
          connectSetupOpen ? (
            <ConnectAgentSetupView
              workspaceId={workspace?.id ?? ""}
              workspaceName={workspace?.name}
              existingAgent={connectExistingAgent}
              onCancel={() => {
                setConnectSetupOpen(false);
                setConnectExistingAgent(null);
              }}
              onOpenFindings={() => goToTab("findings", "push")}
              onAgentSaved={async (newAgent) => {
                updateAgentsLocal((prev) => {
                  const idx = prev.findIndex((a) => a.id === newAgent.id);
                  if (idx >= 0) {
                    const next = [...prev];
                    next[idx] = preserveAgentCaptureOnUpdate(prev[idx]!, newAgent);
                    return next;
                  }
                  return [...prev, newAgent];
                });
              }}
            />
          ) : (
            <AgentsView
              agents={agents}
              workspaceId={workspace?.id}
              loadError={agentsLoadError}
              onUpdateAgents={updateAgentsLocal}
              onRefreshAgents={refreshWorkspaceAgents}
              onConnectAgent={() => {
                setConnectExistingAgent(null);
                setConnectSetupOpen(true);
              }}
              onConnectExistingAgent={(agent) => {
                setConnectExistingAgent(agent);
                setConnectSetupOpen(true);
              }}
              onDisconnect={async (id) => {
                const { agent } = await disconnectAgentApi(id, workspace?.id);
                if (workspace?.id) clearCachedAgentIngestionKey(workspace.id, id);
                updateAgentsLocal((prev) => prev.map((a) => (a.id === id ? agent : a)));
              }}
              onViewAgentSessions={(agentName) => {
                const nextFilters = { ...filters, agent: agentName, query: "" };
                setFilters(nextFilters);
                goToTab("sessions", "push");
                void runSearch(nextFilters);
              }}
            />
          )
        ) : null}

        {/* Tab 3: Policies */}
        {screen.kind === "tab" && screen.tab === "policies" ? (
          <PoliciesView />
        ) : null}

        {/* Tab 4: Integrations */}
        {screen.kind === "tab" && screen.tab === "integrations" ? (
          <IntegrationsView workspaceId={workspace?.id ?? ""} />
        ) : null}

        {screen.kind === "tab" && screen.tab === "blackbox-mcp" ? (
          <BlackboxMcpView />
        ) : null}

        {screen.kind === "tab" && screen.tab === "members" && workspace ? (
          <MembersView workspace={workspace} onBack={() => goToTab("sessions", "push")} />
        ) : null}

        {/* Tab 5: Product Sessions list (prototype) */}
        {isSessionsScreen ? (
          <>
            {error && items.length === 0 ? (
              <div className="page">
                <div className="errbox" role="alert">
                  <ErrIcon kind={error.kind} />
                  <div className="errbox__t">{error.title}</div>
                  <p className="errbox__d">{errorDescription(error)}</p>
                  <div className="errbox__a">
                    {error.kind === "auth" ? (
                      <button className="btn btn--primary" onClick={signOutFromExplorer}>
                        {tErr("err.signInAgain")}
                      </button>
                    ) : error.kind === "forbidden" ? null : (
                      <button className="btn btn--primary" disabled={loading} onClick={retryLast}>
                        {tErr("err.retry")}
                      </button>
                    )}
                  </div>
                  {error.detail ? (
                    <details className="errbox__raw">
                      <summary>{tErr("err.details")}</summary>
                      <div className="mono">{error.detail}</div>
                    </details>
                  ) : null}
                </div>
              </div>
            ) : (
              <ProductSessionListView
                items={visibleItems}
                findings={findings}
                agents={agents}
                range={filters.range}
                from={filters.from}
                to={filters.to}
                agent={filters.agent}
                findingStates={filters.findingStates}
                onFindingStatesChange={(findingStates) => setFilters((prev) => ({ ...prev, findingStates }))}
                initialScrollTop={sessionListScroll.current}
                loading={loading}
                truncated={listTruncated}
                onOpen={(sessionId) => void openSession(sessionId, { product: true })}
                onRefresh={() => void runSearch()}
                onLoadMore={nextCursor ? loadMore : undefined}
                onRangeChange={(range: SessionRangeKey) => {
                  const next = { ...filters, range, from: "", to: "", query: "" };
                  setFilters(next);
                  void runSearch(next);
                }}
                onCustomRange={(from, to) => {
                  const next = { ...filters, range: "", from, to, query: "" };
                  setFilters(next);
                  void runSearch(next);
                }}
                onAgentChange={(agentName) => {
                  const next = { ...filters, agent: agentName, query: "" };
                  setFilters(next);
                  void runSearch(next);
                }}
              />
            )}
            {inlineError && error ? (
              <div className="errbar" role="alert" style={{ margin: "0 26px 16px" }}>
                <span className="errbar__t">{error.title}</span>
                <span className="errbar__d">{tErr("err.keptResults", { n: items.length })}</span>
                <button className="btn btn--sm" onClick={retryLast}>{tErr("err.retry")}</button>
                <button className="btn btn--sm btn--ghost" onClick={() => setError(null)}>
                  {tErr("err.dismiss")}
                </button>
              </div>
            ) : null}
          </>
        ) : null}

        {screen.kind === "tab" && screen.tab === "sql" ? <SqlView /> : null}

        {screen.kind === "tab" && screen.tab === "traces" ? (
          <TracesView
            items={traceItems}
            agents={agents}
            knownTags={knownTempoTags}
            initialQuery={traceQuery}
            timeRange={traceTimeRange}
            minDuration={traceMinDuration}
            replayTraffic={traceReplayTraffic}
            onTimeRangeChange={setTraceTimeRange}
            onMinDurationChange={setTraceMinDuration}
            onReplayTrafficChange={setTraceReplayTraffic}
            loading={tracesLoading}
            error={tracesError}
            onRunSearch={(args) => void runTraceSearch(args, { pushUrl: true, urlMode: "replace" })}
            onOpenTrace={(traceId, activeQuery, matchedSpanId) =>
              void openTrace(traceId, {
                spanId: matchedSpanId,
                tq: activeQuery,
                replay: traceReplayTraffic,
                pushUrl: true,
              })
            }
            onOpenSession={(sessionId) => void openSession(sessionId, { product: true })}
          />
        ) : null}

        {screen.kind === "trace" ? (
          <div className="trace-viewer-frame">
            {tracesError && !traceDetail ? (
              <div className="page">
                <button
                  type="button"
                  className="btn"
                  onClick={() => goToTab("traces", "push")}
                >
                  {tErr("trc.backTraces")}
                </button>
                <div className="errbox" role="alert" style={{ marginTop: 16 }}>
                  <ErrIcon kind="unknown" />
                  <div className="errbox__t">{tErr("trc.loadFailed")}</div>
                  <p className="errbox__d">{tracesError}</p>
                  <div className="errbox__a">
                    <button
                      type="button"
                      className="btn btn--primary"
                      disabled={tracesLoading}
                      onClick={() =>
                        void openTrace(screen.traceId, {
                          spanId: selectedSpanId,
                          traceView: screen.traceView,
                          tq: screen.tq ?? "{}",
                          replay: screen.replay ?? "recorded",
                          pushUrl: false,
                        })
                      }
                    >
                      {tErr("err.retry")}
                    </button>
                  </div>
                </div>
              </div>
            ) : !traceDetail ? (
              <div className="page">
                <div className="empty-state">
                  <b>{tErr("trc.loadingTitle")}</b>
                  <span>{tErr("trc.loadingSub")}</span>
                </div>
              </div>
            ) : (
              <TraceViewer
                key={traceDetail.traceId}
                trace={traceDetail}
                selectedSpanId={selectedSpanId}
                viewMode={screen.traceView}
                defaultShowReplaySpans={
                  resolveEffectiveReplayTraffic(
                    screen.replay ?? "recorded",
                    screen.tq ?? "{}",
                  ) !== "recorded"
                }
                onSelectSpan={(spanId) => selectSpan(spanId)}
                onViewModeChange={setTraceViewerMode}
                onBack={() => goToTab("traces", "push")}
                onOpenSession={(sessionId) => void openSession(sessionId, { product: true })}
                onFilterInTraceQl={(key, value, scope) => {
                  const baseTq = screen.kind === "trace" ? (screen.tq ?? traceQuery) : traceQuery;
                  const nextQuery = appendAttributeToTraceQl(baseTq, key, value, scope);
                  const nextReplay: ReplayTrafficFilter =
                    traceReplayTraffic === "recorded" && queryExplicitlyReferencesReplay(nextQuery)
                      ? "all"
                      : traceReplayTraffic;
                  const replayParam = nextReplay !== "recorded" ? nextReplay : undefined;
                  setTraceQuery(nextQuery);
                  setTraceReplayTraffic(nextReplay);
                  setScreen({ kind: "tab", tab: "traces", tq: nextQuery, replay: replayParam });
                  writeExplorerUrl(
                    filters,
                    { kind: "tab", tab: "traces", tq: nextQuery, replay: replayParam },
                    "push",
                  );
                  suppressUrlWrite.current = true;
                  void runTraceSearch(
                    { query: nextQuery, replayTraffic: nextReplay },
                    { pushUrl: false },
                  );
                }}
              />
            )}
          </div>
        ) : null}

        {/* Product Session Detail (prototype explorer) */}
        {screen.kind === "product-session" ? (
          <div className="product-session-frame">
            {error && !session ? (
              <div className="page">
                <button type="button" className="btn" onClick={() => goToTab(screen.returnTo ?? "sessions", "push")}>
                  {tErr("ui.back")}
                </button>
                <div className="errbox" role="alert" style={{ marginTop: 16 }}>
                  <ErrIcon kind={error.kind} />
                  <div className="errbox__t">{error.title}</div>
                  <p className="errbox__d">{errorDescription(error)}</p>
                  <div className="errbox__a">
                    <button className="btn btn--primary" disabled={loading} onClick={retryLast}>
                      {tErr("err.retry")}
                    </button>
                  </div>
                </div>
              </div>
            ) : !session ? (
              <div className="page">
                <div className="empty-state">
                  <b>{tErr("psd.loadingTitle")}</b>
                  <span>
                    {tErr("psd.loadingSub")}
                  </span>
                </div>
              </div>
            ) : (
              <ProductSessionDetailView
                canInvestigate={twrightAvailable === true && (workspace?.role === "admin" || workspace?.role === "owner")}
                key={session.session_id}
                session={session}
                listSummary={listSummaryForDetail}
                spans={sessionSpans}
                findings={findings}
                selectedFindingId={screen.findingId}
                onSelectFinding={(findingId) => {
                  const next = { ...screen, findingId };
                  setScreen(next);
                  setSelectedSpanId(undefined);
                  writeExplorerUrl(filters, routeFromScreen(next, undefined, productViewMode), "replace");
                }}
                onFindingUpdated={(finding) => setFindings((prev) => ({ ...prev, [finding.id]: finding }))}
                selectedStepId={selectedSpanId}
                viewMode={productViewMode}
                config={config}
                workspaceId={workspace?.id ?? ""}
                onSelectStep={(id) => void selectSpan(id)}
                onViewModeChange={setProductView}
                onBack={() => goToTab(screen.returnTo ?? "sessions", "push")}
                onFindingPublished={(item) => {
                  setFindings((prev) => ({ ...prev, [item.id]: item }));
                }}
              />
            )}
          </div>
        ) : null}

        {/* Session Detail Screen (debug / Findings “Open Live Session”) */}
        {screen.kind === "session" ? (
          <div style={{ display: "flex", flexDirection: "column", height: "calc(100vh - 52px)", overflow: "hidden" }}>
            {(!session || error) ? (
              <div
                style={{
                  height: 48,
                  padding: "0 24px",
                  borderBottom: "1px solid var(--border-soft)",
                  background: "rgba(244,241,234,.9)",
                  display: "flex",
                  alignItems: "center",
                  flexShrink: 0,
                }}
              >
                <button
                  type="button"
                  className="btn small"
                  onClick={() => goToTab("sessions", "push")}
                >
                  {tErr("mem.backToSessions")}
                </button>
                <span className="mono" style={{ marginLeft: 16, fontWeight: 600, fontSize: 13 }}>
                  {screen.sessionId}
                </span>
              </div>
            ) : null}

            <div className={`panel app-main${sessionLocked ? " app-main--session" : ""}${bareMain ? " app-main--bare" : ""}`} style={{ flex: 1, minHeight: 0 }}>
              {error ? (
                <div className="errbox" role="alert">
                  <ErrIcon kind={error.kind} />
                  <div className="errbox__t">{error.title}</div>
                  <p className="errbox__d">{errorDescription(error)}</p>
                  <div className="errbox__a">
                    <button className="btn btn--primary" disabled={loading} onClick={retryLast}>
                      {tErr("err.retry")}
                    </button>
                  </div>
                </div>
              ) : !session ? (
                <div className="detail-skel" aria-busy="true" aria-label={t("skel.session")}>
                  <div className="skel skel--text" style={{ width: "34%", height: 20 }} />
                  <div className="skel skel--text" style={{ width: "62%" }} />
                  <div className="sl__skel">
                    {Array.from({ length: 10 }, (_, i) => (
                      <div key={i} className="skel-row">
                        <span className="skel skel--text" style={{ width: "26%" }} />
                        <span className="skel skel--text" style={{ width: "44%" }} />
                        <span className="skel skel--text" style={{ width: "9%" }} />
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="session-detail">
                  {sessionSpans.length === 0 ? (
                    <p className="muted">{t("sd.noObs")}</p>
                  ) : (
                    <SessionDetailView
                      key={session.session_id}
                      config={config}
                      session={session}
                      spans={sessionSpans}
                                  selectedSpanId={selectedSpanId}
                      onSelect={(id) => void selectSpan(id)}
                      onBack={() => goToTab("sessions", "push")}
                      onOpenSettings={openSettings}
                      onSavedScore={async (s) => {
                        setSession((prev) =>
                          prev
                            ? {
                                ...prev,
                                scores: [
                                  ...(prev.scores ?? []).filter(
                                    (x) => x.score_id !== s.score_id,
                                  ),
                                  s,
                                ],
                              }
                            : prev,
                        );
                        const spanId = s.span_id;
                        if (!spanId) return;
                        try {
                          const fresh = await getSpan(
                            config,
                            spanId,
                            session.from,
                            session.to,
                          );
                          const fromGet = fresh.scores ?? [];
                          setSession((prev) => {
                            if (!prev) return prev;
                            const others = (prev.scores ?? []).filter(
                              (x) => x.span_id !== spanId,
                            );
                            const seen = new Set(fromGet.map((x) => x.score_id));
                            const merged = [
                              ...others,
                              ...fromGet,
                              ...(seen.has(s.score_id) ? [] : [s]),
                            ];
                            return { ...prev, scores: merged };
                          });
                        } catch (err) {
                          throw err;
                        }
                      }}
                    />
                  )}
                </div>
              )}
            </div>
          </div>
        ) : null}

        {/* Settings Screen */}
        {screen.kind === "settings" ? (
          <div className="page">
            <SettingsView
              theme={theme}
              onThemeChange={setThemePersist}
              dense={dense}
              onDenseChange={setDensePersist}
              onShowShortcuts={() => setKeysOpen(true)}
              onBack={() => goToTab("sessions", "push")}
              workspace={workspace}
              onDeleteWorkspace={async () => {
                if (!workspace) throw new Error("No workspace is selected");
                await deleteWorkspace(workspace.id);
                window.location.replace(currentExplorerPath());
              }}
              onDeleteAccount={async () => {
                await deleteMyAccount();
                await signOut();
                window.location.replace(currentExplorerPath());
              }}
            />
          </div>
        ) : null}
      </div>

      <CommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        items={items}
        onOpenSession={(sessionId) => void openSession(sessionId, { product: true })}
        onOpenTrace={(traceId) => void openTrace(traceId, { pushUrl: true })}
        onNavigateTraces={() => goToTab("traces", "push")}
        onToggleTheme={() => setThemePersist(theme === "dark" ? "light" : "dark")}
        onShowShortcuts={() => setKeysOpen(true)}
      />

      {keysOpen ? (
        <div className="cmdk__scrim" onMouseDown={() => setKeysOpen(false)}>
          <div
            className="keys"
            role="dialog"
            aria-modal="true"
            aria-label={t("keys.title")}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <h2 className="keys__t">{t("keys.title")}</h2>
            <dl className="keys__grid">
              <dt><kbd>⌘K</kbd></dt><dd>{t("keys.cmdk")}</dd>
              <dt><kbd>j</kbd> <kbd>k</kbd></dt><dd>{t("keys.move")}</dd>
              <dt><kbd>g</kbd> <kbd>G</kbd></dt><dd>{t("keys.homeEnd")}</dd>
              <dt><kbd>⏎</kbd></dt><dd>{t("keys.open")}</dd>
              <dt><kbd>?</kbd></dt><dd>{t("keys.this")}</dd>
              <dt><kbd>esc</kbd></dt><dd>{t("keys.esc")}</dd>
            </dl>
          </div>
        </div>
      ) : null}
    </div>
      ) : null}
    </>
  );
}
