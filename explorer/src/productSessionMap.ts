/**
 * Map thelake session / span facts into the product Sessions UI shapes
 * used by list rows and session technical summary.
 */

import type { SpanDetail, SessionDetail, SessionSummary } from "./api";
import { parseJsonAttr, plainText } from "./derive";
import type { FindingItem, FindingStatus } from "./productData";
import type { SessionTrajectory, TrajectoryTurn } from "./sessionTrajectory";
import {
  effectiveSpanType,
  normalizeSpanPayload,
  resolveComponentIdentity,
  spanLineageKey,
} from "./spanSemantics";

export type ProductListRow = {
  sessionId: string;
  summary: string;
  agent: string;
  date: string;
  time: string;
  observedAt: string;
  /** Span count from session summary (list has no trajectory yet). */
  nodeCount: number;
  errorCount: number;
  findingId?: string;
  findingStatus?: FindingStatus;
  findingStatuses?: FindingStatus[];
  findingCount: number;
};

export type FindingFilterKey = "needs-review" | "no-finding" | "confirmed" | "dismissed";

export const FINDING_FILTER_LABELS: Record<FindingFilterKey, string> = {
  "needs-review": "Needs review", "no-finding": "No finding", confirmed: "Confirmed", dismissed: "Dismissed",
};

export function parseFindingFilter(value = ""): Record<FindingFilterKey, boolean> {
  const keys = Object.keys(FINDING_FILTER_LABELS) as FindingFilterKey[];
  const selected = value.split(",").filter((key) => keys.includes(key as FindingFilterKey));
  const all = value !== "none" && selected.length === 0;
  return Object.fromEntries(keys.map((key) => [key, all || selected.includes(key)])) as Record<FindingFilterKey, boolean>;
}

export function serializeFindingFilter(filter: Record<FindingFilterKey, boolean>): string {
  const selected = (Object.keys(FINDING_FILTER_LABELS) as FindingFilterKey[]).filter((key) => filter[key]);
  return selected.length === 4 ? "" : selected.join(",") || "none";
}

export function findingFilterLabel(filter: Record<FindingFilterKey, boolean>): string {
  const labels = (Object.keys(FINDING_FILTER_LABELS) as FindingFilterKey[]).filter((key) => filter[key]).map((key) => FINDING_FILTER_LABELS[key]);
  return labels.length ? `${labels[0]}${labels.length > 1 ? ` +${labels.length - 1}` : ""}` : "None";
}

export function formatSessionClock(iso: string): { date: string; time: string } {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return { date: "—", time: "" };
  const date = d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  return { date, time };
}

