import { z } from "zod";
import { requestThelakeJson, type ExplorerConfig } from "./api";
import type { E2eSpanInput } from "./e2eForest";
import {
  buildEligibleHelperHttpEvents,
  extractValidSessionIdFromAttrs,
  HTTP_REQUEST_HEADERS_KEY,
  HTTP_RESPONSE_HEADERS_KEY,
  normalizeSpanPayloads,
  sanitizeAttributeMapForPayloads,
  sanitizeEventsForPayloads,
  sanitizeObservationSpanDetail,
  validateRawSessionId,
  type NormalizedSpanPayloads,
} from "./payloadNormalizer";
import {
  applyReplayFilterToTraceQl,
  extractArexReplayMetadata,
  isArexReplayMode,
  isArexReplaySpan,
  isObsModeVisibleAttributes,
  isObsModeVisibleSpan,
  queryExplicitlyReferencesReplay,
  resolveTraceEffectiveParents,
  type ParentStitchSource,
  type ReplayTrafficFilter,
  type ResolvedSpanParent,
} from "./spUnifiedTrace";

export type TraceIdHex = string & { readonly __brand: "TraceIdHex" };
export type SpanIdHex = string & { readonly __brand: "SpanIdHex" };

export function isTraceIdHex(value: string): value is TraceIdHex {
  return /^[0-9a-f]{32}$/.test(value);
}

export function isSpanIdHex(value: string): value is SpanIdHex {
  return /^[0-9a-f]{16}$/.test(value);
}

export function decodeOtlpIdToHex(raw: unknown, byteLen: 16 | 8): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const hexLen = byteLen * 2;
  if (trimmed.length === hexLen && /^[0-9a-fA-F]+$/.test(trimmed)) {
    const lower = trimmed.toLowerCase();
    return /^0+$/.test(lower) ? "" : lower;
  }
  try {
    const binary = atob(trimmed);
    if (binary.length !== byteLen) return "";
    let allZero = true;
    let hex = "";
    for (let i = 0; i < binary.length; i++) {
      const code = binary.charCodeAt(i) & 0xff;
      if (code !== 0) allZero = false;
      hex += code.toString(16).padStart(2, "0");
    }
    return allZero ? "" : hex;
  } catch {
    return "";
  }
}

const otlpKeyValueSchema: z.ZodType<{ key: string; value?: unknown }> = z.object({
  key: z.string(),
  value: z.unknown().optional(),
});

const otlpAnyValueSchema = z.object({
  stringValue: z.string().optional(),
  intValue: z.union([z.string(), z.number()]).optional(),
  doubleValue: z.number().optional(),
  boolValue: z.boolean().optional(),
  arrayValue: z.object({ values: z.array(z.unknown()).optional() }).optional(),
  kvlistValue: z.object({ values: z.array(z.unknown()).optional() }).optional(),
});

function stringifyAnyValue(value: unknown): string {
  const parsed = otlpAnyValueSchema.safeParse(value);
  if (!parsed.success) return "";
  const record = parsed.data;
  if (typeof record.stringValue === "string") return record.stringValue;
  if (typeof record.intValue === "string" || typeof record.intValue === "number") {
    return String(record.intValue);
  }
  if (typeof record.doubleValue === "number") return String(record.doubleValue);
  if (typeof record.boolValue === "boolean") return String(record.boolValue);
  if (Array.isArray(record.arrayValue?.values)) {
    return JSON.stringify(record.arrayValue.values.map(stringifyAnyValue));
  }
  if (Array.isArray(record.kvlistValue?.values)) {
    const out: Record<string, string> = {};
    for (const entry of record.kvlistValue.values) {
      const kv = otlpKeyValueSchema.safeParse(entry);
      if (kv.success) out[kv.data.key] = stringifyAnyValue(kv.data.value);
    }
    return JSON.stringify(out);
  }
  return "";
}

const SESSION_ID_ATTR_KEYS = new Set(["session.id", "sp.session.id"]);

function parseAttributes(raw: unknown): Record<string, string> {
  if (!Array.isArray(raw)) return {};
  const attrs: Record<string, string> = {};
  for (const item of raw) {
    const parsed = otlpKeyValueSchema.safeParse(item);
    if (!parsed.success) continue;
    const key = parsed.data.key;
    if (SESSION_ID_ATTR_KEYS.has(key)) {
      // §2 / G11: `session.id` MUST be an OTLP stringValue matching strict raw grammar (no numeric
      // coercion from intValue/boolValue and no trimming).
      const valParsed = otlpAnyValueSchema.safeParse(parsed.data.value);
      if (!valParsed.success || typeof valParsed.data.stringValue !== "string") {
        continue;
      }
      const validSid = validateRawSessionId(valParsed.data.stringValue);
      if (validSid === null) {
        continue;
      }
      attrs[key] = validSid;
      continue;
    }
    attrs[key] = stringifyAnyValue(parsed.data.value);
  }
  return attrs;
}

function parseAnyAttributeRecord(raw: unknown): Record<string, unknown> {
  if (Array.isArray(raw)) {
    return parseAttributes(raw);
  }
  if (raw && typeof raw === "object") {
    return raw as Record<string, unknown>;
  }
  return {};
}

function extractAllRawResourceAttrSources(
  container: Record<string, unknown>,
): Record<string, unknown>[] {
  const sources: Record<string, unknown>[] = [];
  const nestedResource = container.resource;
  if (nestedResource && typeof nestedResource === "object" && !Array.isArray(nestedResource)) {
    const resAttrs = (nestedResource as { attributes?: unknown }).attributes;
    if (resAttrs !== undefined) {
      sources.push(parseAnyAttributeRecord(resAttrs));
    }
  }
  if (container.resourceAttributes !== undefined) {
    sources.push(parseAnyAttributeRecord(container.resourceAttributes));
  }
  if (container.resource_attributes !== undefined) {
    sources.push(parseAnyAttributeRecord(container.resource_attributes));
  }
  return sources;
}

