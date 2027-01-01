import { twrightPage } from "./twrightRoute";
import { childSessionsByTrace, classifyErrors, foldChildSessions } from "./derive";
import type { FixBrief, JudgeFinding, PolicyRecord, PolicySource, StructuredPolicyRule as PolicyRule } from "./eval";
import type { AgentRecord } from "./productData";
import { workerAuthBearer } from "./auth/workspaces";
import {
  DEFAULT_SESSION_RANGE,
  isSessionRangeKey,
  resolveBoundedTimeWindow,
  resolveWindow,
} from "./sessionRange";
import { parseSqlQueryResult, type SqlQueryResult } from "./sqlQuery";
import { validateRawSessionId } from "./payloadNormalizer";
import {
  parseReplayTrafficFilter,
  resolveTraceEffectiveParents,
  type ReplayTrafficFilter,
} from "./spUnifiedTrace";

function assertValidSessionId(sessionId: string): string {
  const valid = validateRawSessionId(sessionId);
  if (valid === null) {
    throw new Error(
      "Invalid session_id: must be 1..=128 printable non-whitespace ASCII bytes without trimming",
    );
  }
  return valid;
}

function assertOptionalSessionId(sessionId: string | null | undefined): string | null {
  if (sessionId === undefined || sessionId === null) {
    return null;
  }
  return assertValidSessionId(sessionId);
}

export {
  DEMO_DEFAULT_WORKSPACE_ID,
  DEMO_HEADER,
} from "./demoWorkspace";

/** True when the browser URL carries `?demo=1` (read-only public demo mode). */
export function isDemoMode(search?: string): boolean {
  const raw =
    search !== undefined
      ? search
      : typeof window !== "undefined"
        ? window.location.search
        : "";
  return new URLSearchParams(raw).get("demo") === "1";
}

export type SpanSummary = {
  trace_id: string;
  span_id: string;
  parent_span_id?: string | null;
  session_id?: string | null;
  name: string;
  span_type: string;
  start_time: string;
  end_time?: string | null;
  status_code?: string | null;
  /**
   * SDK 的 end(status_message=…) 路径会写 Status(ERROR, msg)，但后端 openapi
   * 目前不透出这个字段。留在这里，后端补上即可自动生效；在那之前，走该路径
   * 失败的 span 前端拿不到任何错误文本，UI 必须如实说明而不是编一句。
   */
  status_message?: string | null;
  service_name?: string | null;
  span_kind?: string | null;
  model_name?: string | null;
  model_provider?: string | null;
  user_id?: string | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  total_tokens?: number | null;
  total_cost?: number | null;
};

/** 与 thelake 的 models/score.rs 对齐（serde rename_all = "snake_case"） */
export type ScoreSource = "api" | "user" | "evaluator" | "annotation";
export type ScoreDataType = "numeric" | "categorical" | "boolean" | "text";

export type Score = {
  score_id: string;
  name: string;
  data_type: ScoreDataType;
  numeric_value?: number | null;
  string_value?: string | null;
  boolean_value?: boolean | null;
  trace_id?: string | null;
  span_id?: string | null;
  session_id?: string | null;
  /** 下面四个后端一直在返回，前端类型里漏了声明 */
  timestamp?: string | null;
  source?: ScoreSource | null;
  comment?: string | null;
  metadata?: Record<string, string> | null;
  config_id?: string | null;
  author_id?: string | null;
};

/** Score config fact — drives the Annotate form (019). Append-only; empty
 *  list seeds defaults (correctness / quality / expected_output). */
export type ScoreConfig = {
  config_id: string;
  timestamp: string;
  name: string;
  data_type: ScoreDataType;
  description?: string | null;
  min_value?: number | null;
  max_value?: number | null;
  categories?: string[];
  author_id?: string | null;
  metadata?: Record<string, string>;
  record_date?: string;
};

export type CreateScoreInput = {
  scoreId: string;
  name: string;
  dataType: ScoreDataType;
  source?: ScoreSource;
  timestamp?: string;
  traceId?: string | null;
  spanId?: string | null;
  sessionId?: string | null;
  numericValue?: number | null;
  stringValue?: string | null;
  booleanValue?: boolean | null;
  comment?: string | null;
  configId?: string | null;
  authorId?: string | null;
  metadata?: Record<string, string>;
};

/** 人工判定：这次执行做对了没有（categorical human_verdict，无 config_id）。
 *
 *  与 AnnotateForm（按 score config 写 correctness / quality / expected_output）
 *  并列 —— 快速三态落库 vs 可配置 schema。两者都走 POST /v1/scores。
 *
 *  刻意不做的：不自动生成断言、不自动打分、不做 AI 归因。那些是
 *  evaluator 的活，而 eval-framework-integration.md 明写 Softprobe
 *  不定义 assertion / evaluator / metric / test-case schema。
 *  界面只负责把证据摆好、把人的判断记下来。 */
export type Verdict = "correct" | "wrong" | "unsure";

export async function createVerdict(
  config: ExplorerConfig,
  input: {
    verdict: Verdict;
    comment?: string;
    sessionId?: string;
    traceId?: string;
    spanId?: string;
    /** 结构化归因等。scores 表里 metadata 是真实列（string_map），
     *  所以这些是可查询的字段，不是塞进 comment 的自由文本。 */
    metadata?: Record<string, string>;
  },
  signal?: AbortSignal,
): Promise<Score> {
  // One POST path: AnnotateForm and ScoreButtons must not drift on body shape.
  return createScore(
    config,
    {
      scoreId: crypto.randomUUID(),
      name: "human_verdict",
      dataType: "categorical",
      stringValue: input.verdict,
      source: "annotation",
      comment: input.comment || null,
      sessionId: input.sessionId ?? null,
      traceId: input.traceId ?? null,
      spanId: input.spanId ?? null,
      metadata: input.metadata ?? {},
    },
    signal,
  );
}

/** Default seeded config / annotation-queue score name (thelake empty-list seed). */
export const DEFAULT_QUEUE_SCORE_NAME = "correctness";

export async function listScoreConfigs(
  config: ExplorerConfig,
  signal?: AbortSignal,
): Promise<ScoreConfig[]> {
  const result = await request<{ items: ScoreConfig[] }>(
    config,
    "GET",
    "/v1/score-configs",
    undefined,
    signal,
  );
  return result.items ?? [];
}

export async function createScoreConfig(config: ExplorerConfig, input: ScoreConfig): Promise<ScoreConfig> {
  return request<ScoreConfig>(config, "POST", "/v1/score-configs", input);
}

export async function createScore(
  config: ExplorerConfig,
  input: CreateScoreInput,
  signal?: AbortSignal,
): Promise<Score> {
  const dataType = input.dataType;
  const body: Record<string, unknown> = {
    score_id: input.scoreId,
    timestamp: input.timestamp ?? new Date().toISOString(),
    trace_id: input.traceId ?? null,
    span_id: input.spanId ?? null,
    session_id: assertOptionalSessionId(input.sessionId),
    name: input.name,
    data_type: dataType,
    numeric_value: dataType === "numeric" ? input.numericValue ?? null : null,
    string_value:
      dataType === "categorical" || dataType === "text"
        ? input.stringValue ?? null
        : null,
    boolean_value: dataType === "boolean" ? input.booleanValue ?? null : null,
    source: input.source ?? "annotation",
    comment: input.comment ?? null,
    config_id: input.configId ?? null,
    author_id: input.authorId ?? null,
    metadata: input.metadata ?? {},
  };
  return request<Score>(config, "POST", "/v1/scores", body, signal);
}

/** Reviewer identity on annotation scores — settings + AnnotateForm share this. */
export const AUTHOR_ID_KEY = "softprobe.explorer.authorId.v1";

export function loadAuthorId(): string {
  try {
    return localStorage.getItem(AUTHOR_ID_KEY) ?? "";
  } catch {
    return "";
  }
}

export function saveAuthorId(authorId: string): void {
  try {
    localStorage.setItem(AUTHOR_ID_KEY, authorId);
  } catch {
    /* ignore quota / private mode */
  }
}

export type SpanEvent = {
  name: string;
  time?: string;
  timestamp?: string;
  attributes?: Record<string, unknown>;
};

