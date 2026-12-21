import type { SpanDetail, SpanEvent, SpanSummary } from "./api";
import {
  normalizeSpanPayloads,
  type NormalizedSpanPayloads,
} from "./payloadNormalizer";
import {
  isArexReplaySpan,
  resolveTraceEffectiveParents,
} from "./spUnifiedTrace";
import {
  coalesceHttpBodySpans,
  effectiveSpanType,
  formatHttpSpanDisplayTitle,
  nearestAgentAncestor,
  normalizeSpanPayload,
  parseJsonAttr,
  resolveComponentIdentity,
  resolveSpanIdentities,
  type SpanComponentIdentity,
} from "./spanSemantics";

export type E2eSpanInput = {
  trace_id: string;
  span_id: string;
  parent_span_id?: string | null;
  session_id?: string | null;
  name: string;
  span_type?: string | null;
  start_time?: string | null;
  end_time?: string | null;
  status_code?: string | null;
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
  attributes?: Record<string, string | undefined>;
  events?: SpanEvent[];
  resource_attributes?: Record<string, string | undefined>;
  app_id?: string | null;
  http_request_body?: string | null;
  http_response_body?: string | null;
  http_request_headers?: string | null;
  http_response_headers?: string | null;
};

export type E2eHttpFields = {
  method?: string;
  path?: string;
  url?: string;
  statusCode?: number;
  requestBody?: string;
  responseBody?: string;
  requestHeaders?: string;
  responseHeaders?: string;
  payloads?: NormalizedSpanPayloads;
  error: boolean;
};

type E2eGraphNodeBase = {
  id: string;
  traceId: string;
  title: string;
  subtitle: string;
  kindLabel?: string;
  error: boolean;
  parentId?: string;
  startTimeMs?: number;
  startTimeRaw?: string;
  isTurn?: boolean;
  turnIndex?: number;
  identity?: SpanComponentIdentity;
  serviceBadges?: string[];
  toolCallNames?: string[];
};

export type E2eGraphNode = E2eGraphNodeBase &
  (
    | { kind: "trace" }
    | { kind: "span"; spanId: string; http: E2eHttpFields }
  );

export type E2eForest = {
  roots: string[];
  nodes: E2eGraphNode[];
  foldedInternalCount: number;
  hiddenReplayCount?: number;
};

export type E2eSpanRef = { traceId: string; spanId: string };

export type E2eForestOptions = {
  showInternalSpans?: boolean;
  includeReplaySpans?: boolean;
  details?: Map<string, SpanDetail>;
};

/** A session forest with more graph nodes (traces + spans) than this starts collapsed. */
export const COLLAPSE_WHEN_SUBTREE_LARGER_THAN = 12;

export function traceNodeId(traceId: string): string {
  return `trace:${encodeURIComponent(traceId)}`;
}

export function spanNodeId(traceId: string, spanId: string): string {
  return `span:${encodeURIComponent(traceId)}:${encodeURIComponent(spanId)}`;
}

export function parseSpanNodeId(id: string | null | undefined): E2eSpanRef | undefined {
  const match = id?.match(/^span:([^:]+):([^:]+)$/);
  if (!match) return undefined;
  try {
    return {
      traceId: decodeURIComponent(match[1]!),
      spanId: decodeURIComponent(match[2]!),
    };
  } catch {
    return undefined;
  }
}

export function parseTraceNodeId(id: string | null | undefined): string | undefined {
  if (!id) return undefined;
  const match = id.match(/^trace:([^:]+)$/);
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return undefined;
  }
}

function cleanStringRecord(
  base?: Record<string, string | undefined>,
  override?: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const source of [base, override]) {
    if (!source) continue;
    for (const [key, value] of Object.entries(source)) {
      if (typeof value === "string") {
        out[key] = value;
      }
    }
  }
  return out;
}

export function toSpanDetail(
  span: E2eSpanInput,
  existingDetail?: SpanDetail | null,
): SpanDetail {
  return {
    span_id: span.span_id,
    parent_span_id: span.parent_span_id ?? existingDetail?.parent_span_id ?? null,
    trace_id: span.trace_id,
    session_id: span.session_id ?? existingDetail?.session_id ?? null,
    name: span.name,
    span_type: span.span_type ?? existingDetail?.span_type ?? "span",
    start_time: span.start_time ?? existingDetail?.start_time ?? "",
    end_time: span.end_time ?? existingDetail?.end_time ?? null,
    status_code: span.status_code ?? existingDetail?.status_code ?? "UNSET",
    status_message: span.status_message ?? existingDetail?.status_message ?? null,
    service_name: span.service_name ?? existingDetail?.service_name ?? null,
    span_kind: span.span_kind ?? existingDetail?.span_kind ?? null,
    model_name: span.model_name ?? existingDetail?.model_name ?? null,
    model_provider: span.model_provider ?? existingDetail?.model_provider ?? null,
    user_id: span.user_id ?? existingDetail?.user_id ?? null,
    input_tokens: span.input_tokens ?? existingDetail?.input_tokens ?? null,
    output_tokens: span.output_tokens ?? existingDetail?.output_tokens ?? null,
    total_tokens: span.total_tokens ?? existingDetail?.total_tokens ?? null,
    total_cost: span.total_cost ?? existingDetail?.total_cost ?? null,
    attributes: cleanStringRecord(existingDetail?.attributes, span.attributes),
    events: span.events ?? existingDetail?.events ?? [],
    resource_attributes:
      span.resource_attributes ?? existingDetail?.resource_attributes
        ? cleanStringRecord(
            existingDetail?.resource_attributes,
            span.resource_attributes,
          )
        : undefined,
    http_request_body: span.http_request_body ?? existingDetail?.http_request_body ?? null,
    http_response_body: span.http_response_body ?? existingDetail?.http_response_body ?? null,
    http_request_headers:
      span.http_request_headers ?? existingDetail?.http_request_headers ?? null,
    http_response_headers:
      span.http_response_headers ?? existingDetail?.http_response_headers ?? null,
  };
}

function stringAttr(
  attributes: Record<string, string | undefined> | undefined,
  key: string,
): string | undefined {
  const value = attributes?.[key];
  if (value == null || value === "") return undefined;
  return value;
}

function parseStatus(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const code = Number(raw);
  if (!Number.isInteger(code)) return undefined;
  return code;
}