const tempoSearchTraceSchema = z.object({
  traceID: z.string(),
  rootServiceName: z.string().optional(),
  rootTraceName: z.string().optional(),
  startTimeUnixNano: z.union([z.string(), z.number()]).optional(),
  durationMs: z.number().optional(),
  serviceStats: z
    .record(
      z.string(),
      z.object({
        spanCount: z.number().optional(),
        errorCount: z.number().optional(),
      }),
    )
    .optional(),
  spanSet: z
    .object({
      matched: z.number().optional(),
      spans: z
        .array(
          z.object({
            spanID: z.string().optional(),
            startTimeUnixNano: z.union([z.string(), z.number()]).optional(),
            durationNanos: z.union([z.string(), z.number()]).optional(),
            attributes: z.array(z.unknown()).optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});

const tempoSearchEnvelopeSchema = z.object({
  traces: z.array(tempoSearchTraceSchema).optional(),
});

export type TempoServiceStat = {
  name: string;
  spanCount: number;
  errorCount: number;
};

export type TempoSearchSummary = {
  traceId: string;
  rootServiceName: string;
  rootTraceName: string;
  startTimeUnixNano: string;
  startTimeMs: number;
  durationMs: number;
  spanCount: number;
  matchedSpanIds: string[];
  errorCount: number;
  services: TempoServiceStat[];
  sessionId: string | null;
  agentName: string | null;
  agentId: string | null;
  orphanParentSpanId: string | null;
  isReplay?: boolean;
  replayId?: string | null;
  spMode?: string | null;
};

function nanoStringToMs(raw: string): number {
  try {
    const ns = BigInt(raw);
    return Number(ns / 1_000_000n);
  } catch {
    return 0;
  }
}

function nanoToIso(ns: bigint): string {
  const ms = Number(ns / 1_000_000n);
  if (!Number.isFinite(ms) || ms <= 0) return new Date(0).toISOString();
  return new Date(ms).toISOString();
}

export function parseTempoSearchResponse(raw: unknown): TempoSearchSummary[] {
  const parsed = tempoSearchEnvelopeSchema.safeParse(raw);
  if (!parsed.success || !parsed.data.traces) return [];
  return parsed.data.traces.map((item) => {
    const startNano = String(item.startTimeUnixNano ?? "0");
    const services: TempoServiceStat[] = item.serviceStats
      ? Object.entries(item.serviceStats).map(([name, stat]) => ({
          name,
          spanCount: stat.spanCount ?? 0,
          errorCount: stat.errorCount ?? 0,
        }))
      : item.rootServiceName
        ? [{ name: item.rootServiceName, spanCount: 1, errorCount: 0 }]
        : [];
    const totalFromServices = services.reduce((acc, s) => acc + s.spanCount, 0);
    const errorsFromServices = services.reduce((acc, s) => acc + s.errorCount, 0);
    let sessionId: string | null = null;
    let agentName: string | null = null;
    let agentId: string | null = null;
    let orphanParentSpanId: string | null = null;
    let isReplay = false;
    let replayId: string | null = null;
    let spMode: string | null = null;
    for (const span of item.spanSet?.spans ?? []) {
      const attrs = parseAttributes(span.attributes);
      const sid = extractValidSessionIdFromAttrs(attrs);
      if (sid && !sessionId) sessionId = sid;
      const aName = (attrs["agent.name"] || attrs["sp.agent.name"] || "").trim();
      if (aName && !agentName) agentName = aName;
      const aId = (attrs["sp.agent.id"] || "").trim();
      if (aId && !agentId) agentId = aId;
      const orphan = (attrs["sp.orphan_parent_span_id"] || "").trim();
      if (orphan && !orphanParentSpanId) orphanParentSpanId = orphan;
      const replayMeta = extractArexReplayMetadata(attrs);
      if (replayMeta.isReplay) isReplay = true;
      if (replayMeta.replayId && !replayId) replayId = replayMeta.replayId;
      if (replayMeta.mode) {
        if (isArexReplayMode(replayMeta.mode)) {
          if (!spMode || !isArexReplayMode(spMode)) spMode = replayMeta.mode;
        } else if (!spMode) {
          spMode = replayMeta.mode;
        }
      }
    }
    return {
      traceId: item.traceID.toLowerCase(),
      rootServiceName: item.rootServiceName || services[0]?.name || "unknown",
      rootTraceName: item.rootTraceName || "trace",
      startTimeUnixNano: startNano,
      startTimeMs: nanoStringToMs(startNano),
      durationMs: item.durationMs ?? 0,
      spanCount: item.spanSet?.matched ?? (totalFromServices || 1),
      matchedSpanIds: (item.spanSet?.spans ?? [])
        .map((span) => decodeOtlpIdToHex(span.spanID, 8))
        .filter(Boolean),
      errorCount: errorsFromServices,
      services,
      sessionId,
      agentName,
      agentId,
      orphanParentSpanId,
      isReplay,
      replayId,
      spMode,
    };
  });
}

export type OtlpSpanKind =
  | "UNSPECIFIED"
  | "INTERNAL"
  | "SERVER"
  | "CLIENT"
  | "PRODUCER"
  | "CONSUMER";

function normalizeSpanKind(raw: unknown): OtlpSpanKind {
  if (raw === 1 || raw === "SPAN_KIND_INTERNAL" || raw === "INTERNAL") return "INTERNAL";
  if (raw === 2 || raw === "SPAN_KIND_SERVER" || raw === "SERVER") return "SERVER";
  if (raw === 3 || raw === "SPAN_KIND_CLIENT" || raw === "CLIENT") return "CLIENT";
  if (raw === 4 || raw === "SPAN_KIND_PRODUCER" || raw === "PRODUCER") return "PRODUCER";
  if (raw === 5 || raw === "SPAN_KIND_CONSUMER" || raw === "CONSUMER") return "CONSUMER";
  return "UNSPECIFIED";
}

function normalizeStatusCode(raw: unknown): "UNSET" | "OK" | "ERROR" {
  if (raw === 2 || raw === "STATUS_CODE_ERROR" || raw === "ERROR") return "ERROR";
  if (raw === 1 || raw === "STATUS_CODE_OK" || raw === "OK") return "OK";
  return "UNSET";
}

export type TempoSpanEvent = {
  name: string;
  timeIso: string;
  offsetMs: number;
  attributes: Record<string, string>;
};

export type TempoSpanLink = {
  traceId: string;
  spanId: string;
  attributes: Record<string, string>;
};

export type TempoSpan = {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  kind: OtlpSpanKind;
  serviceName: string;
  scopeName: string;
  scopeVersion: string;
  startTimeUnixNano: bigint;
  endTimeUnixNano: bigint;
  startTimeIso: string;
  endTimeIso: string;
  durationMs: number;
  statusCode: "UNSET" | "OK" | "ERROR";
  statusMessage: string;
  spanAttributes: Record<string, string>;
  resourceAttributes: Record<string, string>;
  scopeAttributes: Record<string, string>;
  events: TempoSpanEvent[];
  links: TempoSpanLink[];
  httpRequestBody: string | null;
  httpResponseBody: string | null;
  httpRequestHeaders: string | null;
  httpResponseHeaders: string | null;
  payloads: NormalizedSpanPayloads;
  hasHttpBody: boolean;
};

export type TraceCorrelationDiagnostic =
  | { kind: "correlated"; sessionId: string; source: "explicit_or_inferred" }
  | { kind: "orphan_parent"; orphanParentSpanId: string; rootSpanId: string; serviceName: string }
  | { kind: "unassigned" };

export type TempoTraceDetail = {
  traceId: string;
  rootServiceName: string;
  rootTraceName: string;
  startTimeUnixNano: bigint;
  endTimeUnixNano: bigint;
  durationMs: number;
  services: string[];
  errorCount: number;
  spans: TempoSpan[];
  correlation: TraceCorrelationDiagnostic;
};

const otlpSpanSchema = z.object({
  traceId: z.unknown().optional(),
  spanId: z.unknown().optional(),
  parentSpanId: z.unknown().optional(),
  name: z.string().optional(),
  kind: z.unknown().optional(),
  startTimeUnixNano: z.union([z.string(), z.number()]).optional(),
  endTimeUnixNano: z.union([z.string(), z.number()]).optional(),
  attributes: z.array(z.unknown()).optional(),
  events: z
    .array(
      z.object({
        name: z.string().optional(),
        timeUnixNano: z.union([z.string(), z.number()]).optional(),
        attributes: z.array(z.unknown()).optional(),
      }),
    )
    .optional(),
  links: z
    .array(
      z.object({
        traceId: z.unknown().optional(),
        spanId: z.unknown().optional(),
        attributes: z.array(z.unknown()).optional(),
      }),
    )
    .optional(),
  status: z
    .object({
      code: z.unknown().optional(),
      message: z.string().optional(),
    })
    .optional(),
});

const resourceSpansSchema = z.object({
  resource: z.object({ attributes: z.array(z.unknown()).optional() }).optional(),
  scopeSpans: z
    .array(
      z.object({
        scope: z
          .object({
            name: z.string().optional(),
            version: z.string().optional(),
            attributes: z.array(z.unknown()).optional(),
          })
          .optional(),
        spans: z.array(otlpSpanSchema).optional(),
      }),
    )
    .optional(),
});

const tempoTraceEnvelopeSchema = z.object({
  trace: z.object({ resourceSpans: z.array(resourceSpansSchema).optional() }).optional(),
  batches: z.array(resourceSpansSchema).optional(),
  resourceSpans: z.array(resourceSpansSchema).optional(),
});

function parseNano(raw: string | number | undefined): bigint {
  if (raw === undefined) return 0n;
  try {
    return BigInt(raw);
  } catch {
    return 0n;
  }
}

export function isTempoSpanReplay(span: TempoSpan): boolean {
  return isArexReplaySpan(span);
}

export function resolveTempoTraceParents(
  spans: readonly TempoSpan[],
): Map<string, ResolvedSpanParent> {
  return resolveTraceEffectiveParents(spans, {
    getId: (span) => span.spanId,
    getParentId: (span) => span.parentSpanId,
    getAttributes: (span) => span.spanAttributes,
    compareChronologically: (a, b) => {
      if (a.startTimeUnixNano !== b.startTimeUnixNano) {
        return a.startTimeUnixNano < b.startTimeUnixNano ? -1 : 1;
      }
      return a.spanId.localeCompare(b.spanId);
    },
  });
}

export type DiagnoseTraceCorrelationOptions = {
  readonly knownHiddenParentIds?: ReadonlySet<string>;
  readonly suppressedOrphanSpanIds?: ReadonlySet<string>;
};

function parseOptionalBigInt(raw: unknown): bigint | null {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return null;
    return BigInt(Math.trunc(raw));
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^-?\d+$/.test(trimmed)) return null;
    try {
      return BigInt(trimmed);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Defensively removes raw Tempo `/api/search` trace summaries / spans that violate
 * Spec B §5.4 3-state `sp.obs.mode` isolation (`direct_obs` / `obs_disabled` recording rows)
 * or contain Arex replay attributes (unless `includeReplay` is explicitly enabled).
 */
export function filterRawTempoSearchReplayTraces(
  raw: unknown,
  options?: {
    readonly excludeNonLegacyObsMode?: boolean;
    readonly includeReplay?: boolean;
  },
): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.traces)) return raw;
  const filterObsMode = options?.excludeNonLegacyObsMode ?? true;
  const includeReplay = options?.includeReplay ?? false;
  const filteredTraces: unknown[] = [];
  for (const trace of record.traces) {
    if (!trace || typeof trace !== "object") {
      filteredTraces.push(trace);
      continue;
    }
    const traceObj = trace as Record<string, unknown>;
    const traceResourceSources = extractAllRawResourceAttrSources(traceObj);
    const spanSet = traceObj.spanSet as { spans?: unknown; matched?: number } | undefined;
    const spans = Array.isArray(spanSet?.spans) ? spanSet.spans : [];
    let hasReplay = false;
    const visibleSpans: unknown[] = [];
    for (const span of spans) {
      if (!span || typeof span !== "object") {
        visibleSpans.push(span);
        continue;
      }
      const spanRec = span as Record<string, unknown>;
      const attrs = parseAnyAttributeRecord(spanRec.attributes);
      const allResourceSources = [
        ...extractAllRawResourceAttrSources(spanRec),
        ...traceResourceSources,
      ];
      if (
        filterObsMode &&
        (!isObsModeVisibleAttributes(attrs) ||
          allResourceSources.some((res) => !isObsModeVisibleAttributes(undefined, res)))
      ) {
        continue;
      }
      const isReplay =
        extractArexReplayMetadata(attrs).isReplay ||
        allResourceSources.some((res) => extractArexReplayMetadata(undefined, res).isReplay) ||
        isArexReplaySpan(spanRec);
      if (isReplay) {
        if (!includeReplay) {
          hasReplay = true;
          break;
        }
        visibleSpans.push(span);
        continue;
      }
      visibleSpans.push(span);
    }
    if (
      !hasReplay &&
      spans.length === 0 &&
      ((filterObsMode &&
        traceResourceSources.some((res) => !isObsModeVisibleAttributes(undefined, res))) ||
        (!includeReplay &&
          (traceResourceSources.some((res) => extractArexReplayMetadata(undefined, res).isReplay) ||
            isArexReplaySpan(traceObj))))
    ) {
      continue;
    }
    if (hasReplay) continue;
    if (spans.length > 0 && visibleSpans.length === 0) continue;
    if (spanSet && visibleSpans.length !== spans.length) {
      let minStartNs: bigint | null = null;
      let maxEndNs: bigint | null = null;
      let rootCandidate = visibleSpans[0] as
        | {
            name?: string;
            attributes?: unknown;
            startTimeUnixNano?: string | number;
            durationNanos?: string | number;
          }
        | undefined;
      for (const vs of visibleSpans) {
        if (!vs || typeof vs !== "object") continue;
        const sObj = vs as {
          name?: string;
          attributes?: unknown;
          startTimeUnixNano?: string | number;
          durationNanos?: string | number;
        };
        const startNs = parseOptionalBigInt(sObj.startTimeUnixNano);
        if (startNs === null) continue;
        const durNs = parseOptionalBigInt(sObj.durationNanos) ?? 0n;
        const endNs = startNs + (durNs > 0n ? durNs : 0n);
        if (minStartNs === null || startNs < minStartNs) {
          minStartNs = startNs;
          rootCandidate = sObj;
        }
        if (maxEndNs === null || endNs > maxEndNs) {
          maxEndNs = endNs;
        }
      }
      const rootAttrs = rootCandidate ? parseAttributes(rootCandidate.attributes) : {};
      const nextTrace: Record<string, unknown> = {
        ...traceObj,
        rootServiceName:
          rootAttrs["service.name"] || rootAttrs["sp.service.name"] || "",
        rootTraceName:
          typeof rootCandidate?.name === "string" ? rootCandidate.name : "",
        spanSet: {
          ...spanSet,
          spans: visibleSpans,
          matched:
            typeof spanSet.matched === "number"
              ? Math.min(visibleSpans.length, Math.max(0, spanSet.matched))
              : visibleSpans.length,
        },
      };
      if (minStartNs !== null) {
        nextTrace.startTimeUnixNano = minStartNs.toString();
        const spanRangeNs =
          maxEndNs !== null && maxEndNs >= minStartNs ? maxEndNs - minStartNs : 0n;
        nextTrace.durationMs = Number(spanRangeNs) / 1e6;
      } else {
        delete nextTrace.startTimeUnixNano;
        delete nextTrace.durationMs;
      }
      delete nextTrace.serviceStats;
      filteredTraces.push(nextTrace);
    } else {
      filteredTraces.push(trace);
    }
  }
  return { ...record, traces: filteredTraces };
}

export function diagnoseTraceCorrelation(
  spans: readonly TempoSpan[],
  options?: DiagnoseTraceCorrelationOptions,
): TraceCorrelationDiagnostic {
  const knownHiddenParentIds = options?.knownHiddenParentIds;
  const suppressedOrphanSpanIds = options?.suppressedOrphanSpanIds;
  for (const span of spans) {
    const sid = extractValidSessionIdFromAttrs(span.spanAttributes, span.resourceAttributes);
    if (sid !== null) {
      return { kind: "correlated", sessionId: sid, source: "explicit_or_inferred" };
    }
  }
  const presentIds = new Set(spans.map((s) => s.spanId));
  const effectiveParents = resolveTempoTraceParents(spans);
  for (const span of spans) {
    if (
      span.parentSpanId &&
      !effectiveParents.has(span.spanId) &&
      !presentIds.has(span.parentSpanId) &&
      !knownHiddenParentIds?.has(span.parentSpanId) &&
      !suppressedOrphanSpanIds?.has(span.spanId)
    ) {
      return {
        kind: "orphan_parent",
        orphanParentSpanId: span.parentSpanId,
        rootSpanId: span.spanId,
        serviceName: span.serviceName,
      };
    }
  }
  return { kind: "unassigned" };
}

export function parseTempoTraceResponse(
  fallbackTraceId: string,
  raw: unknown,
): TempoTraceDetail {
  const parsed = tempoTraceEnvelopeSchema.safeParse(raw);
  const batches =
    parsed.success
      ? parsed.data.trace?.resourceSpans ??
        parsed.data.batches ??
        parsed.data.resourceSpans ??
        []
      : [];

  const rawSpans: TempoSpan[] = [];
  for (const rs of batches) {
    const resourceAttributes = parseAttributes(rs.resource?.attributes);
    const serviceName = resourceAttributes["service.name"] || "unknown";
    for (const ss of rs.scopeSpans ?? []) {
      const scopeName = ss.scope?.name || "";
      const scopeVersion = ss.scope?.version || "";
      const scopeAttributes = parseAttributes(ss.scope?.attributes);
      for (const s of ss.spans ?? []) {
        const traceId = decodeOtlpIdToHex(s.traceId, 16) || fallbackTraceId.toLowerCase();
        const spanId = decodeOtlpIdToHex(s.spanId, 8);
        if (!spanId) continue;
        const parentHex = decodeOtlpIdToHex(s.parentSpanId, 8);
        const startNs = parseNano(s.startTimeUnixNano);
        const endNs = parseNano(s.endTimeUnixNano);
        const safeEnd = endNs >= startNs ? endNs : startNs;
        const durationMs = Number((safeEnd - startNs) / 1000n) / 1000;
        const spanAttributes = parseAttributes(s.attributes);
        const events: TempoSpanEvent[] = (s.events ?? []).map((ev) => {
          const evNs = parseNano(ev.timeUnixNano);
          const offsetMs =
            evNs >= startNs ? Number((evNs - startNs) / 1000n) / 1000 : 0;
          return {
            name: ev.name || "event",
            timeIso: nanoToIso(evNs || startNs),
            offsetMs,
            attributes: parseAttributes(ev.attributes),
          };
        });
        const links: TempoSpanLink[] = (s.links ?? []).map((ln) => ({
          traceId: decodeOtlpIdToHex(ln.traceId, 16),
          spanId: decodeOtlpIdToHex(ln.spanId, 8),
          attributes: parseAttributes(ln.attributes),
        }));
        const payloads = normalizeSpanPayloads({
          spanAttributes,
          resourceAttributes,
          events,
        });
        const sanitizedSpanAttributes = sanitizeAttributeMapForPayloads(
          spanAttributes,
          payloads,
        );
        const sanitizedResourceAttributes = sanitizeAttributeMapForPayloads(
          resourceAttributes,
          payloads,
        );
        const sanitizedEvents = sanitizeEventsForPayloads(events, payloads);
        rawSpans.push({
          traceId,
          spanId,
          parentSpanId: parentHex || null,
          name: s.name || "span",
          kind: normalizeSpanKind(s.kind),
          serviceName,
          scopeName,
          scopeVersion,
          startTimeUnixNano: startNs,
          endTimeUnixNano: safeEnd,
          startTimeIso: nanoToIso(startNs),
          endTimeIso: nanoToIso(safeEnd),
          durationMs,
          statusCode: normalizeStatusCode(s.status?.code),
          statusMessage: s.status?.message || "",
          spanAttributes: sanitizedSpanAttributes,
          resourceAttributes: sanitizedResourceAttributes,
          scopeAttributes,
          events: sanitizedEvents,
          links,
          httpRequestBody: payloads.http.requestBody.value,
          httpResponseBody: payloads.http.responseBody.value,
          httpRequestHeaders: payloads.http.requestHeaders.value,
          httpResponseHeaders: payloads.http.responseHeaders.value,
          payloads,
          hasHttpBody: payloads.http.hasAnyBody,
        });
      }
    }
  }

  const byId = new Map(rawSpans.map((s) => [s.spanId, s]));
  const foldedHelperIds = new Set<string>();
  for (const span of rawSpans) {
    const isHelper =
      span.name === "softprobe.http.body.capture" ||
      span.spanAttributes["sp.observation.type"] === "http_body";
    if (!isHelper || !span.parentSpanId) continue;
    const parent = byId.get(span.parentSpanId);
    if (!parent) continue;
    // Spec B §5.4: never fold an isolated non-legacy recording helper's body,
    // and never fold a replay helper onto a non-replay visible parent.
    if (!isObsModeVisibleSpan(span)) continue;
    if (isTempoSpanReplay(span) && !isTempoSpanReplay(parent)) continue;
    // v3.1 §2 / §5.3.5: merge ONLY eligible `present` helper fields where parent is strictly `absent`,
    // carrying helper `payload.truncated` / `payload.redacted` capture metadata via canonical Events
    // without letting helper capture controls (`payload.capture`, `payload.headers.capture`) override parent policy.
    const eligibleEvents = buildEligibleHelperHttpEvents(parent.payloads, span.payloads);
    if (eligibleEvents.length > 0) {
      const offsetMs =
        span.startTimeUnixNano >= parent.startTimeUnixNano
          ? Number((span.startTimeUnixNano - parent.startTimeUnixNano) / 1000n) / 1000
          : 0;
      for (const ev of eligibleEvents) {
        parent.events.push({
          name: ev.name,
          timeIso: span.startTimeIso,
          offsetMs,
          attributes: ev.attributes,
        });
      }
      parent.payloads = normalizeSpanPayloads({
        spanAttributes: parent.spanAttributes,
        resourceAttributes: parent.resourceAttributes,
        events: parent.events,
      });
      parent.spanAttributes = sanitizeAttributeMapForPayloads(
        parent.spanAttributes,
        parent.payloads,
      );
      parent.resourceAttributes = sanitizeAttributeMapForPayloads(
        parent.resourceAttributes,
        parent.payloads,
      );
      parent.events = sanitizeEventsForPayloads(parent.events, parent.payloads);
      parent.httpRequestBody = parent.payloads.http.requestBody.value;
      parent.httpResponseBody = parent.payloads.http.responseBody.value;
      parent.httpRequestHeaders = parent.payloads.http.requestHeaders.value;
      parent.httpResponseHeaders = parent.payloads.http.responseHeaders.value;
      parent.hasHttpBody = parent.payloads.http.hasAnyBody;
    }
    foldedHelperIds.add(span.spanId);
  }

  const spans = rawSpans
    .filter((s) => !foldedHelperIds.has(s.spanId))
    .sort((a, b) => {
      if (a.startTimeUnixNano !== b.startTimeUnixNano) {
        return a.startTimeUnixNano < b.startTimeUnixNano ? -1 : 1;
      }
      return a.spanId.localeCompare(b.spanId);
    });

  let minStart = spans[0]?.startTimeUnixNano ?? 0n;
  let maxEnd = spans[0]?.endTimeUnixNano ?? 0n;
  const serviceSet = new Set<string>();
  let errorCount = 0;
  for (const span of spans) {
    if (span.startTimeUnixNano < minStart) minStart = span.startTimeUnixNano;
    if (span.endTimeUnixNano > maxEnd) maxEnd = span.endTimeUnixNano;
    serviceSet.add(span.serviceName);
    if (span.statusCode === "ERROR") errorCount += 1;
  }

  const effectiveParents = resolveTempoTraceParents(spans);
  const rootSpan =
    spans.find((s) => !effectiveParents.has(s.spanId)) ?? spans[0];
  const durationMs =
    maxEnd >= minStart ? Number((maxEnd - minStart) / 1000n) / 1000 : 0;

  return filterTempoTraceReplaySpans(
    {
      traceId: (rootSpan?.traceId || fallbackTraceId).toLowerCase(),
      rootServiceName: rootSpan?.serviceName || "unknown",
      rootTraceName: rootSpan?.name || "trace",
      startTimeUnixNano: minStart,
      endTimeUnixNano: maxEnd,
      durationMs,
      services: [...serviceSet],
      errorCount,
      spans,
      correlation: diagnoseTraceCorrelation(spans),
    },
    true,
  ).trace;
}

export type FilteredTempoTraceResult = {
  readonly trace: TempoTraceDetail;
  readonly hiddenReplayCount: number;
  readonly totalReplayCount: number;
};

export function filterTempoTraceReplaySpans(
  trace: TempoTraceDetail,
  includeReplay: boolean,
): FilteredTempoTraceResult {
  let totalReplayCount = 0;
  let hiddenObsRecordingCount = 0;
  for (const span of trace.spans) {
    if (!isObsModeVisibleSpan(span)) {
      hiddenObsRecordingCount += 1;
    } else if (isTempoSpanReplay(span)) {
      totalReplayCount += 1;
    }
  }
  const hiddenReplayCount = includeReplay ? 0 : totalReplayCount;
  if (hiddenReplayCount === 0 && hiddenObsRecordingCount === 0) {
    return {
      trace,
      hiddenReplayCount: 0,
      totalReplayCount,
    };
  }
  const fullEffectiveParents = resolveTempoTraceParents(trace.spans);
  const hiddenIds = new Set<string>();
  const remaining: TempoSpan[] = [];
  for (const span of trace.spans) {
    if (!isObsModeVisibleSpan(span) || (isTempoSpanReplay(span) && !includeReplay)) {
      hiddenIds.add(span.spanId);
    } else {
      remaining.push(span);
    }
  }
  if (remaining.length === 0) {
    return {
      trace: {
        ...trace,
        rootServiceName: "",
        rootTraceName: "",
        startTimeUnixNano: 0n,
        endTimeUnixNano: 0n,
        durationMs: 0,
        services: [],
        errorCount: 0,
        spans: [],
        correlation: { kind: "unassigned" },
      },
      hiddenReplayCount,
      totalReplayCount,
    };
  }
  const suppressedOrphanSpanIds = new Set<string>();
  for (const span of remaining) {
    const fullParent = fullEffectiveParents.get(span.spanId);
    if (fullParent && hiddenIds.has(fullParent.parentId)) {
      suppressedOrphanSpanIds.add(span.spanId);
    }
  }
  let minStart = remaining[0]!.startTimeUnixNano;
  let maxEnd = remaining[0]!.endTimeUnixNano;
  const serviceSet = new Set<string>();
  let errorCount = 0;
  for (const span of remaining) {
    if (span.startTimeUnixNano < minStart) minStart = span.startTimeUnixNano;
    if (span.endTimeUnixNano > maxEnd) maxEnd = span.endTimeUnixNano;
    serviceSet.add(span.serviceName);
    if (span.statusCode === "ERROR") errorCount += 1;
  }
  const effectiveParents = resolveTempoTraceParents(remaining);
  const rootSpan =
    remaining.find((s) => !effectiveParents.has(s.spanId)) ?? remaining[0]!;
  const durationMs =
    maxEnd >= minStart ? Number((maxEnd - minStart) / 1000n) / 1000 : 0;
  return {
    trace: {
      ...trace,
      rootServiceName: rootSpan.serviceName || "unknown",
      rootTraceName: rootSpan.name || "trace",
      startTimeUnixNano: minStart,
      endTimeUnixNano: maxEnd,
      durationMs,
      services: [...serviceSet],
      errorCount,
      spans: remaining,
      correlation: diagnoseTraceCorrelation(remaining, {
        knownHiddenParentIds: hiddenIds,
        suppressedOrphanSpanIds,
      }),
    },
    hiddenReplayCount,
    totalReplayCount,
  };
}

export type WaterfallRow = {
  span: TempoSpan;
  depth: number;
  childCount: number;
  collapsed: boolean;
  offsetPct: number;
  widthPct: number;
  isCriticalPath: boolean;
  serviceColorIndex: number;
  matchedSearch: boolean;
  stitchedVia?: Exclude<ParentStitchSource, "parent_span_id">;
  isReplay?: boolean;
};

function hashServiceIndex(serviceName: string): number {
  let h = 2166136261;
  for (let i = 0; i < serviceName.length; i++) {
    h ^= serviceName.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 6;
}

export function buildWaterfallRows(
  trace: TempoTraceDetail,
  collapsedIds: ReadonlySet<string>,
  searchText: string,
): WaterfallRow[] {
  const { spans, startTimeUnixNano, endTimeUnixNano } = trace;
  if (spans.length === 0) return [];
  const effectiveParents = resolveTempoTraceParents(spans);
  const childrenByParent = new Map<string, TempoSpan[]>();
  const roots: TempoSpan[] = [];
  for (const span of spans) {
    const resolved = effectiveParents.get(span.spanId);
    if (resolved) {
      const list = childrenByParent.get(resolved.parentId) ?? [];
      list.push(span);
      childrenByParent.set(resolved.parentId, list);
    } else {
      roots.push(span);
    }
  }

  const subtreeEnd = new Map<string, bigint>();
  const computeMaxEnd = (span: TempoSpan, visited: Set<string>): bigint => {
    if (visited.has(span.spanId)) return span.endTimeUnixNano;
    visited.add(span.spanId);
    let maxVal = span.endTimeUnixNano;
    for (const child of childrenByParent.get(span.spanId) ?? []) {
      const childMax = computeMaxEnd(child, visited);
      if (childMax > maxVal) maxVal = childMax;
    }
    subtreeEnd.set(span.spanId, maxVal);
    return maxVal;
  };
  for (const r of roots) computeMaxEnd(r, new Set());

  const criticalIds = new Set<string>();
  const pickBottleneck = (candidates: TempoSpan[], visited: Set<string>) => {
    const first = candidates[0];
    if (!first) return;
    let best = first;
    let bestEnd = subtreeEnd.get(best.spanId) ?? best.endTimeUnixNano;
    for (const c of candidates.slice(1)) {
      const cEnd = subtreeEnd.get(c.spanId) ?? c.endTimeUnixNano;
      if (cEnd > bestEnd) {
        best = c;
        bestEnd = cEnd;
      }
    }
    if (visited.has(best.spanId)) return;
    visited.add(best.spanId);
    criticalIds.add(best.spanId);
    pickBottleneck(childrenByParent.get(best.spanId) ?? [], visited);
  };
  pickBottleneck(roots, new Set());

  const totalRangeNs =
    endTimeUnixNano > startTimeUnixNano ? endTimeUnixNano - startTimeUnixNano : 1n;
  const term = searchText.trim().toLowerCase();

  const matchesSpan = (span: TempoSpan): boolean => {
    if (!term) return true;
    if (
      span.name.toLowerCase().includes(term) ||
      span.serviceName.toLowerCase().includes(term) ||
      span.spanId.includes(term)
    ) {
      return true;
    }
    for (const [k, v] of Object.entries(span.spanAttributes)) {
      if (k.toLowerCase().includes(term) || v.toLowerCase().includes(term)) return true;
    }
    return false;
  };

  const rows: WaterfallRow[] = [];
  const walk = (span: TempoSpan, depth: number, visited: Set<string>) => {
    if (visited.has(span.spanId)) return;
    visited.add(span.spanId);
    const kids = childrenByParent.get(span.spanId) ?? [];
    const collapsed = collapsedIds.has(span.spanId);
    const offsetNs =
      span.startTimeUnixNano > startTimeUnixNano
        ? span.startTimeUnixNano - startTimeUnixNano
        : 0n;
    const spanNs =
      span.endTimeUnixNano > span.startTimeUnixNano
        ? span.endTimeUnixNano - span.startTimeUnixNano
        : 0n;
    const offsetPct = Math.min(99.5, Math.max(0, (Number(offsetNs) / Number(totalRangeNs)) * 100));
    const rawWidthPct = (Number(spanNs) / Number(totalRangeNs)) * 100;
    const widthPct = Math.max(0.8, Math.min(100 - offsetPct, rawWidthPct));

    const resolvedParent = effectiveParents.get(span.spanId);
    const stitchedVia =
      resolvedParent && resolvedParent.source !== "parent_span_id"
        ? resolvedParent.source
        : undefined;

    rows.push({
      span,
      depth,
      childCount: kids.length,
      collapsed,
      offsetPct,
      widthPct,
      isCriticalPath: criticalIds.has(span.spanId),
      serviceColorIndex: hashServiceIndex(span.serviceName),
      matchedSearch: matchesSpan(span),
      ...(stitchedVia ? { stitchedVia } : {}),
      ...(isTempoSpanReplay(span) ? { isReplay: true } : {}),
    });
    if (!collapsed) {
      for (const child of kids) walk(child, depth + 1, visited);
    }
  };
  for (const root of roots) walk(root, 0, new Set());
  return rows;
}

export function tempoSpansToE2eInputs(spans: readonly TempoSpan[]): E2eSpanInput[] {
  return spans.map((span) => {
    const safeResAttrs = sanitizeAttributeMapForPayloads(span.resourceAttributes, span.payloads);
    const safeSpanAttrs = sanitizeAttributeMapForPayloads(span.spanAttributes, span.payloads);
    const safeEvents = sanitizeEventsForPayloads(span.events, span.payloads);
    const mergedAttrs: Record<string, string> = {
      ...safeResAttrs,
      ...safeSpanAttrs,
      "service.name": span.serviceName,
      "sp.span.kind": span.kind,
    };
    if (
      span.payloads.http.requestBody.status === "present" &&
      span.httpRequestBody !== null
    ) {
      mergedAttrs["http.request.body.content"] = span.httpRequestBody;
    }
    if (
      span.payloads.http.responseBody.status === "present" &&
      span.httpResponseBody !== null
    ) {
      mergedAttrs["http.response.body.content"] = span.httpResponseBody;
    }
    if (
      span.payloads.http.requestHeaders.status === "present" &&
      span.httpRequestHeaders !== null
    ) {
      mergedAttrs[HTTP_REQUEST_HEADERS_KEY] = span.httpRequestHeaders;
    }
    if (
      span.payloads.http.responseHeaders.status === "present" &&
      span.httpResponseHeaders !== null
    ) {
      mergedAttrs[HTTP_RESPONSE_HEADERS_KEY] = span.httpResponseHeaders;
    }
    const inferredType =
      mergedAttrs["sp.span.type"] ||
      mergedAttrs["sp.observation.type"] ||
      (mergedAttrs["http.request.method"] || mergedAttrs["http.method"]
        ? span.kind === "CLIENT"
          ? "http.client"
          : "http.server"
        : "span");
    const e2eSpan: E2eSpanInput = {
      trace_id: span.traceId,
      span_id: span.spanId,
      parent_span_id: span.parentSpanId,
      name: span.name,
      span_type: inferredType,
      service_name: span.serviceName,
      span_kind: span.kind,
      start_time: span.startTimeIso,
      end_time: span.endTimeIso,
      status_code: span.statusCode,
      attributes: mergedAttrs,
      resource_attributes: safeResAttrs,
      events: safeEvents.map((ev) => ({
        name: ev.name,
        attributes: ev.attributes,
      })),
    };
    return sanitizeObservationSpanDetail(e2eSpan);
  });
}

export type TraceQlValidationResult =
  | { ok: true; normalized: string }
  | { ok: false; message: string };

export function validateTraceQl(raw: string): TraceQlValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, normalized: "{}" };
  let depth = 0;
  let inQuotes = false;
  let escaped = false;
  for (const ch of trimmed) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inQuotes) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes) {
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth < 0) {
          return { ok: false, message: "Unmatched closing brace '}' in TraceQL selector." };
        }
      }
    }
  }
  if (inQuotes) {
    return { ok: false, message: 'Unclosed double quote (") in TraceQL selector.' };
  }
  if (depth !== 0) {
    return { ok: false, message: "Unclosed brace '{' in TraceQL selector." };
  }
  if (!trimmed.startsWith("{")) {
    return { ok: false, message: "TraceQL selectors must start with '{', for example '{ status = error }'." };
  }
  return { ok: true, normalized: trimmed };
}