export type SpanDetail = SpanSummary & {
  attributes: Record<string, string>;
  events: SpanEvent[];
  resource_attributes?: Record<string, string>;
  scores?: Score[];
  http_request_body?: string | null;
  http_response_body?: string | null;
  http_request_headers?: string | null;
  http_response_headers?: string | null;
};

export type TraceDetail = {
  trace: {
    trace_id: string;
    session_id?: string | null;
    name?: string | null;
    start_time: string;
    end_time: string;
    span_count: number;
    error_count?: number;
    total_tokens?: number | null;
    total_cost?: number | null;
  };
  spans: SpanDetail[];
  scores: Score[];
  next_span_cursor?: string | null;
};

export type SessionDetail = {
  session_id: string;
  from: string;
  to: string;
  trace_count: number;
  span_count: number;
  user_ids?: string[];
  input_tokens?: number | null;
  output_tokens?: number | null;
  total_tokens?: number | null;
  total_cost?: number | null;
  spans: SpanDetail[];
  scores: Score[];
};

export type SessionSummary = {
  session_id: string;
  start_time: string;
  end_time?: string | null;
  trace_count: number;
  span_count: number;
  error_count: number;
  /** openapi SessionListItem 里可空（没采到就是 null）；客户端聚合路径
      从 span 累加，始终是 number */
  total_tokens: number | null;
  total_cost: number | null;
  agent_name?: string | null;
  user_ids: string[];
  models: string[];
  /** 服务端 session 搜索不返回它；仅旧的客户端聚合路径会填。 */
  trace_ids?: string[];
  /** 折进本行的子 agent 会话 id（同一条 trace 里被另盖了 session id 的
      子 turn）。有值 = 本行计数已是父子合并口径。 */
  folded_ids?: string[];
};

export type SearchFilters = {
  /** Relative window key (`7d`, `24h`, …). When set, URL stores `range=` and from/to are resolved at query time. Empty = custom absolute from/to. */
  range: string;
  from: string;
  to: string;
  sessionId: string;
  traceId: string;
  modelName: string;
  userId: string;
  /** Exact match on session agent_name (workspace Agent). Shareable via `agent=` URL param. */
  agent: string;
  /** "" | "errors" | "clean" —— 并进 filters 才能进 URL，分享链接不丢条件 */
  status: string;
  /** Product Finding status filter, applied to all attached Findings on loaded Sessions. */
  findingStates?: string;
  spanTypes: string;
  query: string;
};

export type ExplorerConfig = {
  baseUrl: string;
  softprobeApiKey: string;
};


const PRESETS_KEY = "softprobe.explorer.presets.v1";
const CONFIG_KEY = "softprobe.explorer.config.v1";

const MANAGED_APP_ORIGIN = "https://blackbox.softprobe.ai";
function defaultConfig(): ExplorerConfig {
  return { baseUrl: "", softprobeApiKey: "" };
}

/** Use the Vite proxy when developing against the bundled Blackbox API. */
export function shouldUseViteProxy(baseUrl: string): boolean {
  const base = (baseUrl || "").replace(/\/$/, "");
  if (!base) return true;
  if (base === MANAGED_APP_ORIGIN) return true;
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:8091)?$/i.test(base);
}

function preferDevProxy(config: ExplorerConfig): ExplorerConfig {
  if (!import.meta.env.DEV) return config;
  if (!shouldUseViteProxy(config.baseUrl)) return config;
  return { baseUrl: "", softprobeApiKey: config.softprobeApiKey || "" };
}

export function defaultFilters(): SearchFilters {
  return {
    range: DEFAULT_SESSION_RANGE,
    from: "",
    to: "",
    sessionId: "",
    traceId: "",
    modelName: "",
    userId: "",
    agent: "",
    status: "",
    spanTypes: "",
    query: "",
  };
}

/** Absolute from/to for API calls — relative `range` is resolved to "ending now". */
export function resolveSearchFilters(
  filters: SearchFilters,
  now = new Date(),
): SearchFilters {
  const window = resolveWindow(filters.range, filters.from, filters.to, now);
  return { ...filters, from: window.from, to: window.to };
}

export function loadConfig(): ExplorerConfig {
  // Production uses same-origin Worker assertion auth — never read a
  // Softprobe API Key from localStorage.
  if (!import.meta.env.DEV) {
    return defaultConfig();
  }
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (raw) {
      const saved = JSON.parse(raw) as Partial<ExplorerConfig>;
      if (
        typeof saved.baseUrl === "string" &&
        typeof saved.softprobeApiKey === "string"
      ) {
        return preferDevProxy(saved as ExplorerConfig);
      }
    }
  } catch {
    /* ignore */
  }
  return defaultConfig();
}

/** Persist after DEV proxy normalization so Settings and in-memory config stay aligned.
 * Production builds do not write — Softprobe API Keys must not live in localStorage. */
export function saveConfig(config: ExplorerConfig): void {
  if (!import.meta.env.DEV) return;
  const normalized = preferDevProxy(config);
  localStorage.setItem(CONFIG_KEY, JSON.stringify(normalized));
}

/** Normalize a config for the current DEV/prod environment (safe to call from UI). */
export function normalizeExplorerConfig(config: ExplorerConfig): ExplorerConfig {
  return preferDevProxy(config);
}

export type NamedPreset = { name: string; filters: SearchFilters };

export function loadPresets(): NamedPreset[] {
  try {
    const raw = localStorage.getItem(PRESETS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as NamedPreset[];
    // Merge defaults so presets saved before newer filter keys still work.
    return parsed.map((preset) => ({
      name: preset.name,
      filters: { ...defaultFilters(), ...preset.filters },
    }));
  } catch {
    return [];
  }
}

export function savePreset(name: string, filters: SearchFilters): NamedPreset[] {
  const next = loadPresets().filter((p) => p.name !== name);
  next.unshift({ name, filters });
  const capped = next.slice(0, 12);
  localStorage.setItem(PRESETS_KEY, JSON.stringify(capped));
  // 返回写进去的那份 —— 原来返回未截断的 next，第 13 条起内存与存储不一致
  return capped;
}

export function filtersToSearchParams(filters: SearchFilters): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.range && isSessionRangeKey(filters.range)) {
    params.set("range", filters.range);
  } else {
    if (filters.from) params.set("from", filters.from);
    if (filters.to) params.set("to", filters.to);
  }
  for (const key of [
    "sessionId",
    "traceId",
    "modelName",
    "userId",
    "agent",
    "status",
    "findingStates",
    "spanTypes",
    "query",
  ] as const) {
    const value = filters[key];
    if (value) params.set(key, value);
  }
  return params;
}

export function filtersFromSearchParams(
  params: URLSearchParams,
): SearchFilters {
  const base = defaultFilters();
  const range = params.get("range") ?? "";
  const from = params.get("from") ?? "";
  const to = params.get("to") ?? "";
  if (range && isSessionRangeKey(range)) {
    base.range = range;
    base.from = "";
    base.to = "";
  } else if (from || to) {
    // Legacy / custom absolute window — keep shareable from/to, no relative range.
    base.range = "";
    base.from = from || base.from;
    base.to = to || base.to;
  }
  for (const key of [
    "sessionId",
    "traceId",
    "modelName",
    "userId",
    "agent",
    "status",
    "findingStates",
    "spanTypes",
    "query",
  ] as const) {
    const value = params.get(key);
    if (value) base[key] = value;
  }
  // Legacy "View agent sessions" wrote the agent name into `query=`. Map it to
  // `agent=` so the server-side agent filter runs and the URL is shareable.
  if (!base.agent.trim() && base.query.trim()) {
    base.agent = base.query.trim();
    base.query = "";
  }
  return base;
}

/** Route params layered on filter query strings for shareable detail links. */
export type ProductTab =
  | "twright"
  | "findings"
  | "sessions"
  | "sql"
  | "traces"
  | "agents"
  | "policies"
  | "integrations"
  | "blackbox-mcp"
  | "members";

export type TraceViewerMode = "waterfall" | "graph";