export function httpFields(span: E2eSpanInput): E2eHttpFields {
  const method =
    stringAttr(span.attributes, "http.request.method") ??
    stringAttr(span.attributes, "http.method");
  const url =
    stringAttr(span.attributes, "url.full") ??
    stringAttr(span.attributes, "http.url");
  let path =
    stringAttr(span.attributes, "http.request.path") ??
    stringAttr(span.attributes, "url.path") ??
    stringAttr(span.attributes, "http.target");
  if (!path && url) {
    try {
      const parsed = new URL(url);
      path = parsed.pathname + (parsed.search || "");
    } catch {
      path = url;
    }
  }
  if (!path) {
    path = stringAttr(span.attributes, "http.route");
  }
  const statusCode = parseStatus(
    stringAttr(span.attributes, "http.response.status_code") ??
      stringAttr(span.attributes, "http.status_code"),
  );
  const payloads = normalizeSpanPayloads(span);
  const requestBody =
    payloads.http.requestBody.status === "present" && payloads.http.requestBody.value !== null
      ? payloads.http.requestBody.value
      : undefined;
  const responseBody =
    payloads.http.responseBody.status === "present" && payloads.http.responseBody.value !== null
      ? payloads.http.responseBody.value
      : undefined;
  const requestHeaders =
    payloads.http.requestHeaders.status === "present" &&
    payloads.http.requestHeaders.value !== null
      ? payloads.http.requestHeaders.value
      : undefined;
  const responseHeaders =
    payloads.http.responseHeaders.status === "present" &&
    payloads.http.responseHeaders.value !== null
      ? payloads.http.responseHeaders.value
      : undefined;
  const httpError = statusCode != null && statusCode >= 400;
  const error = (span.status_code ?? "").toUpperCase() === "ERROR" || httpError;
  return {
    method,
    path,
    url,
    statusCode,
    requestBody,
    responseBody,
    requestHeaders,
    responseHeaders,
    payloads,
    error,
  };
}

function timeValue(value: string | null | undefined): number {
  if (!value) return Number.POSITIVE_INFINITY;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
}

function compareSpansChronologically(a: E2eSpanInput, b: E2eSpanInput): number {
  const ta = timeValue(a.start_time);
  const tb = timeValue(b.start_time);
  if (ta !== tb) return ta - tb;
  const sa = a.start_time ?? "";
  const sb = b.start_time ?? "";
  if (sa !== sb) return sa < sb ? -1 : 1;
  return a.span_id < b.span_id ? -1 : a.span_id > b.span_id ? 1 : 0;
}

function formatSpanDuration(span: E2eSpanInput): string {
  if (!span.start_time || !span.end_time) return "";
  const ms = Date.parse(span.end_time) - Date.parse(span.start_time);
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function uniqueSpans<T extends E2eSpanInput>(spans: T[]): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const span of spans) {
    const id = spanNodeId(span.trace_id, span.span_id);
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(span);
  }
  return unique;
}

const WORKFLOW_METADATA_KEYS = new Set([
  "langgraph_node",
  "sp.metadata.langgraph_node",
  "langgraph_step",
  "sp.metadata.langgraph_step",
  "langgraph_triggers",
  "sp.metadata.langgraph_triggers",
  "traceloop.entity.name",
  "traceloop.span.kind",
  "traceloop.workflow.name",
  "openinference.span.kind",
  "ai.telemetry.functionId",
]);

const SEMANTIC_EXACT_ATTR_KEYS = new Set([
  "sp.input",
  "sp.output",
  "input.value",
  "output.value",
  "model_name",
  "sp.tool.name",
  "sp.tool.call_names",
  "error.type",
]);

const SEMANTIC_ATTR_PREFIXES = [
  "http.",
  "url.",
  "db.",
  "rpc.",
  "messaging.",
  "mcp.",
  "sp.mcp.",
  "peer.",
  "gen_ai.input.",
  "gen_ai.output.",
  "gen_ai.prompt",
  "gen_ai.completion",
  "gen_ai.system",
  "gen_ai.tool.",
  "gen_ai.request.",
  "gen_ai.response.",
  "gen_ai.agent.",
  "gen_ai.data_source.",
  "gen_ai.embeddings.",
  "llm.",
  "retrieval.",
  "embedding.",
  "reranker.",
  "tool.",
  "ai.prompt",
  "ai.response",
  "ai.toolCall",
  "ai.model",
  "ai.settings",
  "traceloop.entity.",
];

export function isFoldableInternalSpan(
  span: E2eSpanInput,
  detail?: SpanDetail | null,
  hasParentInTrace = false,
  hasChildInTrace = false,
): boolean {
  if (!hasParentInTrace || !hasChildInTrace) return false;

  const hasTelemetryMetadata =
    Boolean(span.span_type) ||
    Boolean(span.span_kind) ||
    Boolean(detail?.span_kind) ||
    Object.keys(span.attributes ?? {}).length > 0 ||
    Object.keys(detail?.attributes ?? {}).length > 0 ||
    Object.keys(span.resource_attributes ?? {}).length > 0 ||
    Object.keys(detail?.resource_attributes ?? {}).length > 0;
  if (!hasTelemetryMetadata) return false;

  const detailObj = toSpanDetail(span, detail);
  if (isArexReplaySpan(detailObj)) return false;
  if (effectiveSpanType(detailObj, detailObj) !== "span") return false;

  const identity = resolveComponentIdentity(detailObj, detailObj);
  if (identity.spanKind !== "INTERNAL") return false;
  if (
    identity.domain === "http" ||
    identity.domain === "db" ||
    identity.domain === "rpc" ||
    identity.domain === "messaging" ||
    identity.domain === "mcp" ||
    identity.domain === "ui"
  ) {
    return false;
  }

  if ((detailObj.status_code ?? "").toUpperCase() === "ERROR") return false;
  if (
    detailObj.events.some(
      (ev) => ev.name === "exception" || ev.name.toLowerCase().includes("error"),
    )
  ) {
    return false;
  }
  if (detailObj.events.some((ev) => ev.name.startsWith("gen_ai."))) {
    return false;
  }

  const attrs = detailObj.attributes;
  const genAiOp = attrs["gen_ai.operation.name"]?.trim();
  if (genAiOp && genAiOp !== "agent_step") {
    return false;
  }
  const opName = attrs["operation_name"]?.trim();
  if (opName && opName !== "agent_step") {
    return false;
  }

  for (const [key, val] of Object.entries(attrs)) {
    if (!val) continue;
    if (WORKFLOW_METADATA_KEYS.has(key)) return false;
    if (SEMANTIC_EXACT_ATTR_KEYS.has(key)) return false;
    if (SEMANTIC_ATTR_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      return false;
    }
  }

  return true;
}