export type TraceChipFilters = {
  status?: "all" | "errors";
  sessionState?: "all" | "assigned" | "unassigned";
  serviceName?: string;
  agentName?: string;
};

function escapeTraceQlString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function unescapeTraceQlString(value: string): string {
  return value.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

function splitTopLevelTraceQlAnd(inner: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let inQuotes = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inQuotes) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes) {
      if (ch === "(" || ch === "{") depth += 1;
      else if (ch === ")" || ch === "}") depth = Math.max(0, depth - 1);
      else if (depth === 0 && ch === "&" && inner[i + 1] === "&") {
        const piece = inner.slice(start, i).trim();
        if (piece) parts.push(piece);
        start = i + 2;
        i += 1;
      }
    }
  }
  const tail = inner.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

export function decomposeTraceQlQuery(query: string): {
  chips: Required<TraceChipFilters>;
  customQuery: string;
} {
  const chips: Required<TraceChipFilters> = {
    status: "all",
    sessionState: "all",
    serviceName: "",
    agentName: "",
  };
  const trimmed = query.trim();
  if (!trimmed || trimmed === "{}") {
    return { chips, customQuery: "{}" };
  }
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return { chips, customQuery: trimmed };
  }
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return { chips, customQuery: "{}" };

  const customParts: string[] = [];
  for (const part of splitTopLevelTraceQlAnd(inner)) {
    if (part === "status = error") {
      chips.status = "errors";
      continue;
    }
    if (part === '.sp.session.id =~ ".+"') {
      chips.sessionState = "assigned";
      continue;
    }
    if (part === '.sp.session.id !~ ".+"') {
      chips.sessionState = "unassigned";
      continue;
    }
    const svcMatch = /^resource\.service\.name\s*=\s*"((?:\\.|[^"\\])*)"$/.exec(part);
    if (svcMatch) {
      chips.serviceName = unescapeTraceQlString(svcMatch[1] ?? "");
      continue;
    }
    const agentMatch = /^\.(?:sp\.)?agent\.name\s*=\s*"((?:\\.|[^"\\])*)"$/.exec(part);
    if (agentMatch) {
      chips.agentName = unescapeTraceQlString(agentMatch[1] ?? "");
      continue;
    }
    customParts.push(part);
  }
  return {
    chips,
    customQuery: customParts.length === 0 ? "{}" : `{ ${customParts.join(" && ")} }`,
  };
}