export type ExplorerRoute =
  | { kind: "list" }
  | { kind: "tab"; tab: ProductTab; tq?: string; replay?: ReplayTrafficFilter }
  | { kind: "session"; sessionId: string; spanId?: string }
  | {
      kind: "trace";
      traceId: string;
      spanId?: string;
      traceView?: TraceViewerMode;
      tq?: string;
      replay?: ReplayTrafficFilter;
    }
  | {
      kind: "product-session";
      sessionId: string;
      stepId?: string;
      findingId?: string;
      returnTo?: "findings" | "sessions";
      view?: "trajectory" | "trace" | "evidence" | "e2e" | "replay" | "labels";
    }
  | { kind: "settings" };

export function routeFromSearchParams(params: URLSearchParams): ExplorerRoute {
  const spanId = params.get("span") || undefined;
  const sessionId = params.get("session");
  if (sessionId) return { kind: "session", sessionId, spanId };
  const replay = parseReplayTrafficFilter(params.get("replay"));
  const traceId = params.get("trace");
  if (traceId) {
    const viewRaw = params.get("traceView");
    const traceView: TraceViewerMode | undefined =
      viewRaw === "waterfall" || viewRaw === "graph" ? viewRaw : undefined;
    const tq = params.get("tq") || params.get("q") || undefined;
    return {
      kind: "trace",
      traceId,
      ...(spanId ? { spanId } : {}),
      ...(traceView ? { traceView } : {}),
      ...(tq ? { tq } : {}),
      ...(replay && replay !== "recorded" ? { replay } : {}),
    };
  }
  const productSessionId = params.get("productSession");
  if (productSessionId) {
    const viewRaw = params.get("view");
    const view =
      viewRaw === "trace" ||
      viewRaw === "evidence" ||
      viewRaw === "trajectory" ||
      viewRaw === "e2e" ||
      viewRaw === "replay" ||
      viewRaw === "labels"
        ? viewRaw
        : viewRaw === "turns"
          ? "trajectory"
          : undefined;
    return {
      kind: "product-session",
      sessionId: productSessionId,
      stepId: params.get("step") || undefined,
      view,
      ...(params.get("finding") ? { findingId: params.get("finding")! } : {}),
      ...(params.get("returnTo") === "findings" ? { returnTo: "findings" as const } : {}),
    };
  }
  if (params.get("settings") !== null) return { kind: "settings" };
  if (twrightPage(params)) return { kind: "tab", tab: "twright" };
  const tab = params.get("tab");
  if (
    tab === "findings" ||
    tab === "sessions" ||
    tab === "sql" ||
    tab === "traces" ||
    tab === "agents" ||
    tab === "policies" ||
    tab === "integrations" ||
    tab === "blackbox-mcp" ||
    tab === "members"
  ) {
    const tq = tab === "traces" ? params.get("tq") || params.get("q") || undefined : undefined;
    return {
      kind: "tab",
      tab,
      ...(tq ? { tq } : {}),
      ...(tab === "traces" && replay && replay !== "recorded" ? { replay } : {}),
    };
  }
  return { kind: "list" };
}

export function applyRouteToSearchParams(
  params: URLSearchParams,
  route: ExplorerRoute,
): URLSearchParams {
  if (params.has("twright")) {
    for (const key of ["repo", "ref", "path", "result", "pr", "changes", "launch"]) params.delete(key);
  }
  params.delete("twright");
  params.delete("run");
  params.delete("session");
  params.delete("trace");
  params.delete("traceView");
  params.delete("tq");
  params.delete("q");
  params.delete("replay");
  params.delete("span");
  params.delete("review");
  params.delete("settings");
  params.delete("tab");
  params.delete("productSession");
  params.delete("step");
  params.delete("finding");
  params.delete("returnTo");
  params.delete("view");
  if (route.kind === "session") {
    params.set("session", route.sessionId);
    if (route.spanId) params.set("span", route.spanId);
  } else if (route.kind === "trace") {
    params.set("trace", route.traceId);
    if (route.spanId) params.set("span", route.spanId);
    if (route.traceView && route.traceView !== "waterfall") {
      params.set("traceView", route.traceView);
    }
    if (route.tq) params.set("tq", route.tq);
    if (route.replay && route.replay !== "recorded") params.set("replay", route.replay);
  } else if (route.kind === "product-session") {
    params.set("productSession", route.sessionId);
    if (route.stepId) params.set("step", route.stepId);
    if (route.findingId) params.set("finding", route.findingId);
    if (route.returnTo === "findings") params.set("returnTo", "findings");
    if (route.view && route.view !== "trajectory") params.set("view", route.view);
  } else if (route.kind === "settings") {
    params.set("settings", "1");
  } else if (route.kind === "tab" && route.tab === "twright") {
    params.set("twright", "runs");
  } else if (route.kind === "tab" && route.tab !== "sessions") {
    params.set("tab", route.tab);
    if (route.tab === "traces" && route.tq) params.set("tq", route.tq);
    if (route.tab === "traces" && route.replay && route.replay !== "recorded") {
      params.set("replay", route.replay);
    }
  }
  return params;
}

export function writeExplorerUrl(
  filters: SearchFilters,
  route: ExplorerRoute,
  mode: "push" | "replace" = "replace",
): void {
  // Never rewrite /auth/callback or /auth/cli — OAuth / magic-link / CLI tokens live in query or hash.
  const path = window.location.pathname.replace(/\/+$/, "") || "/";
  if (path === "/auth/callback" || path === "/auth/cli") return;

  if (route.kind === "tab" && route.tab === "twright") {
    if (!twrightPage()) {
      window.history[mode === "push" ? "pushState" : "replaceState"](null, "", "/explorer?twright=runs");
    }
    return;
  }
  const preserveDemo = isDemoMode();
  const params = applyRouteToSearchParams(
    filtersToSearchParams(filters),
    route,
  );
  if (preserveDemo) params.set("demo", "1");
  const next = `${window.location.pathname}?${params.toString()}`;
  if (mode === "push") window.history.pushState(null, "", next);
  else window.history.replaceState(null, "", next);
}

/**
 * 结构化的请求错误。
 *
 * 原来抛的是一整条拼好的字符串，UI 没法区分「token 过期」和「网络不通」——
 * 前者该引导去连接设置，后者该给重试按钮。
 */