function isFoldableObiTransportSubspan(
  span: SpanDetail,
  parentSpan: SpanDetail | undefined,
  hasParentInTrace: boolean,
  hasChildInTrace: boolean,
): boolean {
  if (!hasParentInTrace || hasChildInTrace || !parentSpan) return false;
  if (span.name !== "in queue" && span.name !== "processing") return false;
  const parentIdentity = resolveComponentIdentity(parentSpan, parentSpan);
  if (parentIdentity.spanKind !== "SERVER") return false;
  return isFoldableInternalSpan(span, span, true, true);
}

function spanDepthInTrace(
  traceId: string,
  spanId: string,
  parentByKey: Map<string, string | undefined>,
): number {
  let depth = 0;
  const visited = new Set<string>([spanId]);
  let cur = parentByKey.get(`${traceId}:${spanId}`);
  while (cur && !visited.has(cur)) {
    visited.add(cur);
    depth += 1;
    cur = parentByKey.get(`${traceId}:${cur}`);
  }
  return depth;
}

function wouldIntroduceCycle(
  traceId: string,
  orphanId: string,
  candidateId: string,
  parentByKey: Map<string, string | undefined>,
): boolean {
  if (orphanId === candidateId) return true;
  const visited = new Set<string>([orphanId]);
  let cur: string | undefined = candidateId;
  while (cur) {
    if (visited.has(cur)) return true;
    visited.add(cur);
    cur = parentByKey.get(`${traceId}:${cur}`);
  }
  return false;
}

function candidateTier(span: SpanDetail, identity: SpanComponentIdentity): number {
  const eff = effectiveSpanType(span, span);
  if (eff === "tool") return 1;
  if (identity.spanKind === "CLIENT" || identity.spanKind === "PRODUCER") return 1;
  if (eff === "generation" || eff === "chain" || eff === "retriever") return 2;
  if (eff === "agent") return 3;
  if (identity.spanKind === "SERVER" || identity.spanKind === "CONSUMER") return 4;
  return 5;
}

export function inferOrphanParentSpanId(
  orphan: E2eSpanInput,
  rows: E2eSpanInput[],
  parentByKey?: Map<string, string | undefined>,
): string | undefined {
  const orphanDetail = toSpanDetail(orphan);
  const start = timeValue(orphanDetail.start_time);
  if (!Number.isFinite(start)) return undefined;
  const parsedEnd = timeValue(orphanDetail.end_time);
  const end = Number.isFinite(parsedEnd) ? parsedEnd : start;

  const effectiveParentMap = parentByKey ?? new Map<string, string | undefined>();
  const candidates: Array<{
    spanId: string;
    tier: number;
    duration: number;
    depth: number;
    isTool: boolean;
  }> = [];

  for (const row of rows) {
    if (row.span_id === orphan.span_id) continue;
    if (row.trace_id !== orphan.trace_id) continue;

    const candDetail = toSpanDetail(row);
    const candEff = effectiveSpanType(candDetail, candDetail);
    if (candEff === "http_body") continue;

    if (
      wouldIntroduceCycle(
        orphan.trace_id,
        orphan.span_id,
        row.span_id,
        effectiveParentMap,
      )
    ) {
      continue;
    }

    const rStart = timeValue(candDetail.start_time);
    const rEnd = timeValue(candDetail.end_time);
    if (!Number.isFinite(rStart) || !Number.isFinite(rEnd)) continue;

    if (start >= rStart - 50 && end <= rEnd + 150) {
      const candIdentity = resolveComponentIdentity(candDetail, candDetail);
      const duration = Math.max(0, rEnd - rStart);
      const depth = spanDepthInTrace(
        orphan.trace_id,
        row.span_id,
        effectiveParentMap,
      );
      candidates.push({
        spanId: row.span_id,
        tier: candidateTier(candDetail, candIdentity),
        duration,
        depth,
        isTool: candEff === "tool",
      });
    }
  }

  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.duration !== b.duration) return a.duration - b.duration;
    if (a.depth !== b.depth) return b.depth - a.depth;
    if (a.isTool !== b.isTool) return a.isTool ? -1 : 1;
    return a.spanId < b.spanId ? -1 : a.spanId > b.spanId ? 1 : 0;
  });
  return candidates[0]?.spanId;
}

function sanitizeTraceCycles(
  traceId: string,
  traceSpans: SpanDetail[],
  parentByKey: Map<string, string | undefined>,
): void {
  const byId = new Map(traceSpans.map((s) => [s.span_id, s]));
  const state = new Map<string, 0 | 1 | 2>();

  for (const span of traceSpans) {
    if ((state.get(span.span_id) ?? 0) !== 0) continue;

    const chain: string[] = [];
    const indexInChain = new Map<string, number>();
    let cur: string | undefined = span.span_id;

    while (cur) {
      const st = state.get(cur) ?? 0;
      if (st === 2) break;
      if (st === 1) {
        const cycleStart = indexInChain.get(cur) ?? 0;
        const cycleIds = chain.slice(cycleStart);
        cycleIds.sort((idA, idB) => {
          const sa = byId.get(idA)!;
          const sb = byId.get(idB)!;
          return compareSpansChronologically(sa, sb);
        });
        const earliestInCycle = cycleIds[0];
        if (earliestInCycle) {
          parentByKey.set(`${traceId}:${earliestInCycle}`, undefined);
        }
        break;
      }
      state.set(cur, 1);
      indexInChain.set(cur, chain.length);
      chain.push(cur);
      cur = parentByKey.get(`${traceId}:${cur}`);
    }

    for (const id of chain) {
      state.set(id, 2);
    }
  }
}