export function composeTraceQlQuery(
  chips: TraceChipFilters,
  customQuery: string,
): string {
  const predicates: string[] = [];
  const trimmed = customQuery.trim();
  if (trimmed && trimmed !== "{}") {
    const inner =
      trimmed.startsWith("{") && trimmed.endsWith("}")
        ? trimmed.slice(1, -1).trim()
        : trimmed;
    if (inner) predicates.push(inner);
  }
  if (chips.status === "errors" && !predicates.some((p) => p.includes("status = error"))) {
    predicates.push("status = error");
  }
  if (chips.sessionState === "assigned") {
    predicates.push('.sp.session.id =~ ".+"');
  } else if (chips.sessionState === "unassigned") {
    predicates.push('.sp.session.id !~ ".+"');
  }
  if (chips.serviceName?.trim()) {
    predicates.push(`resource.service.name = "${escapeTraceQlString(chips.serviceName.trim())}"`);
  }
  if (chips.agentName?.trim()) {
    predicates.push(`.agent.name = "${escapeTraceQlString(chips.agentName.trim())}"`);
  }
  return predicates.length === 0 ? "{}" : `{ ${predicates.join(" && ")} }`;
}

export function isNumericTraceQlAttribute(key: string, scope: "span" | "resource"): boolean {
  if (scope !== "span") return false;
  const bare = key.replace(/^(?:span\.|\.)/, "");
  return bare === "http.status_code" || bare === "http.response.status_code";
}