export function formatDuration(start: string, end?: string | null): string {
  if (!end) return "—";
  const ms = Date.parse(end) - Date.parse(start);
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

export function formatTokens(n?: number | null): string {
  if (n == null || n === 0) return "—";
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(n);
}

/** Findings whose `session` field matches this session id. */
export function findingsForSession(
  sessionId: string,
  findings: Record<string, FindingItem>,
): FindingItem[] {
  return Object.values(findings).filter((f) => f.session === sessionId);
}

export function mapSessionToListRow(
  session: SessionSummary,
  findings: Record<string, FindingItem>,
): ProductListRow {
  const matched = findingsForSession(session.session_id, findings);
  const primary = matched[0];
  const { date, time } = formatSessionClock(session.start_time);
  const agent = session.agent_name?.trim() || "—";
  return {
    sessionId: session.session_id,
    summary: session.agent_name?.trim()
      ? `${session.agent_name.trim()} session`
      : "Captured session",
    agent,
    date,
    time,
    observedAt: session.start_time,
    nodeCount: session.span_count,
    errorCount: session.error_count,
    findingId: primary?.id,
    findingStatus: primary?.status,
    findingStatuses: [...new Set(matched.map((finding) => finding.status))],
    findingCount: matched.length,
  };
}

export function filterSessionRows(
  rows: ProductListRow[],
  opts: {
    agent: string | null;
    finding: Record<FindingFilterKey, boolean>;
  },
): ProductListRow[] {
  return rows.filter((row) => {
    if (opts.agent && row.agent !== opts.agent) return false;
    if (row.findingCount === 0) return opts.finding["no-finding"];
    // Multi-finding: include if any attached status is selected
    const statuses = row.findingStatuses ?? (row.findingStatus ? [row.findingStatus] : []);
    return statuses.some((status) => opts.finding[status]);
  });
}

/** OpenCode loads SKILL.md via the native `skill` tool. */
export function isSkillToolName(toolName: string): boolean {
  const n = toolName.trim().toLowerCase();
  return n === "skill" || n.endsWith(".skill") || n === "load_skill";
}

export function skillNameFromDetail(detail: SpanDetail | undefined): string | undefined {
  if (!detail?.attributes) return undefined;
  const raw = detail.attributes["sp.input"];
  if (!raw) return undefined;
  const parsed = parseJsonAttr<{ name?: unknown }>(raw);
  if (parsed && typeof parsed.name === "string" && parsed.name.trim()) {
    return parsed.name.trim();
  }
  return undefined;
}

export type ProductSessionTech = {
  model: string;
  duration: string;
  tokens: string;
  source: string;
  trace: string;
  outcome: string;
};

function turnTreeHasFailure(turns: TrajectoryTurn[] | undefined): boolean {
  if (!turns?.length) return false;
  for (const turn of turns) {
    if (turn.status === "Failed") return true;
    if (turn.rounds.some((r) => r.status === "Failed")) return true;
    if (turnTreeHasFailure(turn.nested)) return true;
  }
  return false;
}

function hasUnrecoveredSessionErrors(
  session: SessionDetail,
  trajectory?: SessionTrajectory | null,
): boolean {
  if (turnTreeHasFailure(trajectory?.turns)) return true;

  const spans = session.spans ?? [];
  if (spans.length === 0) return false;

  const byId = new Map(spans.map((s) => [s.span_id, s]));
  const details = new Map(spans.map((s) => [s.span_id, s]));

  for (const s of spans) {
    const eff = effectiveSpanType(s, s);
    if (eff === "http_body") continue;
    if ((eff === "agent" || eff === "generation") && s.status_code === "ERROR") {
      return true;
    }
    const identity = resolveComponentIdentity(s, s);
    const isRootOrServer = !s.parent_span_id || identity.spanKind === "SERVER";
    if (isRootOrServer) {
      const httpStatus = Number(s.attributes?.["http.response.status_code"]);
      if (s.status_code === "ERROR" || (Number.isFinite(httpStatus) && httpStatus >= 500)) {
        return true;
      }
    }
  }

  const orderedActs = spans
    .filter((s) => {
      const eff = effectiveSpanType(s, s);
      return eff === "tool" || eff === "retriever" || eff === "guardrail";
    })
    .sort((a, b) => Date.parse(a.start_time) - Date.parse(b.start_time));

  for (let i = 0; i < orderedActs.length; i++) {
    const act = orderedActs[i]!;
    if (act.status_code !== "ERROR") continue;
    const lineage = spanLineageKey(act, byId, details);
    const actName = normalizeSpanPayload(act, act).toolName ?? act.name;
    const recoveredInSameTurn = orderedActs.slice(i + 1).some((later) => {
      if (later.status_code === "ERROR") return false;
      if (spanLineageKey(later, byId, details) !== lineage) return false;
      const laterName = normalizeSpanPayload(later, later).toolName ?? later.name;
      return laterName === actName;
    });
    if (!recoveredInSameTurn) return true;
  }

  return false;
}

export function mapSessionTechnical(
  session: SessionDetail,
  listSummary?: SessionSummary | null,
  trajectory?: SessionTrajectory | null,
): ProductSessionTech {
  const model =
    listSummary?.models?.[0] ||
    trajectory?.narrative.find((n) => n.model)?.model ||
    trajectory?.turns[0]?.rounds.find((r) => r.model)?.model ||
    session.spans.find((s) => s.model_name)?.model_name ||
    "—";
  const start = listSummary?.start_time ?? session.from;
  const end = listSummary?.end_time ?? session.to;
  const fallbackSessionTokens =
    session.total_tokens != null
      ? session.total_tokens
      : session.input_tokens != null || session.output_tokens != null
        ? (session.input_tokens ?? 0) + (session.output_tokens ?? 0)
        : null;
  const totalTokens = listSummary?.total_tokens ?? fallbackSessionTokens;
  const tokens = formatTokens(totalTokens);
  const failed = hasUnrecoveredSessionErrors(session, trajectory);
  return {
    model: model || "—",
    duration: formatDuration(start, end),
    tokens,
    source: "thelake",
    trace: session.spans[0]?.trace_id ?? "—",
    outcome: failed ? "Completed with errors" : "Completed",
  };
}

/** @deprecated kept for attr helpers used by tests */
export function plainAttrText(detail: SpanDetail | undefined, key: string): string {
  if (!detail?.attributes) return "";
  const raw = detail.attributes[key];
  if (!raw) return "";
  const parsed = parseJsonAttr<unknown>(raw);
  return plainText(parsed ?? raw).trim();
}