type PreparedTree<T extends E2eSpanInput> = {
  coalescedInputs: T[];
  mergedBodyParentKeys: Set<string>;
  detailsByKey: Map<string, SpanDetail>;
  rawParentByKey: Map<string, string | undefined>;
  effectiveParentByKey: Map<string, string | undefined>;
  visibleInputs: T[];
  foldedKeys: Set<string>;
  hiddenReplayCount: number;
  identitiesByKey: Map<string, SpanComponentIdentity>;
};

function prepareTree<T extends E2eSpanInput>(
  rawSpans: T[],
  options?: E2eForestOptions,
): PreparedTree<T> {
  const deduped = uniqueSpans(rawSpans);
  const inputByKey = new Map<string, T>();
  const allInitialDetails: SpanDetail[] = [];

  for (const item of deduped) {
    const key = `${item.trace_id}:${item.span_id}`;
    inputByKey.set(key, item);
    allInitialDetails.push(toSpanDetail(item, options?.details?.get(item.span_id)));
  }

  const includeReplay = Boolean(options?.includeReplaySpans);
  const replayKeys = new Set<string>();
  const addReplayKey = (traceId: string, spanId: string) => {
    replayKeys.add(`${traceId}:${spanId}`);
    if (/^[0-9a-fA-F]{16}$/.test(spanId)) {
      replayKeys.add(`${traceId}:${spanId.toLowerCase()}`);
    }
  };
  const hasReplayKey = (traceId: string, spanId: string) => {
    const trimmed = spanId.trim();
    if (!trimmed) return false;
    if (replayKeys.has(`${traceId}:${trimmed}`)) return true;
    return /^[0-9a-fA-F]{16}$/.test(trimmed) && replayKeys.has(`${traceId}:${trimmed.toLowerCase()}`);
  };
  let hiddenReplayCount = 0;
  for (const d of allInitialDetails) {
    if (isArexReplaySpan(d)) {
      addReplayKey(d.trace_id, d.span_id);
      if (!includeReplay && effectiveSpanType(d, d) !== "http_body") {
        hiddenReplayCount += 1;
      }
    }
  }

  const initialDetails = includeReplay
    ? allInitialDetails
    : allInitialDetails.filter((d) => {
        if (hasReplayKey(d.trace_id, d.span_id)) return false;
        if (
          effectiveSpanType(d, d) === "http_body" &&
          d.parent_span_id &&
          hasReplayKey(d.trace_id, d.parent_span_id)
        ) {
          return false;
        }
        return true;
      });

  const mergedBodyParentKeys = new Set<string>();
  for (const d of initialDetails) {
    if (effectiveSpanType(d, d) === "http_body" && d.parent_span_id) {
      mergedBodyParentKeys.add(`${d.trace_id}:${d.parent_span_id}`);
    }
  }

  const initialByTrace = new Map<string, SpanDetail[]>();
  for (const d of initialDetails) {
    const list = initialByTrace.get(d.trace_id) ?? [];
    list.push(d);
    initialByTrace.set(d.trace_id, list);
  }

  const detailsByKey = new Map<string, SpanDetail>();
  const coalescedInputs: T[] = [];

  for (const [traceId, traceList] of initialByTrace.entries()) {
    const coalesced = coalesceHttpBodySpans(traceList, options?.details);
    for (const d of coalesced.spans) {
      const mergedDetail = coalesced.details.get(d.span_id) ?? d;
      const key = `${traceId}:${d.span_id}`;
      const safeDetail: SpanDetail = { ...mergedDetail, trace_id: traceId };
      detailsByKey.set(key, safeDetail);
      const original = inputByKey.get(key);
      if (original) {
        if (mergedBodyParentKeys.has(key) || options?.details?.has(d.span_id)) {
          coalescedInputs.push({
            ...original,
            attributes: safeDetail.attributes,
            events: safeDetail.events,
          });
        } else {
          coalescedInputs.push(original);
        }
      }
    }
  }

  const spansByTrace = new Map<string, SpanDetail[]>();
  for (const d of detailsByKey.values()) {
    const list = spansByTrace.get(d.trace_id) ?? [];
    list.push(d);
    spansByTrace.set(d.trace_id, list);
  }

  const rawParentByKey = new Map<string, string | undefined>();
  for (const [traceId, traceSpans] of spansByTrace.entries()) {
    const resolvedParents = resolveTraceEffectiveParents(traceSpans, {
      getId: (s) => s.span_id,
      getParentId: (s) => s.parent_span_id,
      getAttributes: (s) => s.attributes,
      compareChronologically: compareSpansChronologically,
    });
    for (const s of traceSpans) {
      rawParentByKey.set(
        `${traceId}:${s.span_id}`,
        resolvedParents.get(s.span_id)?.parentId,
      );
    }
  }

  for (const [traceId, traceSpans] of spansByTrace.entries()) {
    if (traceSpans.length <= 1) continue;
    const idsInTrace = new Set(traceSpans.map((s) => s.span_id));
    const sorted = [...traceSpans].sort(compareSpansChronologically);
    const earliestId = sorted[0]?.span_id;

    for (const s of sorted) {
      const key = `${traceId}:${s.span_id}`;
      if (rawParentByKey.get(key)) continue;
      const trimmedExplicitParent = s.parent_span_id?.trim() ?? "";
      const hasValidExplicitParentId =
        Boolean(trimmedExplicitParent) && !/^0{16}$/.test(trimmedExplicitParent);
      const missingExplicitParent =
        hasValidExplicitParentId && !idsInTrace.has(trimmedExplicitParent);
      const selfIdentity = resolveComponentIdentity(s, s);
      const secondaryServerOrphan =
        !hasValidExplicitParentId &&
        s.span_id !== earliestId &&
        selfIdentity.spanKind === "SERVER";
      if (!missingExplicitParent && !secondaryServerOrphan) continue;

      const inferred = inferOrphanParentSpanId(s, traceSpans, rawParentByKey);
      if (inferred) {
        rawParentByKey.set(key, inferred);
      }
    }
    sanitizeTraceCycles(traceId, traceSpans, rawParentByKey);
  }

  const identitiesByKey = resolveSpanIdentities(
    [...detailsByKey.values()],
    undefined,
    rawParentByKey,
  );

  const rawChildrenByKey = new Map<string, string[]>();
  for (const d of detailsByKey.values()) {
    const key = `${d.trace_id}:${d.span_id}`;
    const parentId = rawParentByKey.get(key);
    if (!parentId) continue;
    const parentKey = `${d.trace_id}:${parentId}`;
    const list = rawChildrenByKey.get(parentKey) ?? [];
    list.push(d.span_id);
    rawChildrenByKey.set(parentKey, list);
  }

  const foldedKeys = new Set<string>();
  for (const d of detailsByKey.values()) {
    const original = inputByKey.get(`${d.trace_id}:${d.span_id}`);
    const key = `${d.trace_id}:${d.span_id}`;
    const parentId = rawParentByKey.get(key);
    const hasParent = Boolean(parentId);
    const hasChild = (rawChildrenByKey.get(key)?.length ?? 0) > 0;
    const parentDetail = parentId ? detailsByKey.get(`${d.trace_id}:${parentId}`) : undefined;

    if (
      isFoldableInternalSpan(original ?? d, d, hasParent, hasChild) ||
      isFoldableObiTransportSubspan(d, parentDetail, hasParent, hasChild)
    ) {
      foldedKeys.add(key);
    }
  }

  const showInternal = Boolean(options?.showInternalSpans);
  const visibleInputs = showInternal
    ? coalescedInputs
    : coalescedInputs.filter((s) => !foldedKeys.has(`${s.trace_id}:${s.span_id}`));

  const effectiveParentByKey = new Map<string, string | undefined>();
  for (const s of visibleInputs) {
    const key = `${s.trace_id}:${s.span_id}`;
    let curParent = rawParentByKey.get(key);
    if (!showInternal) {
      const visited = new Set<string>([s.span_id]);
      while (curParent && !visited.has(curParent)) {
        visited.add(curParent);
        const parentKey = `${s.trace_id}:${curParent}`;
        if (!foldedKeys.has(parentKey)) break;
        curParent = rawParentByKey.get(parentKey);
      }
    }
    effectiveParentByKey.set(key, curParent);
  }

  return {
    coalescedInputs,
    mergedBodyParentKeys,
    detailsByKey,
    rawParentByKey,
    effectiveParentByKey,
    visibleInputs,
    foldedKeys,
    hiddenReplayCount,
    identitiesByKey,
  };
}