export function appendAttributeToTraceQl(
  currentQuery: string,
  key: string,
  value: string,
  scope: "span" | "resource",
): string {
  const selectorKey =
    scope === "resource"
      ? `resource.${key}`
      : key.startsWith("span.") || key.startsWith(".")
        ? key
        : `.${key}`;
  const trimmedValue = value.trim();
  const rhs =
    isNumericTraceQlAttribute(key, scope) && /^-?\d+$/.test(trimmedValue)
      ? trimmedValue
      : `"${escapeTraceQlString(value)}"`;
  const clause = `${selectorKey} = ${rhs}`;
  const trimmed = currentQuery.trim();
  if (!trimmed || trimmed === "{}") return `{ ${clause} }`;
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return `{ ${clause} }`;
    if (inner.includes(clause)) return trimmed;
    return `{ ${inner} && ${clause} }`;
  }
  return `{ ${clause} }`;
}

export function evaluateAgentTelemetryFallback(
  agentName: string,
  traces: readonly TempoSearchSummary[],
): string | null {
  if (traces.length === 0) return null;
  const unassignedCount = traces.filter((t) => !t.sessionId).length;
  const orphanCount = traces.filter((t) => t.orphanParentSpanId !== null).length;
  if (unassignedCount > 0) {
    return orphanCount > 0
      ? `Backend traces are arriving for "${agentName}" (${traces.length} trace${traces.length === 1 ? "" : "s"}, ${orphanCount} missing browser spans), without a Session ID yet. Open Inspect -> Traces to inspect them now, or check browser Content-Security-Policy and RecordSdk.init.`
      : `Backend traces are arriving for "${agentName}" (${traces.length} unassigned trace${traces.length === 1 ? "" : "s"}), without browser Session correlation yet. Open Inspect -> Traces to inspect them now, or trigger a browser request with RecordSdk.init.`;
  }
  return null;
}