export class ApiError extends Error {
  constructor(
    message: string,
    /**
     * `aborted` 是正常控制流（用户改了筛选、切了 session），调用方必须
     * 静默忽略它 —— 当成错误弹卡片的话，每次改条件都会闪一次红。
     * `timeout` 和 `rate-limited` 则是真错误，要区别对待：429 说成
     * 服务故障会把"该退避重试"误导成"服务挂了"。
     */
    readonly kind:
      | "auth"
      | "forbidden"
      | "not-found"
      | "rate-limited"
      | "server"
      | "network"
      | "timeout"
      | "aborted",
    readonly status: number | null,
    readonly method: string,
    readonly path: string,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * Prefer backend JSON error text over opaque `500 Internal Server Error`.
 * TheLake uses `{ error }`; some gateways use `{ message }` / `{ detail }`.
 */
export function apiFailureDetail(
  body: unknown,
  status: number,
  statusText: string,
): string {
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    for (const key of ["message", "error", "detail"] as const) {
      const value = record[key];
      if (typeof value === "string" && value.trim() !== "") return value;
    }
  }
  const fallback = `${status} ${statusText}`.trim();
  return fallback !== "" ? fallback : `Request failed (${status})`;
}

export type ReviewFindingStatus =
  | "open"
  | "reviewed"
  | "alerted"
  | "dismissed"
  | "alert_failed";

export type ReviewFinding = {
  finding_id: string;
  tenant_id: number;
  eval_run_id: string;
  eval_name: string;
  result: string;
  sop_id: string | null;
  sop_version: string | null;
  sop_rule_id: string | null;
  violation: string | null;
  issue: string | null;
  reason: string;
  session_id: string | null;
  trace_id: string | null;
  span_id: string | null;
  status: ReviewFindingStatus;
  review_summary: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  alerted_at: string | null;
  occurred_at: string;
  created_at: string;
  updated_at: string;
  policy_id?: string | null;
  rule_id?: string | null;
  citation?: unknown;
  implicated_steps?: unknown;
  what_happened?: string | null;
  why_wrong?: string | null;
  expected_behavior?: string | null;
  root_cause_hypothesis?: string | null;
  confidence?: number | null;
  agent_id?: string | null;
  workspace_id?: string;
};

export type ReviewTrace = {
  truncated?: boolean;
  trace?: {
    trace_id: string;
    session_id?: string | null;
    name?: string | null;
    start_time?: string;
    end_time?: string;
    span_count?: number;
    error_count?: number;
  };
  spans?: Array<{
    trace_id: string;
    span_id: string;
    parent_span_id?: string | null;
    name: string;
    span_type: string;
    start_time?: string;
    end_time?: string | null;
    status_code?: string | null;
    model_name?: string | null;
  }>;
  scores?: Array<{
    score_id: string;
    name: string;
    data_type: string;
    numeric_value?: number | null;
    string_value?: string | null;
    boolean_value?: boolean | null;
    comment?: string | null;
  }>;
};

export type AlertPreview = {
  text: string;
  blocks: Array<Record<string, unknown>>;
  explorer_url?: string;
};

/** In-memory only — never persist ops unlock tokens in localStorage. */
let opsTokenMemory = "";

/** @deprecated Ops Bearer auth replaced by X-Softprobe-Assertion; tab-local unlock only. */
export function loadOpsToken(): string {
  return opsTokenMemory;
}

/** @deprecated Tab-local unlock only; does not write browser storage. */
export function saveOpsToken(token: string): void {
  opsTokenMemory = token.trim();
}

async function workerRequest<T>(
  _token: string | undefined,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const bearer = await workerAuthBearer();
  const authPrefix = "Bear" + "er ";
  const response = await fetch(path, {
    method,
    headers: {
      Accept: "application/json",
      ...(bearer ? { Authorization: authPrefix + bearer } : {}),
      ...(isDemoMode() ? { "X-Softprobe-Demo": "1" } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let parsed: unknown = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { message: text }; }
  if (!response.ok) {
    const message = apiFailureDetail(parsed, response.status, response.statusText);
    const kind = response.status === 401 ? "auth" : response.status === 403 ? "forbidden" : response.status === 404 ? "not-found" : "server";
    throw new ApiError(message, kind, response.status, method, path, parsed);
  }
  return parsed as T;
}

export async function listReviewFindings(
  token: string | undefined,
  filters: {
    status?: string;
    tenantId?: string;
    workspaceId?: string;
    evalName?: string;
    result?: string;
    traceId?: string;
    from?: string;
    to?: string;
  } = {},
): Promise<ReviewFinding[]> {
  const params = new URLSearchParams();
  if (filters.status) params.set("status", filters.status);
  const workspaceId = filters.workspaceId ?? filters.tenantId;
  if (workspaceId) params.set("workspace_id", workspaceId);
  if (filters.evalName) params.set("eval_name", filters.evalName);
  if (filters.result) params.set("result", filters.result);
  if (filters.traceId) params.set("trace_id", filters.traceId);
  if (filters.from) params.set("from", filters.from);
  if (filters.to) params.set("to", filters.to);
  const query = params.toString();
  const result = await workerRequest<{ items: ReviewFinding[] }>(token, "GET", `/api/ops/findings${query ? `?${query}` : ""}`);
  return result.items ?? [];
}

export async function getReviewFinding(token: string, findingId: string): Promise<ReviewFinding> {
  const result = await workerRequest<{ finding: ReviewFinding }>(token, "GET", `/api/ops/findings/${encodeURIComponent(findingId)}`);
  return result.finding;
}

export async function getReviewTrace(token: string, findingId: string): Promise<ReviewTrace> {
  const result = await workerRequest<{ trace: ReviewTrace }>(token, "GET", `/api/ops/findings/${encodeURIComponent(findingId)}/trace`);
  return result.trace;
}

export async function previewReviewAlert(
  token: string | undefined,
  findingId: string,
  body: { summary?: string; operator_name?: string; agent_id?: string },
): Promise<{
  finding: ReviewFinding;
  preview: AlertPreview;
  destination?: {
    channel_id: string;
    channel_name: string | null;
    team_id: string;
    source: string;
  } | null;
}> {
  return workerRequest(token, "POST", `/api/ops/findings/${encodeURIComponent(findingId)}/alert-preview`, body);
}

export async function sendReviewAlert(
  token: string | undefined,
  findingId: string,
  body: { summary?: string; operator_name?: string; force?: boolean; agent_id?: string },
): Promise<{ alert: { thread_url: string; message_ts: string; status: string } }> {
  return workerRequest(token, "POST", `/api/ops/findings/${encodeURIComponent(findingId)}/send-alert`, body);
}

export async function dismissReviewFinding(
  token: string | undefined,
  findingId: string,
  operatorName?: string,
  feedback?: { reason: string; note?: string },
): Promise<{ finding: ReviewFinding }> {
  return workerRequest(token, "POST", `/api/ops/findings/${encodeURIComponent(findingId)}/dismiss`, { operator_name: operatorName, ...feedback });
}

export async function reviewFindingApi(findingId: string, action: "confirm" | "reopen"): Promise<{ finding: ReviewFinding }> {
  return workerRequest(undefined, "POST", `/api/ops/findings/${encodeURIComponent(findingId)}/review`, { action });
}

export type CreateFindingEvidenceRef = {
  kind: "step" | "deviation";
  refId: string;
  stepId?: string;
  deviationId?: string;
  text?: string;
};

export type CreateFindingPayload = {
  workspace_id: string;
  session_id?: string | null;
  trace_id?: string | null;
  span_id?: string | null;
  agent_id?: string | null;
  title: string;
  explanation: string;
  policy_id: string;
  rule_id: string;
  citation?: unknown;
  expected_behavior?: string | null;
  what_happened?: string | null;
  evidence: {
    evidenceRefs: CreateFindingEvidenceRef[];
    outcomeEvidence?: Array<{
      source?: string;
      record?: string;
      result?: string;
    }>;
  };
  operator_name?: string;
};

export async function createFindingAndAlertApi(
  token: string,
  payload: CreateFindingPayload,
): Promise<{
  finding: ReviewFinding;
  alert: { thread_url?: string; message_ts?: string; status: string; channel_id?: string };
  destination?: {
    channel_id: string;
    channel_name: string | null;
    team_id: string;
    source: string;
  } | null;
}> {
  return workerRequest(token, "POST", "/api/ops/findings", payload);
}

// ---------------------------------------------------------------------------
// Policy Management & Evaluation Client API
// ---------------------------------------------------------------------------

export type { PolicyRecord, PolicyRule };

export function withTenantQuery(path: string, workspaceId?: string | number): string {
  if (!workspaceId) return path;
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}workspace_id=${encodeURIComponent(String(workspaceId))}`;
}

export async function fetchPolicies(token?: string, workspaceId?: string | number): Promise<PolicyRecord[]> {
  const result = await workerRequest<{ policies: PolicyRecord[] }>(token, "GET", withTenantQuery("/api/ops/policies", workspaceId));
  return result.policies;
}

export async function extractPolicySourcesApi(
  sources: PolicySource[],
  policyId: string,
): Promise<{ draftRules: PolicyRule[] }> {
  return workerRequest(undefined, "POST", "/api/ops/policies/extract-drafts", { sources, policyId });
}

export async function uploadPolicySourceApi(file: File, source: PolicySource): Promise<PolicySource> {
  const form = new FormData();
  form.append("file", file);
  form.append("sourceId", source.id);
  form.append("text", source.rawText || "");
  const response = await fetch("/api/ops/policy-source-uploads", {
    method: "POST", headers: { Authorization: `Bearer ${await workerAuthBearer()}` }, body: form,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message || "Document upload failed");
  return result.source;
}

export async function downloadPolicySourceApi(policyId: string, source: PolicySource): Promise<void> {
  const response = await fetch(`/api/ops/policies/${encodeURIComponent(policyId)}/sources/${encodeURIComponent(source.id)}/file`, {
    headers: { Authorization: `Bearer ${await workerAuthBearer()}` },
  });
  if (!response.ok) throw new Error((await response.json()).message || "Document download failed");
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url; link.download = source.name;
  document.body.append(link); link.click(); link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function reviewPolicyRecommendationApi(policyId: string, recommendationId: string, action: "approve" | "dismiss", rule?: PolicyRule): Promise<{ policy: PolicyRecord }> {
  return workerRequest(undefined, "POST", `/api/ops/policies/${encodeURIComponent(policyId)}/recommendations/${encodeURIComponent(recommendationId)}/review`, { action, rule });
}

export async function getPolicyApi(token: string, policyId: string, workspaceId?: string | number): Promise<{ policy: PolicyRecord }> {
  return workerRequest(token, "GET", withTenantQuery(`/api/ops/policies/${encodeURIComponent(policyId)}`, workspaceId));
}

export async function createPolicyApi(token: string, payload: Partial<PolicyRecord>, workspaceId?: string | number): Promise<{ policy: PolicyRecord }> {
  return workerRequest(token, "POST", withTenantQuery("/api/ops/policies", workspaceId), payload);
}

export async function updatePolicyApi(token: string, policyId: string, payload: Partial<PolicyRecord>, workspaceId?: string | number): Promise<{ policy: PolicyRecord }> {
  return workerRequest(token, "PUT", withTenantQuery(`/api/ops/policies/${encodeURIComponent(policyId)}`, workspaceId), payload);
}

export async function deletePolicyApi(token: string, policyId: string, workspaceId?: string | number): Promise<{ deleted: PolicyRecord }> {
  return workerRequest(token, "DELETE", withTenantQuery(`/api/ops/policies/${encodeURIComponent(policyId)}`, workspaceId));
}

export async function createPolicyRuleApi(token: string, policyId: string, payload: Partial<PolicyRule>, workspaceId?: string | number): Promise<{ rule: PolicyRule; policy: PolicyRecord }> {
  return workerRequest(token, "POST", withTenantQuery(`/api/ops/policies/${encodeURIComponent(policyId)}/rules`, workspaceId), payload);
}

export async function updatePolicyRuleApi(token: string, policyId: string, ruleId: string, payload: Partial<PolicyRule>, workspaceId?: string | number): Promise<{ rule: PolicyRule; policy: PolicyRecord }> {
  return workerRequest(token, "PUT", withTenantQuery(`/api/ops/policies/${encodeURIComponent(policyId)}/rules/${encodeURIComponent(ruleId)}`, workspaceId), payload);
}

export async function deletePolicyRuleApi(token: string, policyId: string, ruleId: string, workspaceId?: string | number): Promise<{ deleted: PolicyRule; policy: PolicyRecord }> {
  return workerRequest(token, "DELETE", withTenantQuery(`/api/ops/policies/${encodeURIComponent(policyId)}/rules/${encodeURIComponent(ruleId)}`, workspaceId));
}

export async function addPolicySourcesApi(token: string, policyId: string, sources: PolicySource[], generateRecommendations?: boolean, workspaceId?: string | number): Promise<{ policy: PolicyRecord }> {
  return workerRequest(token, "POST", withTenantQuery(`/api/ops/policies/${encodeURIComponent(policyId)}/sources`, workspaceId), {
    sources,
    generateRecommendations,
  });
}

// ---------------------------------------------------------------------------
// Product Agents API — /api/agents
// ---------------------------------------------------------------------------

export type CaptureSettingsRoute = { method: string; path: string; origin?: string };

export type CaptureSettingsPolicy = {
  apiOrigins?: string[];
  workload?: { kind: "host" | "kubernetes"; selector: string };
  routes: CaptureSettingsRoute[];
  bodyCapture: { enabled: false; maxBodyBytes: number };
  masking: { maskAllInputs: true; maskTextSelectors: string[]; blockSelectors: string[] };
};

export type AgentCaptureSettings = {
  agentId: string;
  name: string;
  environment: string;
  status: "active" | "paused";
  settings: CaptureSettingsPolicy;
  createdAt: string;
  updatedAt: string;
};

export async function fetchAgents(token?: string, workspaceId?: string | number): Promise<AgentRecord[]> {
  const result = await workerRequest<{ agents: AgentRecord[] }>(
    token,
    "GET",
    withTenantQuery("/api/agents", workspaceId),
  );
  return result.agents;
}

export async function getAgentApi(
  token: string,
  agentId: string,
  workspaceId?: string | number,
): Promise<{ agent: AgentRecord }> {
  return workerRequest(
    token,
    "GET",
    withTenantQuery(`/api/agents/${encodeURIComponent(agentId)}`, workspaceId),
  );
}

export async function upsertAgentApi(
  token: string | undefined,
  payload: AgentRecord,
  workspaceId?: string | number,
): Promise<{ agent: AgentRecord; ingestionKey?: string }> {
  return workerRequest(
    token,
    "POST",
    withTenantQuery("/api/agents", workspaceId),
    payload,
  );
}

export async function revealAgentIngestionKey(
  agentId: string,
): Promise<{ ingestionKey?: string; ingestionKeyPrefix?: string | null; created?: boolean }> {
  const bearer = await workerAuthBearer();
  return workerRequest(bearer, "POST", `/api/agents/${encodeURIComponent(agentId)}/ingestion-key`, {});
}

/** Disconnect: mint a new connection secret and mark agent disconnected. Must Connect again. */
export async function disconnectAgentApi(
  agentId: string,
  workspaceId?: string | number,
): Promise<{ agent: AgentRecord; reset: boolean }> {
  const bearer = await workerAuthBearer();
  return workerRequest(
    bearer,
    "POST",
    withTenantQuery(`/api/agents/${encodeURIComponent(agentId)}/disconnect`, workspaceId),
    {},
  );
}

export async function updateAgentApi(
  token: string | undefined,
  agentId: string,
  payload: Partial<AgentRecord>,
  workspaceId?: string | number,
): Promise<{ agent: AgentRecord }> {
  return workerRequest(
    token,
    "PUT",
    withTenantQuery(`/api/agents/${encodeURIComponent(agentId)}`, workspaceId),
    payload,
  );
}

export async function deleteAgentApi(
  token: string | undefined,
  agentId: string,
  workspaceId?: string | number,
): Promise<{ deleted: AgentRecord }> {
  return workerRequest(
    token,
    "DELETE",
    withTenantQuery(`/api/agents/${encodeURIComponent(agentId)}`, workspaceId),
  );
}

export async function getCaptureSettingsApi(
  agentId: string,
  workspaceId?: string | number,
): Promise<{ settings: AgentCaptureSettings | null }> {
  const bearer = await workerAuthBearer();
  return workerRequest(
    bearer,
    "GET",
    withTenantQuery(`/api/agents/${encodeURIComponent(agentId)}/capture-settings`, workspaceId),
  );
}

export async function saveCaptureSettingsApi(
  agentId: string,
  payload: Pick<AgentCaptureSettings, "name" | "environment" | "settings">,
  workspaceId?: string | number,
): Promise<{ settings: AgentCaptureSettings }> {
  const bearer = await workerAuthBearer();
  return workerRequest(
    bearer,
    "PUT",
    withTenantQuery(`/api/agents/${encodeURIComponent(agentId)}/capture-settings`, workspaceId),
    payload,
  );
}

export async function setCaptureSettingsStatusApi(
  agentId: string,
  status: AgentCaptureSettings["status"],
  workspaceId?: string | number,
): Promise<{ settings: AgentCaptureSettings }> {
  const bearer = await workerAuthBearer();
  return workerRequest(
    bearer,
    "PATCH",
    withTenantQuery(`/api/agents/${encodeURIComponent(agentId)}/capture-settings`, workspaceId),
    { status },
  );
}

export type ActivePromotedColumn = {
  table: "traces" | "logs";
  columnName: string;
  dataType: string;
  source: "attribute" | "resource_attribute";
  attributeKey: string;
};

export type AttributePromotionRecommendation = {
  table: "traces" | "logs";
  source: "attribute" | "resource_attribute";
  attributeKey: string;
  columnName: string;
  dataType: string;
  queryCount: number;
  filterCount: number;
  groupByCount: number;
  sampledRows: number;
  distinctCardinality: number;
  nullRatio: number;
  avgValueBytes: number;
  estimatedScanReductionPct: number;
  schemaWidthCost: "low" | "medium" | "high";
  score: number;
  manifestYaml: string;
};

export type PromotionRecommendationsResponse = {
  specVersion: string;
  activeColumns: ActivePromotedColumn[];
  recommendations: AttributePromotionRecommendation[];
};

export async function fetchPromotionRecommendations(
  workspaceId?: string | number,
): Promise<PromotionRecommendationsResponse> {
  const bearer = await workerAuthBearer();
  return workerRequest(
    bearer,
    "GET",
    withTenantQuery("/v1/promotions/recommendations", workspaceId),
  );
}

export async function approvePromotionRecommendation(
  payload: {
    table: "traces" | "logs";
    source: "attribute" | "resource_attribute";
    attributeKey: string;
    columnName?: string;
    dataType?: string;
  },
  workspaceId?: string | number,
): Promise<{ applied: boolean }> {
  const bearer = await workerAuthBearer();
  return workerRequest(
    bearer,
    "POST",
    withTenantQuery("/v1/promotions/recommendations/approve", workspaceId),
    payload,
  );
}

export type SlackIntegrationStatus = {
  status: "connected" | "disconnected";
  team_id: string | null;
  team_name: string | null;
  bot_token_prefix: string | null;
  default_channel_id: string | null;
  default_channel_name: string | null;
  installed_at: string | null;
};

export type SlackChannelOption = { id: string; name: string };

export async function fetchSlackIntegration(
  workspaceId?: string,
): Promise<SlackIntegrationStatus> {
  return workerRequest(
    undefined,
    "GET",
    withTenantQuery("/api/integrations/slack", workspaceId),
  );
}

export async function startSlackOAuth(
  workspaceId?: string,
): Promise<{ authorizeUrl: string }> {
  return workerRequest(
    undefined,
    "GET",
    withTenantQuery("/api/integrations/slack/oauth/start", workspaceId),
  );
}

export async function disconnectSlack(
  workspaceId?: string,
): Promise<{ status: string }> {
  return workerRequest(
    undefined,
    "DELETE",
    withTenantQuery("/api/integrations/slack", workspaceId),
  );
}

export async function updateSlackDefaultChannel(
  workspaceId: string | undefined,
  body: { default_channel_id: string; default_channel_name?: string | null },
): Promise<SlackIntegrationStatus> {
  return workerRequest(
    undefined,
    "PATCH",
    withTenantQuery("/api/integrations/slack", workspaceId),
    body,
  );
}

export async function fetchSlackChannels(
  workspaceId?: string,
): Promise<SlackChannelOption[]> {
  const result = await workerRequest<{ items: SlackChannelOption[] }>(
    undefined,
    "GET",
    withTenantQuery("/api/integrations/slack/channels", workspaceId),
  );
  return result.items ?? [];
}

export async function extractPolicyDraftsApi(
  token: string,
  text: string,
  documentName?: string,
  policyId?: string
): Promise<{ clauses: any[]; draftRules: any[] }> {
  return workerRequest(token, "POST", "/api/ops/policies/extract-drafts", {
    text,
    documentName,
    policyId,
  });
}

export async function evaluatePolicySessionApi(
  token: string,
  input: {
    sessionId?: string;
    agent?: string;
    policyId?: string;
    rules?: PolicyRule[];
    trace?: any;
    traceId?: string;
    workspaceId?: string | number;
    tenantId?: number;
  }
): Promise<{
  sessionId: string;
  agent: string;
  passed: boolean;
  scopedRuleCount: number;
  findings: JudgeFinding[];
  fixBriefs: FixBrief[];
  persistedFindings: ReviewFinding[];
  scoreFactsSubmitted: number;
}> {
  const validatedSessionId = assertOptionalSessionId(input.sessionId);
  const payload =
    validatedSessionId !== null ? { ...input, sessionId: validatedSessionId } : input;
  return workerRequest(token, "POST", withTenantQuery("/api/ops/policies/evaluate-session", input.workspaceId ?? input.tenantId), payload);
}


/**
 * 全局并发闸门 + 退避重试。
 *
 * 实测生产后端在并发超过约 3 个时立刻返回 503（并发 3 全成功、并发 8 时
 * 最先到的两个失败）。根因是 DuckLake 的 attach 按查询作用域各占一条
 * Postgres 连接 —— e2e/docker-compose.yml 为此把 max_connections 从 100
 * 提到了 500，生产那套显然没有。
 *
 * 在后端修好之前，前端自己压住并发比让用户不停点重试强。
 */
const MAX_INFLIGHT = 3;
let inflight = 0;
const waiters: Array<() => void> = [];

async function acquire(): Promise<void> {
  if (inflight < MAX_INFLIGHT) {
    inflight++;
    return;
  }
  // 排队等槽位：被唤醒即已继承释放方的槽位，绝不再自增 ——
  // 「先减计数再唤醒」会在唤醒与自增之间留出窗口，别的 acquire
  // 插进来就把并发推到 MAX_INFLIGHT 之上（而后端超 3 就 503）
  await new Promise<void>((resolve) => waiters.push(resolve));
}

function release(): void {
  const next = waiters.shift();
  // 有等待者就把槽位直接移交（计数不动）；没有才释放回计数
  if (next) next();
  else inflight--;
}

/** 仅供 api.test.ts 压并发不变量；业务请求一律走 request() */
export const __gate = { acquire, release };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 503/429 是过载信号，退避后值得重试；其余错误立即抛出 */
const RETRY_STATUS = new Set([429, 502, 503, 504]);
const MAX_RETRY = 3;

async function requestOnce<T>(
  config: ExplorerConfig,
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  void config;
  const url = path.startsWith("/") ? path : `/${path}`;
  const bearer = await workerAuthBearer();

  let response: Response;
  try {
    const authPrefix = "Bear" + "er ";
    response = await fetch(url, {
      method,
      headers: {
        Accept: "application/json",
        ...(bearer ? { Authorization: authPrefix + bearer } : {}),
        ...(isDemoMode() ? { "X-Softprobe-Demo": "1" } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });
  } catch (err) {
    if (signal?.aborted) {
      // AbortSignal.timeout() 的 reason 是 TimeoutError，与用户主动取消区分开。
      // message 固定英文：err.message 会被原样插值进两种语言的 UI
      // （v62.vdFailed「Failed to save verdict: {err}」、App 的 detailFault
      // 面板），i18n 又没有非 React 的取词通道 —— 与 App.tsx 错误条
      // 「固定英文技术文案」的刻意决策保持一致
      const timedOut = (signal.reason as { name?: string } | undefined)?.name === "TimeoutError";
      return Promise.reject(
        timedOut
          ? new ApiError("Request timed out", "timeout", null, method, path)
          : new ApiError("Request aborted", "aborted", null, method, path),
      );
    }
    throw new ApiError(
      "Cannot connect to the Blackbox API",
      "network",
      null,
      method,
      path,
      err,
    );
  }

  const text = await response.text();
  let json: unknown = {};
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text };
    }
  }

  if (!response.ok) {
    const kind =
      response.status === 401
        ? "auth"
        : response.status === 403
          ? "forbidden"
          : response.status === 404
            ? "not-found"
            : response.status === 429
              ? "rate-limited"
              : "server";
    const detail = apiFailureDetail(json, response.status, response.statusText);
    throw new ApiError(detail, kind, response.status, method, path, json);
  }

  return json as T;
}

/** 一次搜索最多翻的页数。取不完就让 UI 提示收窄条件，而不是无声拉到天荒地老。 */
const SEARCH_MAX_PAGES = 20;

export type SearchResult<T> = {
  items: T[];
  /** 还有数据没取完 —— UI 必须显示出来，否则用户以为看到的是全部 */
  truncated: boolean;
};

export async function searchSpans(
  config: ExplorerConfig,
  filters: SearchFilters,
  signal?: AbortSignal,
  /** 每翻完一页回调一次累计结果，让 UI 能增量渲染而不是干等 */
  onPage?: (soFar: SpanSummary[], done: boolean) => void,
  /** Optional page cap for callers that need a bounded scan (not the Sessions list). */
  maxPages: number = SEARCH_MAX_PAGES,
): Promise<SearchResult<SpanSummary>> {
  const payload: Record<string, unknown> = {
    from: filters.from,
    to: filters.to,
    limit: 100,
  };
  if (filters.sessionId) payload.session_id = assertValidSessionId(filters.sessionId);
  if (filters.traceId) payload.trace_id = filters.traceId;
  if (filters.modelName) payload.model_name = filters.modelName;
  if (filters.userId) payload.user_id = filters.userId;
  if (filters.spanTypes.trim()) {
    payload.span_types = filters.spanTypes
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  // 原来是 do/while(cursor) 无上限翻页 —— 时间窗一放宽就会把整段历史
  // 拉进浏览器。给个明确的页数上限，取不完就如实告诉用户去收窄条件。
  //
  // 线上确实会返回同一个 span_id 的多份副本（观测到每个 span 重复 3 次）。
  // 增量去重（按 span_id 保留首份）：onPage 吐给客户端聚合的必须已是去重
  // 后的数组 —— 吐原始数组会让 span_count/error_count 全部 ×3；
  // 不去重建树时每层也会成倍放大（339 个 span 曾渲染出 2388 行）
  const items: SpanSummary[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  let pages = 0;
  do {
    const result: {
      items: SpanSummary[];
      next_cursor?: string | null;
    } = await request(
      config,
      "POST",
      "/v1/spans/search",
      { ...payload, ...(cursor ? { cursor } : {}) },
      signal,
    );
    for (const item of result.items) {
      if (seen.has(item.span_id)) continue;
      seen.add(item.span_id);
      items.push(item);
    }
    cursor = result.next_cursor ?? null;
    pages++;
    onPage?.(items, !cursor || pages >= maxPages);
  } while (cursor && pages < maxPages);

  const truncated = cursor != null;

  const q = filters.query.trim().toLowerCase();
  if (!q) return { items, truncated };
  return {
    items: items.filter((item) =>
      [item.name, item.span_id, item.trace_id, item.session_id, item.model_name]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(q)),
    ),
    truncated,
  };
}

export type SessionSort = {
  orderBy: "start_time" | "error_count" | "duration" | "total_tokens" | "total_cost";
  order: "asc" | "desc";
  hasErrors?: boolean;
};

/**
 * Lightweight Agent connection check: sessions/search with `agent_name` only.
 * List path is summary-only — never scans spans.
 */
export async function searchSessionsByAgentName(
  config: ExplorerConfig,
  agentName: string,
  signal?: AbortSignal,
  range: string = "7d",
): Promise<SessionSummary[]> {
  const name = agentName.trim();
  if (!name) return [];
  const resolved = resolveSearchFilters({ ...defaultFilters(), range, agent: name });
  const res = await request<{ items: SessionSummary[] }>(
    config,
    "POST",
    "/v1/sessions/search",
    {
      from: resolved.from,
      to: resolved.to,
      agent_name: name,
      order_by: "start_time",
      order: "desc",
      limit: 1,
    },
    signal,
  );
  return res.items ?? [];
}

/**
 * Session list (summary only).
 *
 * Product path: one `POST /v1/sessions/search` against the metadata store
 * `session_summary` — never window-scans `spans/search` to recompute counts.
 * Opening a session uses one detail request with all spans included.
 *
 * Client-side span aggregation remains only for filters the list API cannot
 * accept (session/trace/type scope).
 */
export async function searchSessions(
  config: ExplorerConfig,
  filters: SearchFilters,
  signal?: AbortSignal,
  sort?: SessionSort,
  /** 降级到客户端聚合时，每翻完一页回调一次，让首屏不必等全部翻完 */
  onPartial?: (sessions: SessionSummary[]) => void,
  /** 服务端游标翻页：传了它就取下一页（首屏/重查不传） */
  cursor?: string | null,
): Promise<
  SearchResult<SessionSummary> & {
    serverSide: boolean;
    nextCursor: string | null;
    /** Reserved for client-side fold on the span fallback path; null on server summary path. */
    childOf: Map<string, string> | null;
  }
> {
  const resolved = resolveSearchFilters(filters);
  const payload: Record<string, unknown> = {
    from: resolved.from,
    to: resolved.to,
    order_by: sort?.orderBy ?? "start_time",
    order: sort?.order ?? "desc",
    limit: 200,
    roots_only: true,
  };
  if (sort?.hasErrors !== undefined) payload.has_errors = sort.hasErrors;
  if (filters.modelName) payload.model_name = filters.modelName;
  if (filters.userId) payload.user_id = filters.userId;
  if (filters.agent.trim()) payload.agent_name = filters.agent.trim();

  // The session endpoint cannot express session, trace, or span type scope.
  const needsSpanScope = Boolean(
    filters.sessionId || filters.traceId || filters.spanTypes.trim(),
  );
  if (needsSpanScope) {
    return {
      ...(await searchSessionsClientSide(config, resolved, signal, onPartial)),
      serverSide: false,
      nextCursor: null,
      childOf: null,
    };
  }

  const res = await request<{
    items: SessionSummary[];
    next_cursor?: string | null;
    cursor_supported: boolean;
  }>(
    config,
    "POST",
    "/v1/sessions/search",
    { ...payload, ...(cursor ? { cursor } : {}) },
    signal,
  );

  // 搜索框只在已取回的结果里筛，服务端没有全文检索 —— UI 文案必须说清
  // Agent filter is server-side (`agent_name`); do not re-filter here.
  const q = filters.query.trim().toLowerCase();
  const items = q
    ? res.items.filter((s) =>
        [s.session_id, s.agent_name ?? "", ...s.user_ids, ...s.models].some((v) =>
          v.toLowerCase().includes(q),
        ),
      )
    : res.items;
  // cursor_supported=false means the result may stop at the requested limit.
  const truncated = res.cursor_supported
    ? res.next_cursor != null
    : res.items.length >= (payload.limit as number);
  const nextCursor = res.cursor_supported ? (res.next_cursor ?? null) : null;
  return { items, truncated, serverSide: true, nextCursor, childOf: null };
}

/** 把 span 聚合成 session 行。抽出来是为了让增量渲染每页都能复用。 */
function aggregateSessions(
  spans: SpanSummary[],
  filters: SearchFilters,
): { items: SessionSummary[] } {
  const sessions = new Map<
    string,
    SessionSummary & { userIdSet: Set<string>; modelSet: Set<string>; traceIdSet: Set<string> }
  >();

  for (const span of spans) {
    if (!span.session_id) continue;
    const existing = sessions.get(span.session_id);
    const session =
      existing ??
      {
        session_id: span.session_id,
        start_time: span.start_time,
        end_time: span.end_time,
        trace_count: 0,
        span_count: 0,
        error_count: 0,
        total_tokens: 0,
        total_cost: 0,
        agent_name: null,
        user_ids: [],
        models: [],
        trace_ids: [],
        userIdSet: new Set<string>(),
        modelSet: new Set<string>(),
        traceIdSet: new Set<string>(),
      };

    if (Date.parse(span.start_time) < Date.parse(session.start_time)) {
      session.start_time = span.start_time;
    }
    if (
      span.end_time &&
      (!session.end_time || Date.parse(span.end_time) > Date.parse(session.end_time))
    ) {
      session.end_time = span.end_time;
    }
    session.span_count += 1;
    // error_count 在下面按原发错误重算，这里先不累加
    // 本地累加器从 0 起步、只加 number,这条路径产出的总是非空合计
    session.total_tokens = (session.total_tokens ?? 0) + (span.total_tokens ?? 0);
    session.total_cost = (session.total_cost ?? 0) + (span.total_cost ?? 0);
    if (span.span_type === "agent" && !session.agent_name) {
      session.agent_name = span.name;
    }
    session.traceIdSet.add(span.trace_id);
    if (span.user_id) session.userIdSet.add(span.user_id);
    if (span.model_name) session.modelSet.add(span.model_name);
    sessions.set(span.session_id, session);
  }

  // 原发错误 = 自身 ERROR 且所有后代都不是 ERROR（decisions.md D2）。
  // 必须和详情页同一份实现：内联的「直接子级」判定只看一层，隔级错误链
  // （ERROR→OK→ERROR）会把冒泡的祖先误计为源头，列表与详情页数字对不上
  const errKind = classifyErrors(spans);
  for (const o of spans) {
    if (!o.session_id) continue;
    if (errKind.get(o.span_id) !== "primary") continue;
    const s = sessions.get(o.session_id);
    if (s) s.error_count += 1;
  }

  const q = filters.query.trim().toLowerCase();
  const items = [...sessions.values()]
    .map(({ userIdSet, modelSet, traceIdSet, ...session }) => ({
      ...session,
      trace_count: traceIdSet.size,
      trace_ids: [...traceIdSet],
      user_ids: [...userIdSet],
      models: [...modelSet],
    }))
    .filter((session) => {
      if (filters.agent.trim() && (session.agent_name ?? "") !== filters.agent.trim()) {
        return false;
      }
      if (!q) return true;
      return [
        session.session_id,
        session.agent_name ?? "",
        ...session.trace_ids,
        ...session.user_ids,
        ...session.models,
      ].some((value) => value.toLowerCase().includes(q));
    })
    .sort((a, b) => Date.parse(b.start_time) - Date.parse(a.start_time));
  return { items };
}

async function searchSessionsClientSide(
  config: ExplorerConfig,
  filters: SearchFilters,
  signal?: AbortSignal,
  onPartial?: (sessions: SessionSummary[]) => void,
): Promise<SearchResult<SessionSummary>> {
  // span 全量在手，子 agent 会话直接折（规则与服务端路径同）
  const fold = (obs: SpanSummary[]) =>
    foldChildSessions(aggregateSessions(obs, filters).items, childSessionsByTrace(obs));
  const { items: spans, truncated } = await searchSpans(
    config,
    { ...filters, query: "" },
    signal,
    onPartial
      ? (soFar, done) => {
          // 每页都重新聚合一次。几百行的重复聚合远比让用户干等几十秒划算
          if (!done) onPartial(fold(soFar));
        }
      : undefined,
  );
  return { items: fold(spans), truncated };
}

export async function searchSessionSpans(
  config: ExplorerConfig,
  sessionId: string,
  from: string,
  to: string,
  signal?: AbortSignal,
): Promise<SearchResult<SpanSummary>> {
  const validSessionId = assertValidSessionId(sessionId);
  return searchSpans(
    config,
    {
      ...defaultFilters(),
      from,
      to,
      sessionId: validSessionId,
    },
    signal,
  );
}

/** 单次 trace 请求的最大页数，防止异常游标把浏览器拖死。 */
const TRACE_PAGE_LIMIT = 200;
const TRACE_MAX_PAGES = 25;

/** Fetch all spans for a trace using bounded from/to parameters and next_span_cursor pagination. */
export async function getTrace(
  config: ExplorerConfig,
  traceId: string,
  signal?: AbortSignal,
  sessionId?: string,
  window?: { from?: string; to?: string },
): Promise<TraceDetail & { truncated?: boolean }> {
  const base = `/v1/traces/${encodeURIComponent(traceId)}`;
  const bounds = resolveBoundedTimeWindow({
    from: window?.from,
    to: window?.to,
  });
  const qs = new URLSearchParams({
    from: bounds.from,
    to: bounds.to,
    limit: String(TRACE_PAGE_LIMIT),
  });
  if (sessionId !== undefined) {
    qs.set("session_id", assertValidSessionId(sessionId));
  }
  const first = await request<TraceDetail>(
    config,
    "GET",
    `${base}?${qs}`,
    undefined,
    signal,
  );

  const spans = [...first.spans];
  let cursor = first.next_span_cursor ?? null;
  let pages = 1;

  while (cursor && pages < TRACE_MAX_PAGES) {
    qs.set("cursor", cursor);
    const page = await request<TraceDetail>(
      config,
      "GET",
      `${base}?${qs}`,
      undefined,
      signal,
    );
    spans.push(...page.spans);
    cursor = page.next_span_cursor ?? null;
    pages++;
  }

  // 走到上限还有游标，说明确实没取完 —— 让 UI 能如实告诉用户，而不是假装完整
  return { ...first, spans, truncated: cursor != null };
}

/** Load the complete session, including every detailed span, in one request. */
export async function getSession(
  config: ExplorerConfig,
  sessionId: string,
  signal?: AbortSignal,
): Promise<SessionDetail> {
  const validSessionId = assertValidSessionId(sessionId);
  return request<SessionDetail>(
    config,
    "GET",
    `/v1/sessions/${encodeURIComponent(validSessionId)}`,
    undefined,
    signal,
  );
}

export type RecordingBatch = {
  span_id: string;
  trace_id: string;
  start_time: string;
  batch_index?: number | null;
  attributes?: Record<string, string>;
  events: unknown[];
};

export type SessionRecording = {
  session_id: string;
  from: string;
  to: string;
  /** True when thelake hit the batch LIMIT; more recording may exist. */
  truncated?: boolean;
  batches: RecordingBatch[];
  events: unknown[];
};

/** Web session replay batches (`sp.observation.type=recording`) for a session. */
export async function getSessionRecording(
  config: ExplorerConfig,
  sessionId: string,
  signal?: AbortSignal,
  limit = 200,
): Promise<SessionRecording> {
  const validSessionId = assertValidSessionId(sessionId);
  const qs = new URLSearchParams({ limit: String(limit) });
  return request<SessionRecording>(
    config,
    "GET",
    `/v1/sessions/${encodeURIComponent(validSessionId)}/recording?${qs}`,
    undefined,
    signal,
  );
}

export async function getSpan(
  config: ExplorerConfig,
  spanId: string,
  from?: string,
  to?: string,
  signal?: AbortSignal,
  sessionId?: string,
): Promise<SpanDetail> {
  const bounds = resolveBoundedTimeWindow({ from, to });
  const qs = new URLSearchParams({ from: bounds.from, to: bounds.to });
  if (sessionId !== undefined) {
    qs.set("session_id", assertValidSessionId(sessionId));
  }
  return request(
    config,
    "GET",
    `/v1/spans/${encodeURIComponent(spanId)}?${qs}`,
    undefined,
    signal,
  );
}

export type TreeNode = SpanSummary & { children: TreeNode[] };

export function buildSpanTree(
  spans: SpanSummary[],
): TreeNode[] {
  const nodes = new Map<string, TreeNode>();
  const byTrace = new Map<string, SpanSummary[]>();
  for (const obs of spans) {
    nodes.set(obs.span_id, { ...obs, children: [] });
    const list = byTrace.get(obs.trace_id) ?? [];
    list.push(obs);
    byTrace.set(obs.trace_id, list);
  }
  const effectiveParentById = new Map<string, string>();
  for (const traceSpans of byTrace.values()) {
    const resolved = resolveTraceEffectiveParents(traceSpans, {
      getId: (s) => s.span_id,
      getParentId: (s) => s.parent_span_id,
      getAttributes: (s) => (s as Partial<SpanDetail>).attributes,
      compareChronologically: (a, b) => {
        const dt = Date.parse(a.start_time) - Date.parse(b.start_time);
        if (Number.isFinite(dt) && dt !== 0) return dt;
        return a.span_id.localeCompare(b.span_id);
      },
    });
    for (const [id, hit] of resolved.entries()) {
      effectiveParentById.set(id, hit.parentId);
    }
  }
  const roots: TreeNode[] = [];
  for (const node of nodes.values()) {
    const parentId = effectiveParentById.get(node.span_id) ?? null;
    if (parentId && nodes.has(parentId)) {
      nodes.get(parentId)!.children.push(node);
    } else {
      roots.push(node);
    }
  }
  const sortRec = (list: TreeNode[]) => {
    list.sort((a, b) => Date.parse(a.start_time) - Date.parse(b.start_time));
    for (const child of list) sortRec(child.children);
  };
  sortRec(roots);
  return roots;
}


export async function executeSqlQuery(sql: string, signal?: AbortSignal): Promise<SqlQueryResult> {
  if (sql.trim() === "") throw new Error("Enter a SQL query.");
  const body = await request<unknown>(loadConfig(), "POST", "/v1/query/sql", { sql }, signal);
  return parseSqlQueryResult(body);
}

export async function requestThelakeJson<T>(
  config: ExplorerConfig,
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  return request<T>(config, method, path, body, signal);
}

async function request<T>(
  config: ExplorerConfig,
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    await acquire();
    try {
      return await requestOnce<T>(config, method, path, body, signal);
    } catch (err) {
      const retryable =
        err instanceof ApiError &&
        err.status != null &&
        RETRY_STATUS.has(err.status) &&
        attempt < MAX_RETRY;
      if (!retryable) throw err;
      // 指数退避 + 抖动，避免整批请求同时回来再次打满
      await sleep(2 ** attempt * 250 + Math.random() * 200);
    } finally {
      release();
    }
  }
}