function extractSubAgentName(
  span: SpanDetail,
  parentSpan: SpanDetail | undefined,
): string {
  const explicit =
    span.attributes["gen_ai.agent.name"]?.trim() ||
    span.attributes["sp.agent.name"]?.trim() ||
    span.attributes["agent.name"]?.trim();
  if (explicit) return explicit;

  if (parentSpan) {
    const rawArgs =
      parentSpan.attributes["gen_ai.tool.call.arguments"] ||
      parentSpan.attributes["sp.input"] ||
      parentSpan.attributes["ai.toolCall.args"] ||
      parentSpan.attributes["tool.parameters"];
    const parsed = parseJsonAttr(rawArgs);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const entries = new Map(Object.entries(parsed));
      for (const field of [
        "subagent_type",
        "agent",
        "agent_name",
        "agentName",
        "recipient",
        "name",
      ]) {
        const val = entries.get(field);
        if (typeof val === "string" && val.trim()) return val.trim();
      }
    }
    const parentTool =
      parentSpan.attributes["gen_ai.tool.name"]?.trim() ||
      parentSpan.attributes["sp.tool.name"]?.trim();
    if (parentTool && parentTool !== "task") return parentTool;
  }

  const cleaned = span.name
    .replace(/^invoke_agent\s+/i, "")
    .replace(/^create_agent\s+/i, "")
    .trim();
  if (
    cleaned &&
    cleaned !== "opencode.turn" &&
    cleaned !== "pi.turn" &&
    cleaned !== "invoke_agent"
  ) {
    return cleaned;
  }
  return "sub-agent";
}

function hasIntrinsicSpanError(span: SpanDetail): boolean {
  if ((span.status_code ?? "").toUpperCase() === "ERROR") return true;
  const http = httpFields(span);
  if (http.statusCode !== undefined && http.statusCode >= 400) return true;
  const norm = normalizeSpanPayload(span, span);
  return Boolean(norm.errorText);
}

function collectDescendantsInTrace(
  rootSpanId: string,
  childrenBySpanId: Map<string, string[]>,
): string[] {
  const out: string[] = [];
  const queue = [...(childrenBySpanId.get(rootSpanId) ?? [])];
  const visited = new Set<string>([rootSpanId]);
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    out.push(id);
    for (const childId of childrenBySpanId.get(id) ?? []) {
      if (!visited.has(childId)) queue.push(childId);
    }
  }
  return out;
}

function hasUnrecoveredErrorInScope(
  rootSpan: SpanDetail,
  descendantSpans: SpanDetail[],
): boolean {
  if (hasIntrinsicSpanError(rootSpan)) return true;
  if (descendantSpans.length === 0) return false;

  const sorted = [...descendantSpans].sort(compareSpansChronologically);
  const lastToolOutcome = new Map<string, boolean>();
  let nonToolError = false;

  for (const d of sorted) {
    const eff = effectiveSpanType(d, d);
    const failed = hasIntrinsicSpanError(d);
    if (eff === "tool") {
      const norm = normalizeSpanPayload(d, d);
      const toolKey = norm.toolName || d.name || d.span_id;
      lastToolOutcome.set(toolKey, failed);
    } else if (eff === "span" && httpFields(d).statusCode !== undefined) {
      const parentToolId = d.parent_span_id;
      const parentIsInScopeTool = sorted.some(
        (cand) => cand.span_id === parentToolId && effectiveSpanType(cand, cand) === "tool",
      );
      if (!parentIsInScopeTool && failed) {
        nonToolError = true;
      }
    } else if (failed) {
      nonToolError = true;
    }
  }

  if (nonToolError) return true;
  for (const failed of lastToolOutcome.values()) {
    if (failed) return true;
  }
  return false;
}