export type TempoWindowBounds = {
  readonly startSec: number;
  readonly endSec: number;
};

export function computeRelativeTempoWindow(
  rangeSec: number,
  nowMs: number = Date.now(),
  bucketSec: number = 15,
): TempoWindowBounds {
  const safeBucketSec =
    Number.isFinite(bucketSec) && bucketSec > 0 ? Math.floor(bucketSec) : 15;
  const safeRangeSec =
    Number.isFinite(rangeSec) && rangeSec > 0 ? Math.floor(rangeSec) : 3600;
  const endSec = (Math.floor(nowMs / (safeBucketSec * 1000)) + 1) * safeBucketSec;
  return {
    startSec: endSec - safeRangeSec,
    endSec,
  };
}

export type TempoSearchOptions = {
  query: string;
  startSec?: number;
  endSec?: number;
  minDuration?: string;
  maxDuration?: string;
  limit?: number;
  /** Default: "recorded" (hides Arex replay traffic unless query explicitly references sp.replay.id / sp.mode). */
  replayTraffic?: ReplayTrafficFilter;
  /** Backwards-compatible alias for `replayTraffic`. */
  replayFilter?: ReplayTrafficFilter;
};

export async function searchTempoTraces(
  config: ExplorerConfig,
  options: TempoSearchOptions,
  signal?: AbortSignal,
): Promise<TempoSearchSummary[]> {
  const rawQuery = options.query.trim() || "{}";
  const replayMode: ReplayTrafficFilter =
    options.replayTraffic ?? options.replayFilter ?? "recorded";
  const explicitReplay = queryExplicitlyReferencesReplay(rawQuery);
  const effectiveQuery = applyReplayFilterToTraceQl(rawQuery, replayMode);
  const params = new URLSearchParams();
  params.set("q", effectiveQuery);
  if (options.startSec != null) params.set("start", String(options.startSec));
  if (options.endSec != null) params.set("end", String(options.endSec));
  if (options.minDuration?.trim()) params.set("minDuration", options.minDuration.trim());
  if (options.maxDuration?.trim()) params.set("maxDuration", options.maxDuration.trim());
  params.set("limit", String(options.limit ?? 50));
  const raw = await requestThelakeJson<unknown>(
    config,
    "GET",
    `/api/search?${params.toString()}`,
    undefined,
    signal,
  );
  const effectiveRaw =
    replayMode === "recorded" && !explicitReplay
      ? filterRawTempoSearchReplayTraces(raw)
      : filterRawTempoSearchReplayTraces(raw, { includeReplay: true });
  const parsed = parseTempoSearchResponse(effectiveRaw);
  if (replayMode === "recorded" && !explicitReplay) {
    return parsed.filter((item) => !item.isReplay);
  }
  return parsed;
}