export function buildE2eForest(
  spans: E2eSpanInput[],
  options?: E2eForestOptions,
): E2eForest {
  const prepared = prepareTree(spans, options);
  const {
    detailsByKey,
    rawParentByKey,
    effectiveParentByKey,
    visibleInputs,
    foldedKeys,
    hiddenReplayCount,
    identitiesByKey,
  } = prepared;

  const rawByTrace = new Map<string, Map<string, SpanDetail>>();
  const rawChildrenByTrace = new Map<string, Map<string, string[]>>();

  for (const d of detailsByKey.values()) {
    let traceMap = rawByTrace.get(d.trace_id);
    if (!traceMap) {
      traceMap = new Map();
      rawByTrace.set(d.trace_id, traceMap);
    }
    const parentOverride = rawParentByKey.get(`${d.trace_id}:${d.span_id}`) ?? null;
    traceMap.set(d.span_id, { ...d, parent_span_id: parentOverride });

    if (parentOverride) {
      let cMap = rawChildrenByTrace.get(d.trace_id);
      if (!cMap) {
        cMap = new Map();
        rawChildrenByTrace.set(d.trace_id, cMap);
      }
      const list = cMap.get(parentOverride) ?? [];
      list.push(d.span_id);
      cMap.set(parentOverride, list);
    }
  }

  const topLevelTurnSpans: SpanDetail[] = [];
  const agentParentByKey = new Map<string, SpanSummary | null>();

  for (const d of detailsByKey.values()) {
    const eff = effectiveSpanType(d, d);
    if (eff !== "agent") continue;
    const key = `${d.trace_id}:${d.span_id}`;
    const traceMap = rawByTrace.get(d.trace_id)!;
    const spanWithResolvedParent = traceMap.get(d.span_id)!;
    const ancestorAgent = nearestAgentAncestor(spanWithResolvedParent, traceMap, traceMap);
    agentParentByKey.set(key, ancestorAgent);
    if (!ancestorAgent) {
      topLevelTurnSpans.push(d);
    }
  }

  topLevelTurnSpans.sort((a, b) => {
    const cmp = compareSpansChronologically(a, b);
    if (cmp !== 0) return cmp;
    return a.trace_id < b.trace_id ? -1 : a.trace_id > b.trace_id ? 1 : 0;
  });

  const turnIndexByKey = new Map<string, number>();
  topLevelTurnSpans.forEach((turnSpan, idx) => {
    turnIndexByKey.set(`${turnSpan.trace_id}:${turnSpan.span_id}`, idx + 1);
  });

  const visibleByTrace = new Map<string, E2eSpanInput[]>();
  for (const s of visibleInputs) {
    const list = visibleByTrace.get(s.trace_id) ?? [];
    list.push(s);
    visibleByTrace.set(s.trace_id, list);
  }

  const traceEntries = [...visibleByTrace.entries()].map(([traceId, list]) => {
    const sorted = [...list].sort(compareSpansChronologically);
    const first = sorted[0];
    return {
      traceId,
      spans: sorted,
      startMs: timeValue(first?.start_time),
      startRaw: first?.start_time ?? "",
    };
  });

  traceEntries.sort((a, b) => {
    if (a.startMs !== b.startMs) return a.startMs - b.startMs;
    if (a.startRaw !== b.startRaw) return a.startRaw < b.startRaw ? -1 : 1;
    return a.traceId.localeCompare(b.traceId);
  });

  const roots: string[] = [];
  const traceNodes: E2eGraphNode[] = [];
  const spanNodes: E2eGraphNode[] = [];

  for (const entry of traceEntries) {
    const { traceId, spans: traceVisibleSpans, startMs, startRaw } = entry;
    const tId = traceNodeId(traceId);
    roots.push(tId);

    const traceRawMap = rawByTrace.get(traceId) ?? new Map<string, SpanDetail>();
    const traceRawChildren = rawChildrenByTrace.get(traceId) ?? new Map<string, string[]>();

    const visibleChildrenByParent = new Map<string, E2eSpanInput[]>();
    const traceRootSpans: E2eSpanInput[] = [];

    for (const s of traceVisibleSpans) {
      const key = `${traceId}:${s.span_id}`;
      const effParent = effectiveParentByKey.get(key);
      if (effParent) {
        const list = visibleChildrenByParent.get(effParent) ?? [];
        list.push(s);
        visibleChildrenByParent.set(effParent, list);
      } else {
        traceRootSpans.push(s);
      }
    }

    traceRootSpans.sort(compareSpansChronologically);
    for (const kids of visibleChildrenByParent.values()) {
      kids.sort(compareSpansChronologically);
    }

    const allRawTraceSpans = [...traceRawMap.values()];
    const traceError = allRawTraceSpans.some((rawSpan) => {
      const eff = effectiveSpanType(rawSpan, rawSpan);
      if (eff === "agent" && !agentParentByKey.get(`${traceId}:${rawSpan.span_id}`)) {
        const descIds = collectDescendantsInTrace(rawSpan.span_id, traceRawChildren);
        const descSpans = descIds
          .map((id) => traceRawMap.get(id))
          .filter((x): x is SpanDetail => Boolean(x));
        return hasUnrecoveredErrorInScope(rawSpan, descSpans);
      }
      return hasIntrinsicSpanError(rawSpan);
    });

    const distinctServices: string[] = [];
    for (const rawSpan of [...allRawTraceSpans].sort(compareSpansChronologically)) {
      const id = identitiesByKey.get(`${traceId}:${rawSpan.span_id}`);
      if (
        id &&
        id.serviceName !== "unknown-service" &&
        !distinctServices.includes(id.serviceName)
      ) {
        distinctServices.push(id.serviceName);
      }
    }

    const firstRoot = traceRootSpans[0] ?? traceVisibleSpans[0];
    const firstRootDetail = firstRoot
      ? detailsByKey.get(`${traceId}:${firstRoot.span_id}`) ?? toSpanDetail(firstRoot)
      : undefined;
    const firstRootHttp = firstRootDetail ? httpFields(firstRootDetail) : undefined;
    const traceSummaryParts: string[] = [];
    if (firstRootDetail && effectiveSpanType(firstRootDetail, firstRootDetail) === "ui_action") {
      traceSummaryParts.push(
        formatHttpSpanDisplayTitle(firstRootDetail, firstRootDetail),
      );
    } else if (firstRootHttp?.method || firstRootHttp?.path) {
      traceSummaryParts.push(
        formatHttpSpanDisplayTitle(firstRootDetail!, firstRootDetail!),
      );
      if (firstRootHttp.statusCode != null) {
        traceSummaryParts.push(String(firstRootHttp.statusCode));
      }
    } else {
      traceSummaryParts.push(
        `${traceVisibleSpans.length} ${traceVisibleSpans.length === 1 ? "span" : "spans"}`,
      );
    }

    traceNodes.push({
      id: tId,
      kind: "trace",
      kindLabel: "Trace",
      traceId,
      title: `Trace ${traceId.slice(0, 8)}`,
      subtitle: traceSummaryParts.join(" · "),
      error: traceError,
      startTimeMs: startMs,
      startTimeRaw: startRaw,
      serviceBadges: distinctServices,
    });

    const buildSpanSubtree = (spanInput: E2eSpanInput, parentNodeId: string): void => {
      const key = `${traceId}:${spanInput.span_id}`;
      const detail = detailsByKey.get(key) ?? toSpanDetail(spanInput);
      const identity =
        identitiesByKey.get(key) ?? resolveComponentIdentity(detail, detail);
      const effType = effectiveSpanType(detail, detail);
      const norm = normalizeSpanPayload(detail, detail);
      const http = httpFields(detail);
      const duration = formatSpanDuration(detail);
      const directVisibleKids = visibleChildrenByParent.get(spanInput.span_id) ?? [];
      const nodeId = spanNodeId(traceId, detail.span_id);

      let kindLabel = "Span";
      let title = detail.name || detail.span_id;
      let subtitle = duration;
      let isTurn = false;
      let turnIndex: number | undefined;
      let toolCallNames: string[] | undefined;

      const assignedTurnIdx = turnIndexByKey.get(key);
      if (effType === "agent" && assignedTurnIdx !== undefined) {
        isTurn = true;
        turnIndex = assignedTurnIdx;
        kindLabel = "Turn";
        title = `Turn ${assignedTurnIdx}`;

        const descIds = collectDescendantsInTrace(detail.span_id, traceRawChildren);
        let llmCount = 0;
        let toolCount = 0;
        const turnTools: string[] = [];

        for (const descId of descIds) {
          const descSpan = traceRawMap.get(descId);
          if (!descSpan) continue;
          const ownerAgent = nearestAgentAncestor(descSpan, traceRawMap, traceRawMap);
          if (ownerAgent && ownerAgent.span_id !== detail.span_id) continue;
          const dEff = effectiveSpanType(descSpan, descSpan);
          if (dEff === "generation") {
            llmCount += 1;
          } else if (dEff === "tool") {
            toolCount += 1;
            const dNorm = normalizeSpanPayload(descSpan, descSpan);
            const tName =
              dNorm.toolName ||
              descSpan.attributes["gen_ai.tool.name"] ||
              descSpan.attributes["sp.tool.name"] ||
              descSpan.name.replace(/^execute_tool\s+/i, "");
            if (tName && !turnTools.includes(tName)) {
              turnTools.push(tName);
            }
          }
        }

        const stepParts: string[] = [];
        if (llmCount > 0) {
          stepParts.push(`${llmCount} LLM ${llmCount === 1 ? "call" : "calls"}`);
        }
        if (toolCount > 0) {
          stepParts.push(`${toolCount} ${toolCount === 1 ? "tool" : "tools"}`);
        }
        if (turnTools.length > 0) {
          const shownTools = turnTools.slice(0, 2).join(", ");
          stepParts.push(
            turnTools.length > 2 ? `${shownTools} +${turnTools.length - 2}` : shownTools,
          );
        }
        if (stepParts.length === 0) {
          const count = directVisibleKids.length;
          stepParts.push(`${count} ${count === 1 ? "step" : "steps"}`);
        }
        if (duration) stepParts.push(duration);
        subtitle = stepParts.join(" · ");
      } else if (effType === "agent") {
        kindLabel = "Sub-agent";
        const rawParentId = rawParentByKey.get(key);
        const rawParentSpan = rawParentId ? traceRawMap.get(rawParentId) : undefined;
        const subName = extractSubAgentName(detail, rawParentSpan);
        title = `Sub-agent · ${subName}`;

        const descIds = collectDescendantsInTrace(detail.span_id, traceRawChildren);
        let subSteps = 0;
        for (const descId of descIds) {
          const descSpan = traceRawMap.get(descId);
          if (!descSpan) continue;
          const dEff = effectiveSpanType(descSpan, descSpan);
          if (dEff === "generation" || dEff === "tool") subSteps += 1;
        }
        subtitle = [
          subSteps > 0 ? `${subSteps} ${subSteps === 1 ? "step" : "steps"}` : "",
          duration,
        ]
          .filter(Boolean)
          .join(" · ");
      } else if (effType === "ui_action" || identity.domain === "ui") {
        kindLabel = "UI";
        title = formatHttpSpanDisplayTitle(detail, detail);
        const startPath = detail.attributes["sp.ui.action.start_path"]?.trim();
        const endPath = detail.attributes["sp.ui.action.end_path"]?.trim();
        const pathHint =
          startPath && endPath && startPath !== endPath
            ? `${startPath} -> ${endPath}`
            : endPath || startPath || "";
        subtitle = [pathHint, duration].filter(Boolean).join(" · ");
      } else if (identity.domain === "http" || http.method || http.path) {
        kindLabel = "HTTP";
        title = formatHttpSpanDisplayTitle(detail, detail);
        subtitle = [
          http.statusCode !== undefined ? `HTTP ${http.statusCode}` : "",
          duration,
        ]
          .filter(Boolean)
          .join(" · ");
      } else if (effType === "generation") {
        kindLabel = "LLM";
        const model =
          detail.attributes["gen_ai.request.model"] ||
          detail.attributes["gen_ai.response.model"] ||
          detail.model_name ||
          detail.attributes["model_name"] ||
          "";
        const isGenericChatTitle =
          detail.name === "opencode.generation" ||
          detail.name === "pi.generation" ||
          detail.name.startsWith("chat ") ||
          detail.name.startsWith("ai.");
        title = isGenericChatTitle ? "LLM call" : detail.name || "LLM call";

        if (norm.toolCalls.length > 0) {
          toolCallNames = [];
          for (const tc of norm.toolCalls) {
            if (tc.name && !toolCallNames.includes(tc.name)) {
              toolCallNames.push(tc.name);
            }
          }
        }
        const callCorrelation =
          toolCallNames && toolCallNames.length > 0
            ? `-> ${toolCallNames.join(", ")}`
            : "";
        subtitle = [model, callCorrelation, duration].filter(Boolean).join(" · ");
      } else if (effType === "tool") {
        kindLabel = "Tool";
        title =
          norm.toolName ||
          detail.attributes["gen_ai.tool.name"] ||
          detail.attributes["sp.tool.name"] ||
          detail.name.replace(/^execute_tool\s+/i, "") ||
          "Tool";
        subtitle = [duration].filter(Boolean).join(" · ");
      } else if (effType === "chain") {
        kindLabel = "Chain";
        const isGenericChainName =
          !detail.name ||
          /^(?:chain|langgraph|runnablesequence|workflow)$/i.test(detail.name.trim());
        title = isGenericChainName
          ? detail.attributes["sp.metadata.langgraph_node"] ||
            detail.attributes["langgraph_node"] ||
            detail.attributes["traceloop.entity.name"] ||
            detail.name ||
            "Chain"
          : detail.name;
        subtitle = [duration].filter(Boolean).join(" · ");
      } else if (effType === "retriever") {
        kindLabel = "Retriever";
        title = detail.name || "Retriever";
        subtitle = [
          norm.retrievedDocuments.length > 0
            ? `${norm.retrievedDocuments.length} docs`
            : "",
          duration,
        ]
          .filter(Boolean)
          .join(" · ");
      } else if (effType === "embedding") {
        kindLabel = "Embedding";
        title = detail.name || "Embedding";
        subtitle = [duration].filter(Boolean).join(" · ");
      } else if (effType === "guardrail") {
        kindLabel = "Guardrail";
        title = detail.name || "Guardrail";
        subtitle = [duration].filter(Boolean).join(" · ");
      }

      let nodeError = hasIntrinsicSpanError(detail);
      if (effType === "agent") {
        const descIds = collectDescendantsInTrace(detail.span_id, traceRawChildren);
        const descSpans = descIds
          .map((id) => traceRawMap.get(id))
          .filter((x): x is SpanDetail => Boolean(x));
        nodeError = hasUnrecoveredErrorInScope(detail, descSpans);
      }

      spanNodes.push({
        id: nodeId,
        kind: "span",
        kindLabel,
        traceId,
        spanId: detail.span_id,
        title,
        subtitle,
        error: nodeError,
        parentId: parentNodeId,
        http: { ...http, error: nodeError },
        startTimeMs: timeValue(detail.start_time),
        startTimeRaw: detail.start_time,
        isTurn,
        turnIndex,
        identity,
        toolCallNames,
      });

      for (const child of directVisibleKids) {
        buildSpanSubtree(child, nodeId);
      }
    };

    for (const rootSpan of traceRootSpans) {
      buildSpanSubtree(rootSpan, tId);
    }
  }

  return {
    roots,
    nodes: [...traceNodes, ...spanNodes],
    foldedInternalCount: foldedKeys.size,
    hiddenReplayCount,
  };
}

function childrenByParent(forest: E2eForest): Map<string, string[]> {
  const children = new Map<string, string[]>();
  for (const node of forest.nodes) {
    if (!node.parentId) continue;
    const list = children.get(node.parentId) ?? [];
    list.push(node.id);
    children.set(node.parentId, list);
  }
  return children;
}

/** Nodes that appear when this node is opened. Nested spans stay on their own buttons. */
export function shownChildCounts(forest: E2eForest, userId: string): Map<string, number> {
  const children = childrenByParent(forest);
  const counts = new Map<string, number>([[userId, forest.roots.length]]);
  for (const node of forest.nodes) {
    counts.set(node.id, (children.get(node.id) ?? []).length);
  }
  return counts;
}

/** Every parent, including the user node. Leaves stay out of the set. */
export function allCollapsedIds(forest: E2eForest, userId: string): Set<string> {
  const collapsed = new Set<string>([userId]);
  const children = childrenByParent(forest);
  for (const node of forest.nodes) {
    if ((children.get(node.id) ?? []).length > 0) collapsed.add(node.id);
  }
  return collapsed;
}

/** Large trees start fully collapsed. Smaller trees start open. */
export function initialCollapsedIds(forest: E2eForest, userId: string): Set<string> {
  if (forest.nodes.length > COLLAPSE_WHEN_SUBTREE_LARGER_THAN) {
    return allCollapsedIds(forest, userId);
  }
  return new Set();
}