export async function getTempoTrace(
  config: ExplorerConfig,
  traceId: string,
  signal?: AbortSignal,
): Promise<TempoTraceDetail> {
  const encoded = encodeURIComponent(traceId.trim().toLowerCase());
  const raw = await requestThelakeJson<unknown>(
    config,
    "GET",
    `/api/v2/traces/${encoded}`,
    undefined,
    signal,
  );
  return parseTempoTraceResponse(traceId, raw);
}

export type TempoTagListOptions = {
  readonly startSec?: number;
  readonly endSec?: number;
  readonly signal?: AbortSignal;
};

function normalizeTagListOptions(
  optionsOrSignal?: TempoTagListOptions | AbortSignal,
): TempoTagListOptions {
  if (!optionsOrSignal) return {};
  if (optionsOrSignal instanceof AbortSignal) {
    return { signal: optionsOrSignal };
  }
  return optionsOrSignal;
}

function buildTagWindowQueryString(options: TempoTagListOptions): string {
  const params = new URLSearchParams();
  if (options.startSec != null) params.set("start", String(options.startSec));
  if (options.endSec != null) params.set("end", String(options.endSec));
  const encoded = params.toString();
  return encoded ? `?${encoded}` : "";
}

const tempoTagsSchema = z.object({
  tagNames: z.array(z.string()).optional(),
  scopes: z
    .array(z.object({ tags: z.array(z.string()).optional() }))
    .optional(),
});