export function visibleSpanIds(
  forest: E2eForest,
  collapsed: ReadonlySet<string>,
  userId: string,
): Set<string> {
  const visible = new Set<string>();
  if (collapsed.has(userId)) return visible;
  const children = childrenByParent(forest);
  const visited = new Set<string>();
  const walk = (id: string) => {
    if (visited.has(id)) return;
    visited.add(id);
    visible.add(id);
    if (collapsed.has(id)) return;
    for (const child of children.get(id) ?? []) {
      walk(child);
    }
  };
  for (const root of forest.roots) {
    walk(root);
  }
  return visible;
}

export function childSpans<T extends E2eSpanInput>(
  spans: T[],
  parent?: E2eSpanRef,
  traceId?: string,
  options?: E2eForestOptions,
): T[] {
  const prepared = prepareTree(spans, options);
  const { visibleInputs, effectiveParentByKey } = prepared;

  const children = parent
    ? visibleInputs.filter(
        (span) =>
          span.trace_id === parent.traceId &&
          (effectiveParentByKey.get(`${span.trace_id}:${span.span_id}`) === parent.spanId ||
            (!effectiveParentByKey.get(`${span.trace_id}:${span.span_id}`) &&
              span.parent_span_id === parent.spanId)),
      )
    : visibleInputs.filter(
        (span) =>
          (!traceId || span.trace_id === traceId) &&
          !effectiveParentByKey.get(`${span.trace_id}:${span.span_id}`),
      );

  return [...children].sort(compareSpansChronologically);
}

export function resolveSpanSelection<T extends E2eSpanInput>(
  spans: T[],
  id: string | null | undefined,
  options?: E2eForestOptions,
): T | undefined {
  if (!id || parseTraceNodeId(id)) return undefined;
  const prepared = prepareTree(spans, { ...options, showInternalSpans: true });
  const items = prepared.coalescedInputs;
  const ref = parseSpanNodeId(id);
  return ref
    ? items.find((span) => span.trace_id === ref.traceId && span.span_id === ref.spanId)
    : items.find((span) => span.span_id === id);
}