export async function listTempoTags(
  config: ExplorerConfig,
  optionsOrSignal?: TempoTagListOptions | AbortSignal,
): Promise<string[]> {
  const opts = normalizeTagListOptions(optionsOrSignal);
  const query = buildTagWindowQueryString(opts);
  const raw = await requestThelakeJson<unknown>(
    config,
    "GET",
    `/api/search/tags${query}`,
    undefined,
    opts.signal,
  );
  const parsed = tempoTagsSchema.safeParse(raw);
  if (!parsed.success) return [];
  const names = new Set<string>(parsed.data.tagNames ?? []);
  for (const scope of parsed.data.scopes ?? []) {
    for (const tag of scope.tags ?? []) names.add(tag);
  }
  return [...names].sort();
}

export type TempoTagDiscovery = {
  ensureLoaded: (
    config: ExplorerConfig,
    scopeKey: string,
    bounds: TempoWindowBounds,
    onResolved?: (tags: string[]) => void,
  ) => Promise<string[]>;
  dispose: () => void;
};

export function createTempoTagDiscovery(
  fetcher: typeof listTempoTags = listTempoTags,
): TempoTagDiscovery {
  let activeScopeKey: string | null = null;
  let cachedTags: string[] = [];
  let inflight: Promise<string[]> | null = null;
  let controller: AbortController | null = null;

  function resetScope(nextScope: string | null) {
    controller?.abort();
    controller = null;
    inflight = null;
    cachedTags = [];
    activeScopeKey = nextScope;
  }

  return {
    ensureLoaded(config, scopeKey, bounds, onResolved) {
      if (activeScopeKey !== scopeKey) {
        resetScope(scopeKey);
      }
      if (cachedTags.length > 0) {
        onResolved?.(cachedTags);
        return Promise.resolve(cachedTags);
      }
      if (inflight) {
        return onResolved
          ? inflight.then((tags) => {
              if (tags.length > 0 && activeScopeKey === scopeKey) {
                onResolved(tags);
              }
              return tags;
            })
          : inflight;
      }
      const ac = new AbortController();
      controller = ac;
      const pending = fetcher(config, {
        startSec: bounds.startSec,
        endSec: bounds.endSec,
        signal: ac.signal,
      })
        .catch(() => [])
        .then((tags) => {
          if (controller === ac) {
            controller = null;
            inflight = null;
            if (!ac.signal.aborted && tags.length > 0 && activeScopeKey === scopeKey) {
              cachedTags = tags;
              onResolved?.(tags);
            }
          }
          return tags;
        });
      inflight = pending;
      return pending;
    },
    dispose() {
      resetScope(null);
    },
  };
}

const tempoTagValuesSchema = z.object({
  tagValues: z
    .array(
      z.union([
        z.string(),
        z.object({ value: z.union([z.string(), z.number(), z.boolean()]).optional() }),
      ]),
    )
    .optional(),
});

export async function listTempoTagValues(
  config: ExplorerConfig,
  tag: string,
  optionsOrSignal?: TempoTagListOptions | AbortSignal,
): Promise<string[]> {
  const opts = normalizeTagListOptions(optionsOrSignal);
  const query = buildTagWindowQueryString(opts);
  const raw = await requestThelakeJson<unknown>(
    config,
    "GET",
    `/api/search/tag/${encodeURIComponent(tag)}/values${query}`,
    undefined,
    opts.signal,
  );
  const parsed = tempoTagValuesSchema.safeParse(raw);
  if (!parsed.success || !parsed.data.tagValues) return [];
  const out: string[] = [];
  for (const item of parsed.data.tagValues) {
    if (typeof item === "string") out.push(item);
    else if (item.value !== undefined) out.push(String(item.value));
  }
  return out;
}
