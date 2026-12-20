/**
 * Unified Softprobe `softprobe.telemetry.v1` payload normalizer for Explorer (§2, §3.2, §5.3.5, G13).
 *
 * Single source of truth for resolving HTTP, DB, RPC, and MQ payloads across:
 *   - Tempo `/api/traces/{id}` & `/api/v2/traces/{id}` (`tempoApi.ts`)
 *   - Span semantics & OBI helper coalescing (`spanSemantics.ts`)
 *   - E2E forest & trace graph (`e2eForest.ts`, `E2eTraceGraph.tsx`)
 *   - Windowed & unwindowed session detail views (`SessionDetailView.tsx`, `ProductSessionDetailView.tsx`)
 *   - Session trajectory builder (`sessionTrajectory.ts`)
 *   - Dev fixture proxy (`thelakeProxy.ts`)
 */

import type { SpanEvent } from "./api";

export const HTTP_REQUEST_BODY_ALIASES = [
  "http.request.body",
  "http.request.body.content",
  "http.request_body",
  "sp.http.request.body",
] as const;

export const HTTP_RESPONSE_BODY_ALIASES = [
  "http.response.body",
  "http.response.body.content",
  "http.response_body",
  "sp.http.response.body",
] as const;

/** Shared 8-key HTTP body alias table aligned with `docs/protocol-v1-golden/constants.json`. */
export const HTTP_BODY_ALIASES = {
  request: HTTP_REQUEST_BODY_ALIASES,
  response: HTTP_RESPONSE_BODY_ALIASES,
} as const;

export const HTTP_REQUEST_HEADERS_KEY = "http.request.headers" as const;
export const HTTP_RESPONSE_HEADERS_KEY = "http.response.headers" as const;

export const UNAUTHORIZED_TARGET_ATTRIBUTES = [
  "sp_target_request_json",
  "sp_target_response_json",
  "sp.target.request.json",
  "sp.target.response.json",
  "sp_target_req",
  "sp_target_resp",
] as const;

export const CANONICAL_EVENTS = {
  httpRequest: {
    name: "http.request",
    bodyKey: "http.request.body",
    headersKey: "http.request.headers",
  },
  httpResponse: {
    name: "http.response",
    bodyKey: "http.response.body",
    headersKey: "http.response.headers",
  },
  dbQuery: {
    name: "db.query",
    bodyKey: "db.query.text",
  },
  rpcRequest: {
    name: "rpc.request",
    bodyKey: "rpc.request.body",
  },
  rpcResponse: {
    name: "rpc.response",
    bodyKey: "rpc.response.body",
  },
  messagingMessage: {
    name: "messaging.message",
    bodyKey: "messaging.message.body",
    indexKey: "messaging.message.index",
    idKey: "messaging.message.id",
  },
} as const;

export const PAYLOAD_STATUS_KEYS = {
  capture: "payload.capture",
  headersCapture: "payload.headers.capture",
  omittedReason: "payload.omitted_reason",
  headersOmittedReason: "payload.headers.omitted_reason",
  truncated: "payload.truncated",
  redacted: "payload.redacted",
} as const;

/**
 * Policy & capture-control keys that MUST NEVER be blindly copied from a helper span
 * onto a parent span (prevents helper `payload.capture="disabled"` from overriding parent policy).
 */
export const PAYLOAD_CONTROL_KEYS = [
  PAYLOAD_STATUS_KEYS.capture,
  PAYLOAD_STATUS_KEYS.headersCapture,
  PAYLOAD_STATUS_KEYS.omittedReason,
  PAYLOAD_STATUS_KEYS.headersOmittedReason,
  PAYLOAD_STATUS_KEYS.truncated,
  PAYLOAD_STATUS_KEYS.redacted,
  "sp.obs.mode",
  "ingest_provenance",
] as const;

/** Strict §2 raw `session.id` grammar: printable non-space ASCII `0x21..=0x7E`, 1..=128 bytes, no trimming. */
export const SESSION_ID_REGEX = /^[\x21-\x7E]{1,128}$/;

export function isValidSessionId(raw: unknown): raw is string {
  return typeof raw === "string" && SESSION_ID_REGEX.test(raw);
}

/** Alias making the raw (non-trimming) §2 session.id validation explicit at call sites. */
export const isValidRawSessionId = isValidSessionId;

/**
 * Validate a raw `session.id` / `sp.session.id` without trimming.
 * Returns the exact raw string byte-for-byte when valid, or `null` when invalid/absent.
 */
export function validateRawSessionId(raw: unknown): string | null {
  return isValidSessionId(raw) ? raw : null;
}

/**
 * Extract the first valid raw session ID (`sp.session.id` > `session.id`) across attribute sources
 * WITHOUT trimming. Invalid raw values such as `" session+1 "` are rejected rather than trimmed.
 */
export function extractValidSessionIdFromAttrs(
  ...sources: readonly (Record<string, unknown> | null | undefined)[]
): string | null {
  for (const source of sources) {
    if (!source) continue;
    for (const key of ["sp.session.id", "session.id"] as const) {
      if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
      const valid = validateRawSessionId(source[key]);
      if (valid !== null) return valid;
    }
  }
  return null;
}

export type PayloadFieldStatus =
  | "present"
  | "absent"
  | "disabled"
  | "policy_suppressed"
  | "omitted";

export type PayloadFieldSource =
  | "canonical_event"
  | "physical_column"
  | "legacy_attribute"
  | "none";

export type ResolvedPayloadField = {
  /** Exact raw payload string (`""` when explicitly empty); `null` when absent, suppressed, or omitted. */
  readonly value: string | null;
  readonly status: PayloadFieldStatus;
  readonly omittedReason: string | null;
  readonly truncated: boolean;
  readonly redacted: boolean;
  readonly source: PayloadFieldSource;
};

export type NormalizedMessagingMessage = {
  readonly index: number | null;
  readonly id: string | null;
  readonly body: ResolvedPayloadField;
};

export type NormalizedSpanPayloads = {
  readonly http: {
    readonly requestBody: ResolvedPayloadField;
    readonly requestHeaders: ResolvedPayloadField;
    readonly responseBody: ResolvedPayloadField;
    readonly responseHeaders: ResolvedPayloadField;
    readonly requestHeadersMap: Record<string, string>;
    readonly responseHeadersMap: Record<string, string>;
    readonly hasAnyBody: boolean;
    readonly hasAnyHeaders: boolean;
  };
  readonly db: {
    readonly queryText: ResolvedPayloadField;
    readonly system: string | null;
    readonly operation: string | null;
    readonly namespace: string | null;
    readonly collection: string | null;
  };
  readonly rpc: {
    readonly requestBody: ResolvedPayloadField;
    readonly responseBody: ResolvedPayloadField;
    readonly system: string | null;
    readonly service: string | null;
    readonly method: string | null;
  };
  readonly messaging: {
    readonly system: string | null;
    readonly operation: string | null;
    readonly destination: string | null;
    readonly messages: readonly NormalizedMessagingMessage[];
  };
};

type RawAttributeMap = Record<string, unknown> | null | undefined;

export type PayloadNormalizableEvent = {
  readonly name?: string;
  readonly attributes?: RawAttributeMap;
};

export type PayloadNormalizableSpan = {
  readonly attributes?: RawAttributeMap;
  readonly spanAttributes?: RawAttributeMap;
  readonly resourceAttributes?: RawAttributeMap;
  readonly resource_attributes?: RawAttributeMap;
  readonly events?: readonly PayloadNormalizableEvent[] | null;
  readonly http_request_body?: string | null;
  readonly http_response_body?: string | null;
  readonly http_request_headers?: string | null;
  readonly http_response_headers?: string | null;
};

/**
 * Stringified boolean/number compatibility (`"true"`, `"false"`, `"1"`, `"0"`, `true`, `false`, `1`, `0`).
 */
export function parseCompatBoolean(raw: unknown): boolean {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw !== 0 && Number.isFinite(raw);
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "true" || normalized === "1") return true;
    if (normalized === "false" || normalized === "0" || normalized === "") return false;
  }
  return false;
}

export function parseCompatInteger(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isInteger(raw) ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^-?\d+$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

/**
 * Convert an attribute value into an opaque canonical payload string.
 *
 * CRITICAL (§2): NEVER strips `sp.json:` / `sp-json:`, NEVER trims whitespace,
 * NEVER base64-decodes lookalikes such as `"SGVsbG8="`, and preserves `""` byte-for-byte.
 */
function exactOpaqueString(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") return raw;
  if (typeof raw === "number") return Number.isFinite(raw) ? String(raw) : null;
  if (typeof raw === "boolean") return String(raw);
  try {
    return JSON.stringify(raw);
  } catch {
    return null;
  }
}

function trimmedNonEmptyString(raw: unknown): string | null {
  const s = exactOpaqueString(raw);
  if (s === null) return null;
  const trimmed = s.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function mergedSpanAttributes(span: PayloadNormalizableSpan | null | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (span?.attributes) {
    for (const [k, v] of Object.entries(span.attributes)) {
      if (v !== undefined) out[k] = v;
    }
  }
  if (span?.spanAttributes) {
    for (const [k, v] of Object.entries(span.spanAttributes)) {
      if (v !== undefined) out[k] = v;
    }
  }
  return out;
}

function firstExactFromRecord(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(record, key)) {
      const val = exactOpaqueString(record[key]);
      if (val !== null) return val;
    }
  }
  return null;
}

function absentField(): ResolvedPayloadField {
  return {
    value: null,
    status: "absent",
    omittedReason: null,
    truncated: false,
    redacted: false,
    source: "none",
  };
}

function suppressedField(
  status: "disabled" | "policy_suppressed",
  truncated = false,
  redacted = false,
): ResolvedPayloadField {
  return {
    value: null,
    status,
    omittedReason: null,
    truncated,
    redacted,
    source: "none",
  };
}

function omittedField(
  reason: string,
  truncated = false,
  redacted = false,
): ResolvedPayloadField {
  return {
    value: null,
    status: "omitted",
    omittedReason: reason,
    truncated,
    redacted,
    source: "canonical_event",
  };
}

type SpanSuppression = {
  readonly bodySuppressed: "disabled" | "policy_suppressed" | null;
  readonly headersSuppressed: "disabled" | null;
  readonly spanTruncated: boolean;
  readonly spanRedacted: boolean;
};

function readSpanSuppression(attrs: Record<string, unknown>): SpanSuppression {
  const bodyCap = trimmedNonEmptyString(attrs[PAYLOAD_STATUS_KEYS.capture])?.toLowerCase();
  const bodySuppressed =
    bodyCap === "disabled" || bodyCap === "policy_suppressed" ? bodyCap : null;
  const headersCap = trimmedNonEmptyString(
    attrs[PAYLOAD_STATUS_KEYS.headersCapture],
  )?.toLowerCase();
  const headersSuppressed = headersCap === "disabled" ? "disabled" : null;
  return {
    bodySuppressed,
    headersSuppressed,
    spanTruncated: parseCompatBoolean(attrs[PAYLOAD_STATUS_KEYS.truncated]),
    spanRedacted: parseCompatBoolean(attrs[PAYLOAD_STATUS_KEYS.redacted]),
  };
}

function normalizeHeaderEntryValue(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  if (Array.isArray(val)) {
    const parts = val
      .map((item) => normalizeHeaderEntryValue(item))
      .filter((item): item is string => item !== null);
    return parts.join(", ");
  }
  try {
    return JSON.stringify(val);
  } catch {
    return null;
  }
}

export function parseNormalizedHeadersJson(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const normalizedKey = k.trim().toLowerCase();
      if (!normalizedKey) continue;
      const normalizedVal = normalizeHeaderEntryValue(v);
      if (normalizedVal !== null) {
        out[normalizedKey] = normalizedVal;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function collectLegacyHeaderMap(
  attrs: Record<string, unknown>,
  side: "request" | "response",
): Record<string, string> {
  const prefix = `http.${side}.header.`;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (!key.startsWith(prefix)) continue;
    const headerName = key.slice(prefix.length).trim().toLowerCase();
    if (!headerName) continue;
    const normalizedVal = normalizeHeaderEntryValue(value);
    if (normalizedVal !== null) {
      out[headerName] = normalizedVal;
    }
  }
  return out;
}

function resolveHttpSide(
  events: readonly PayloadNormalizableEvent[],
  spanAttrs: Record<string, unknown>,
  suppression: SpanSuppression,
  side: "request" | "response",
  physicalBody: string | null | undefined,
  physicalHeaders: string | null | undefined,
): {
  readonly body: ResolvedPayloadField;
  readonly headers: ResolvedPayloadField;
  readonly headersMap: Record<string, string>;
} {
  const eventName =
    side === "request" ? CANONICAL_EVENTS.httpRequest.name : CANONICAL_EVENTS.httpResponse.name;
  const bodyAliases =
    side === "request" ? HTTP_BODY_ALIASES.request : HTTP_BODY_ALIASES.response;
  const headersKey =
    side === "request" ? HTTP_REQUEST_HEADERS_KEY : HTTP_RESPONSE_HEADERS_KEY;

  const matchingEvents = events.filter((ev) => ev?.name === eventName);

  // Merge duplicate and partial Events for this side.
  // Omission takes strict precedence over any body/headers value in another duplicate Event!
  let eventBodyOmittedReason: string | null = null;
  let eventHeadersOmittedReason: string | null = null;
  let eventBodyValue: string | null = null;
  let eventHeadersValue: string | null = null;
  let eventTruncated = suppression.spanTruncated;
  let eventRedacted = suppression.spanRedacted;

  for (const ev of matchingEvents) {
    const evAttrs = ev.attributes ?? {};
    if (parseCompatBoolean(evAttrs[PAYLOAD_STATUS_KEYS.truncated])) {
      eventTruncated = true;
    }
    if (parseCompatBoolean(evAttrs[PAYLOAD_STATUS_KEYS.redacted])) {
      eventRedacted = true;
    }
    if (eventBodyOmittedReason === null) {
      const reason = trimmedNonEmptyString(evAttrs[PAYLOAD_STATUS_KEYS.omittedReason]);
      if (reason) eventBodyOmittedReason = reason;
    }
    if (eventHeadersOmittedReason === null) {
      const reason = trimmedNonEmptyString(evAttrs[PAYLOAD_STATUS_KEYS.headersOmittedReason]);
      if (reason) eventHeadersOmittedReason = reason;
    }
    if (eventBodyValue === null) {
      eventBodyValue = firstExactFromRecord(evAttrs, bodyAliases);
    }
    if (eventHeadersValue === null) {
      eventHeadersValue = firstExactFromRecord(evAttrs, [headersKey]);
    }
  }

  // 1. Resolve body independently (span suppression > Event omission > canonical Event > physical column > legacy attrs).
  let body: ResolvedPayloadField;
  if (suppression.bodySuppressed !== null) {
    body = suppressedField(suppression.bodySuppressed, eventTruncated, eventRedacted);
  } else if (eventBodyOmittedReason !== null) {
    body = omittedField(eventBodyOmittedReason, eventTruncated, eventRedacted);
  } else if (eventBodyValue !== null) {
    body = {
      value: eventBodyValue,
      status: "present",
      omittedReason: null,
      truncated: eventTruncated,
      redacted: eventRedacted,
      source: "canonical_event",
    };
  } else if (typeof physicalBody === "string") {
    body = {
      value: physicalBody,
      status: "present",
      omittedReason: null,
      truncated: eventTruncated,
      redacted: eventRedacted,
      source: "physical_column",
    };
  } else {
    const legacyBody = firstExactFromRecord(spanAttrs, bodyAliases);
    if (legacyBody !== null) {
      body = {
        value: legacyBody,
        status: "present",
        omittedReason: null,
        truncated: eventTruncated,
        redacted: eventRedacted,
        source: "legacy_attribute",
      };
    } else {
      body = absentField();
    }
  }

  // 2. Resolve headers independently (global payload.capture suppression > headers.capture disabled > Event headers omission > canonical Event > physical column > legacy attrs).
  let headers: ResolvedPayloadField;
  let headersMap: Record<string, string> = {};
  if (suppression.bodySuppressed !== null) {
    headers = suppressedField(suppression.bodySuppressed, eventTruncated, eventRedacted);
  } else if (suppression.headersSuppressed !== null) {
    headers = suppressedField(suppression.headersSuppressed, eventTruncated, eventRedacted);
  } else if (eventHeadersOmittedReason !== null) {
    headers = omittedField(eventHeadersOmittedReason, eventTruncated, eventRedacted);
  } else if (eventHeadersValue !== null) {
    headers = {
      value: eventHeadersValue,
      status: "present",
      omittedReason: null,
      truncated: eventTruncated,
      redacted: eventRedacted,
      source: "canonical_event",
    };
    headersMap = parseNormalizedHeadersJson(eventHeadersValue);
  } else if (typeof physicalHeaders === "string") {
    headers = {
      value: physicalHeaders,
      status: "present",
      omittedReason: null,
      truncated: eventTruncated,
      redacted: eventRedacted,
      source: "physical_column",
    };
    headersMap = parseNormalizedHeadersJson(physicalHeaders);
  } else {
    const legacyHeadersRaw = firstExactFromRecord(spanAttrs, [headersKey]);
    if (legacyHeadersRaw !== null) {
      headers = {
        value: legacyHeadersRaw,
        status: "present",
        omittedReason: null,
        truncated: eventTruncated,
        redacted: eventRedacted,
        source: "legacy_attribute",
      };
      headersMap = parseNormalizedHeadersJson(legacyHeadersRaw);
    } else {
      const prefixMap = collectLegacyHeaderMap(spanAttrs, side);
      if (Object.keys(prefixMap).length > 0) {
        headersMap = prefixMap;
        headers = {
          value: JSON.stringify(prefixMap),
          status: "present",
          omittedReason: null,
          truncated: eventTruncated,
          redacted: eventRedacted,
          source: "legacy_attribute",
        };
      } else {
        headers = absentField();
      }
    }
  }

  return { body, headers, headersMap };
}

function resolveEventBodyField(
  events: readonly PayloadNormalizableEvent[],
  spanAttrs: Record<string, unknown>,
  suppression: SpanSuppression,
  eventName: string,
  eventBodyKeys: readonly string[],
  legacyAttrKeys: readonly string[],
  hasDomainContext: boolean,
): ResolvedPayloadField {
  const matchingEvents = events.filter((ev) => ev?.name === eventName);
  let eventOmittedReason: string | null = null;
  let eventValue: string | null = null;
  let truncated = suppression.spanTruncated;
  let redacted = suppression.spanRedacted;

  for (const ev of matchingEvents) {
    const evAttrs = ev.attributes ?? {};
    if (parseCompatBoolean(evAttrs[PAYLOAD_STATUS_KEYS.truncated])) truncated = true;
    if (parseCompatBoolean(evAttrs[PAYLOAD_STATUS_KEYS.redacted])) redacted = true;
    if (eventOmittedReason === null) {
      const reason = trimmedNonEmptyString(evAttrs[PAYLOAD_STATUS_KEYS.omittedReason]);
      if (reason) eventOmittedReason = reason;
    }
    if (eventValue === null) {
      eventValue = firstExactFromRecord(evAttrs, eventBodyKeys);
    }
  }

  if (suppression.bodySuppressed !== null) {
    // Only report a domain suppression status when the span actually belongs to that protocol domain.
    return hasDomainContext
      ? suppressedField(suppression.bodySuppressed, truncated, redacted)
      : absentField();
  }
  if (eventOmittedReason !== null) {
    return omittedField(eventOmittedReason, truncated, redacted);
  }
  if (eventValue !== null) {
    return {
      value: eventValue,
      status: "present",
      omittedReason: null,
      truncated,
      redacted,
      source: "canonical_event",
    };
  }
  const legacy = firstExactFromRecord(spanAttrs, legacyAttrKeys);
  if (legacy !== null) {
    return {
      value: legacy,
      status: "present",
      omittedReason: null,
      truncated,
      redacted,
      source: "legacy_attribute",
    };
  }
  return absentField();
}

function resolveMessagingPayloads(
  events: readonly PayloadNormalizableEvent[],
  spanAttrs: Record<string, unknown>,
  suppression: SpanSuppression,
): NormalizedSpanPayloads["messaging"] {
  const system = trimmedNonEmptyString(spanAttrs["messaging.system"]);
  const operation =
    trimmedNonEmptyString(spanAttrs["messaging.operation.name"]) ??
    trimmedNonEmptyString(spanAttrs["messaging.operation.type"]) ??
    trimmedNonEmptyString(spanAttrs["messaging.operation"]);
  const destination =
    trimmedNonEmptyString(spanAttrs["messaging.destination.name"]) ??
    trimmedNonEmptyString(spanAttrs["messaging.destination"]);

  const mqEvents = events.filter((ev) => ev?.name === CANONICAL_EVENTS.messagingMessage.name);
  const messages: NormalizedMessagingMessage[] = [];

  if (mqEvents.length > 0) {
    mqEvents.forEach((ev, idx) => {
      const evAttrs = ev.attributes ?? {};
      const msgIndex = parseCompatInteger(evAttrs[CANONICAL_EVENTS.messagingMessage.indexKey]) ?? idx;
      const msgId =
        trimmedNonEmptyString(evAttrs[CANONICAL_EVENTS.messagingMessage.idKey]) ??
        (mqEvents.length === 1 ? trimmedNonEmptyString(spanAttrs["messaging.message.id"]) : null);
      const truncated =
        suppression.spanTruncated || parseCompatBoolean(evAttrs[PAYLOAD_STATUS_KEYS.truncated]);
      const redacted =
        suppression.spanRedacted || parseCompatBoolean(evAttrs[PAYLOAD_STATUS_KEYS.redacted]);
      const omittedReason = trimmedNonEmptyString(evAttrs[PAYLOAD_STATUS_KEYS.omittedReason]);

      let body: ResolvedPayloadField;
      if (suppression.bodySuppressed !== null) {
        body = suppressedField(suppression.bodySuppressed, truncated, redacted);
      } else if (omittedReason !== null) {
        body = omittedField(omittedReason, truncated, redacted);
      } else {
        const val = firstExactFromRecord(evAttrs, [CANONICAL_EVENTS.messagingMessage.bodyKey]);
        body =
          val !== null
            ? {
                value: val,
                status: "present",
                omittedReason: null,
                truncated,
                redacted,
                source: "canonical_event",
              }
            : absentField();
      }
      messages.push({ index: msgIndex, id: msgId, body });
    });
  } else if (suppression.bodySuppressed !== null) {
    if (system || operation || destination || spanAttrs["messaging.message.body"] !== undefined) {
      messages.push({
        index: 0,
        id: trimmedNonEmptyString(spanAttrs["messaging.message.id"]),
        body: suppressedField(
          suppression.bodySuppressed,
          suppression.spanTruncated,
          suppression.spanRedacted,
        ),
      });
    }
  } else {
    const legacyMq = firstExactFromRecord(spanAttrs, [CANONICAL_EVENTS.messagingMessage.bodyKey]);
    if (legacyMq !== null) {
      messages.push({
        index: 0,
        id: trimmedNonEmptyString(spanAttrs["messaging.message.id"]),
        body: {
          value: legacyMq,
          status: "present",
          omittedReason: null,
          truncated: suppression.spanTruncated,
          redacted: suppression.spanRedacted,
          source: "legacy_attribute",
        },
      });
    }
  }

  return { system, operation, destination, messages };
}

/**
 * Resolve all canonical HTTP, DB, RPC, and MQ payloads for any Explorer span representation.
 */
export function normalizeSpanPayloads(
  span: PayloadNormalizableSpan | null | undefined,
): NormalizedSpanPayloads {
  const spanAttrs = mergedSpanAttributes(span);
  const events = Array.isArray(span?.events) ? span.events : [];
  const suppression = readSpanSuppression(spanAttrs);

  const req = resolveHttpSide(
    events,
    spanAttrs,
    suppression,
    "request",
    span?.http_request_body,
    span?.http_request_headers,
  );
  const resp = resolveHttpSide(
    events,
    spanAttrs,
    suppression,
    "response",
    span?.http_response_body,
    span?.http_response_headers,
  );

  const dbSystem =
    trimmedNonEmptyString(spanAttrs["db.system.name"]) ??
    trimmedNonEmptyString(spanAttrs["db.system"]);
  const dbOperation =
    trimmedNonEmptyString(spanAttrs["db.operation.name"]) ??
    trimmedNonEmptyString(spanAttrs["db.operation"]);
  const dbNamespace =
    trimmedNonEmptyString(spanAttrs["db.namespace"]) ??
    trimmedNonEmptyString(spanAttrs["db.name"]);
  const dbCollection =
    trimmedNonEmptyString(spanAttrs["db.collection.name"]) ??
    trimmedNonEmptyString(spanAttrs["db.sql.table"]);
  const hasDbContext =
    Boolean(dbSystem || dbOperation || dbNamespace || dbCollection) ||
    Object.prototype.hasOwnProperty.call(spanAttrs, CANONICAL_EVENTS.dbQuery.bodyKey) ||
    Object.prototype.hasOwnProperty.call(spanAttrs, "db.statement") ||
    events.some((ev) => ev?.name === CANONICAL_EVENTS.dbQuery.name);

  const dbQuery = resolveEventBodyField(
    events,
    spanAttrs,
    suppression,
    CANONICAL_EVENTS.dbQuery.name,
    [CANONICAL_EVENTS.dbQuery.bodyKey, "db.statement"],
    [CANONICAL_EVENTS.dbQuery.bodyKey, "db.statement"],
    hasDbContext,
  );

  const rpcSystem =
    trimmedNonEmptyString(spanAttrs["rpc.system.name"]) ??
    trimmedNonEmptyString(spanAttrs["rpc.system"]);
  const rpcService = trimmedNonEmptyString(spanAttrs["rpc.service"]);
  const rpcMethod = trimmedNonEmptyString(spanAttrs["rpc.method"]);
  const hasRpcContext =
    Boolean(rpcSystem || rpcService || rpcMethod) ||
    Object.prototype.hasOwnProperty.call(spanAttrs, CANONICAL_EVENTS.rpcRequest.bodyKey) ||
    Object.prototype.hasOwnProperty.call(spanAttrs, CANONICAL_EVENTS.rpcResponse.bodyKey) ||
    events.some(
      (ev) =>
        ev?.name === CANONICAL_EVENTS.rpcRequest.name ||
        ev?.name === CANONICAL_EVENTS.rpcResponse.name,
    );

  const rpcReq = resolveEventBodyField(
    events,
    spanAttrs,
    suppression,
    CANONICAL_EVENTS.rpcRequest.name,
    [CANONICAL_EVENTS.rpcRequest.bodyKey],
    [CANONICAL_EVENTS.rpcRequest.bodyKey],
    hasRpcContext,
  );
  const rpcResp = resolveEventBodyField(
    events,
    spanAttrs,
    suppression,
    CANONICAL_EVENTS.rpcResponse.name,
    [CANONICAL_EVENTS.rpcResponse.bodyKey],
    [CANONICAL_EVENTS.rpcResponse.bodyKey],
    hasRpcContext,
  );

  const messaging = resolveMessagingPayloads(events, spanAttrs, suppression);

  return {
    http: {
      requestBody: req.body,
      requestHeaders: req.headers,
      responseBody: resp.body,
      responseHeaders: resp.headers,
      requestHeadersMap: req.headersMap,
      responseHeadersMap: resp.headersMap,
      hasAnyBody: req.body.status === "present" || resp.body.status === "present",
      hasAnyHeaders: req.headers.status === "present" || resp.headers.status === "present",
    },
    db: {
      queryText: dbQuery,
      system: dbSystem,
      operation: dbOperation,
      namespace: dbNamespace,
      collection: dbCollection,
    },
    rpc: {
      requestBody: rpcReq,
      responseBody: rpcResp,
      system: rpcSystem,
      service: rpcService,
      method: rpcMethod,
    },
    messaging,
  };
}

/**
 * Only an `absent` field may be filled from a legacy OBI `http_body` helper span.
 * Present (including explicit `""`), omitted, disabled, and policy_suppressed fields
 * MUST NEVER be overwritten by helper spans or lower-priority attributes.
 */
export function canFillFieldFromHelper(field: ResolvedPayloadField): boolean {
  return field.status === "absent";
}

/**
 * Human-readable notice when a payload field was suppressed or omitted (used by UI panes).
 */
export function describePayloadFieldStatus(
  field: ResolvedPayloadField,
  label: string,
): string | null {
  switch (field.status) {
    case "disabled":
      return `${label} capture disabled by configuration.`;
    case "policy_suppressed":
      return `${label} suppressed by capture policy.`;
    case "omitted":
      return field.omittedReason
        ? `${label} omitted (${field.omittedReason}).`
        : `${label} omitted.`;
    case "present":
    case "absent":
      return null;
  }
}

/**
 * Returns true if the span carries HTTP semantics (method, URL, route, status, HTTP events, or HTTP columns).
 * Used to scope HTTP suppression notices to HTTP spans and prevent misleading cross-protocol messages.
 */
export function hasHttpProtocolContext(span: PayloadNormalizableSpan | null | undefined): boolean {
  if (!span) return false;
  if (
    typeof span.http_request_body === "string" ||
    typeof span.http_response_body === "string" ||
    typeof span.http_request_headers === "string" ||
    typeof span.http_response_headers === "string"
  ) {
    return true;
  }
  const events = Array.isArray(span.events) ? span.events : [];
  if (
    events.some(
      (ev) =>
        ev?.name === CANONICAL_EVENTS.httpRequest.name ||
        ev?.name === CANONICAL_EVENTS.httpResponse.name,
    )
  ) {
    return true;
  }
  const attrs = mergedSpanAttributes(span);
  for (const k of Object.keys(attrs)) {
    if (
      k === "http.request.method" ||
      k === "http.method" ||
      k === "http.response.status_code" ||
      k === "http.status_code" ||
      k === "http.route" ||
      k === "http.target" ||
      k === "url.full" ||
      k === "url.path" ||
      HTTP_REQUEST_BODY_ALIASES.includes(k as (typeof HTTP_REQUEST_BODY_ALIASES)[number]) ||
      HTTP_RESPONSE_BODY_ALIASES.includes(k as (typeof HTTP_RESPONSE_BODY_ALIASES)[number]) ||
      k === HTTP_REQUEST_HEADERS_KEY ||
      k === HTTP_RESPONSE_HEADERS_KEY
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Formats an optional summary for DB / RPC / MQ canonical payloads for display panes.
 * Preserves explicit empty string `""` when present and only emits protocol-scoped suppression notices
 * when the span actually belongs to that protocol domain.
 */
export function formatDomainInputPayload(payloads: NormalizedSpanPayloads): string | null {
  const hasDb =
    Boolean(
      payloads.db.system ||
        payloads.db.operation ||
        payloads.db.namespace ||
        payloads.db.collection,
    ) || payloads.db.queryText.status !== "absent";
  if (hasDb) {
    if (payloads.db.queryText.status === "present" && payloads.db.queryText.value !== null) {
      return payloads.db.queryText.value;
    }
    const dbNotice = describePayloadFieldStatus(payloads.db.queryText, "Database query");
    if (dbNotice) return dbNotice;
  }

  const hasRpc =
    Boolean(payloads.rpc.system || payloads.rpc.service || payloads.rpc.method) ||
    payloads.rpc.requestBody.status !== "absent" ||
    payloads.rpc.responseBody.status !== "absent";
  if (hasRpc) {
    if (payloads.rpc.requestBody.status === "present" && payloads.rpc.requestBody.value !== null) {
      return payloads.rpc.requestBody.value;
    }
    const rpcNotice = describePayloadFieldStatus(payloads.rpc.requestBody, "RPC request");
    if (rpcNotice) return rpcNotice;
  }

  if (payloads.messaging.messages.length > 0) {
    const lines: string[] = [];
    for (const msg of payloads.messaging.messages) {
      const header = msg.id
        ? `[message #${msg.index ?? 0} · ${msg.id}]`
        : `[message #${msg.index ?? 0}]`;
      if (msg.body.status === "present" && msg.body.value !== null) {
        lines.push(payloads.messaging.messages.length > 1 ? `${header}\n${msg.body.value}` : msg.body.value);
      } else {
        const notice = describePayloadFieldStatus(msg.body, "Message body");
        if (notice) lines.push(payloads.messaging.messages.length > 1 ? `${header}\n${notice}` : notice);
      }
    }
    if (lines.length > 0) return lines.join("\n\n");
  }

  return null;
}

export function formatDomainOutputPayload(payloads: NormalizedSpanPayloads): string | null {
  const hasRpc =
    Boolean(payloads.rpc.system || payloads.rpc.service || payloads.rpc.method) ||
    payloads.rpc.requestBody.status !== "absent" ||
    payloads.rpc.responseBody.status !== "absent";
  if (hasRpc) {
    if (payloads.rpc.responseBody.status === "present" && payloads.rpc.responseBody.value !== null) {
      return payloads.rpc.responseBody.value;
    }
    const rpcNotice = describePayloadFieldStatus(payloads.rpc.responseBody, "RPC response");
    if (rpcNotice) return rpcNotice;
  }
  return null;
}

function isFieldHidden(field: ResolvedPayloadField): boolean {
  return field.status !== "present" && field.status !== "absent";
}

function isGlobalBodySuppressed(payloads: NormalizedSpanPayloads): boolean {
  return (
    payloads.http.requestBody.status === "disabled" ||
    payloads.http.requestBody.status === "policy_suppressed"
  );
}

function isGlobalHeadersSuppressed(payloads: NormalizedSpanPayloads): boolean {
  return (
    payloads.http.requestHeaders.status === "disabled" ||
    payloads.http.requestHeaders.status === "policy_suppressed"
  );
}

/**
 * Strip unauthorized `sp_target_*` attributes and any suppressed/omitted payload/header keys
 * from a displayable attribute map (`spanAttributes`, `attributes`, `resourceAttributes`, `resource_attributes`).
 */
export function sanitizeAttributeMapForPayloads<T extends Record<string, unknown>>(
  attrs: T,
  payloads: NormalizedSpanPayloads,
): T {
  const globalBodySuppressed = isGlobalBodySuppressed(payloads);
  const hideReqBody = isFieldHidden(payloads.http.requestBody);
  const hideRespBody = isFieldHidden(payloads.http.responseBody);
  const hideReqHeaders = isFieldHidden(payloads.http.requestHeaders);
  const hideRespHeaders = isFieldHidden(payloads.http.responseHeaders);
  const hideDb = globalBodySuppressed || isFieldHidden(payloads.db.queryText);
  const hideRpcReq = globalBodySuppressed || isFieldHidden(payloads.rpc.requestBody);
  const hideRpcResp = globalBodySuppressed || isFieldHidden(payloads.rpc.responseBody);
  const hideMq =
    globalBodySuppressed ||
    payloads.messaging.messages.some((m) => isFieldHidden(m.body));

  let mutated = false;
  const next: Record<string, unknown> = { ...attrs };

  for (const forbidden of UNAUTHORIZED_TARGET_ATTRIBUTES) {
    if (Object.prototype.hasOwnProperty.call(next, forbidden)) {
      delete next[forbidden];
      mutated = true;
    }
  }
  if (hideReqBody) {
    for (const k of HTTP_BODY_ALIASES.request) {
      if (Object.prototype.hasOwnProperty.call(next, k)) {
        delete next[k];
        mutated = true;
      }
    }
    for (const k of Object.keys(next)) {
      if (k.startsWith("http.request.body.")) {
        delete next[k];
        mutated = true;
      }
    }
  }
  if (hideRespBody) {
    for (const k of HTTP_BODY_ALIASES.response) {
      if (Object.prototype.hasOwnProperty.call(next, k)) {
        delete next[k];
        mutated = true;
      }
    }
    for (const k of Object.keys(next)) {
      if (k.startsWith("http.response.body.")) {
        delete next[k];
        mutated = true;
      }
    }
  }
  if (hideReqHeaders) {
    if (Object.prototype.hasOwnProperty.call(next, HTTP_REQUEST_HEADERS_KEY)) {
      delete next[HTTP_REQUEST_HEADERS_KEY];
      mutated = true;
    }
    for (const k of Object.keys(next)) {
      if (k.startsWith("http.request.header.")) {
        delete next[k];
        mutated = true;
      }
    }
  }
  if (hideRespHeaders) {
    if (Object.prototype.hasOwnProperty.call(next, HTTP_RESPONSE_HEADERS_KEY)) {
      delete next[HTTP_RESPONSE_HEADERS_KEY];
      mutated = true;
    }
    for (const k of Object.keys(next)) {
      if (k.startsWith("http.response.header.")) {
        delete next[k];
        mutated = true;
      }
    }
  }
  if (hideDb) {
    for (const k of [CANONICAL_EVENTS.dbQuery.bodyKey, "db.statement"]) {
      if (Object.prototype.hasOwnProperty.call(next, k)) {
        delete next[k];
        mutated = true;
      }
    }
  }
  if (hideRpcReq && Object.prototype.hasOwnProperty.call(next, CANONICAL_EVENTS.rpcRequest.bodyKey)) {
    delete next[CANONICAL_EVENTS.rpcRequest.bodyKey];
    mutated = true;
  }
  if (hideRpcResp && Object.prototype.hasOwnProperty.call(next, CANONICAL_EVENTS.rpcResponse.bodyKey)) {
    delete next[CANONICAL_EVENTS.rpcResponse.bodyKey];
    mutated = true;
  }
  if (hideMq && Object.prototype.hasOwnProperty.call(next, CANONICAL_EVENTS.messagingMessage.bodyKey)) {
    delete next[CANONICAL_EVENTS.messagingMessage.bodyKey];
    mutated = true;
  }

  return mutated ? (next as T) : attrs;
}

/**
 * Strip unauthorized `sp_target_*` keys and any suppressed/omitted body or header keys
 * from every Span Event container while preserving non-payload metadata and omission markers.
 */
export function sanitizeEventsForPayloads<E extends PayloadNormalizableEvent>(
  events: readonly E[],
  payloads: NormalizedSpanPayloads,
): E[] {
  const globalBodySuppressed = isGlobalBodySuppressed(payloads);
  const globalHeadersSuppressed = isGlobalHeadersSuppressed(payloads);
  const hideReqBody = isFieldHidden(payloads.http.requestBody);
  const hideRespBody = isFieldHidden(payloads.http.responseBody);
  const hideReqHeaders = isFieldHidden(payloads.http.requestHeaders);
  const hideRespHeaders = isFieldHidden(payloads.http.responseHeaders);
  const hideDb = globalBodySuppressed || isFieldHidden(payloads.db.queryText);
  const hideRpcReq = globalBodySuppressed || isFieldHidden(payloads.rpc.requestBody);
  const hideRpcResp = globalBodySuppressed || isFieldHidden(payloads.rpc.responseBody);

  return events.map((ev) => {
    const rawAttrs = ev.attributes;
    if (!rawAttrs || typeof rawAttrs !== "object") return ev;
    const nextAttrs: Record<string, unknown> = { ...rawAttrs };
    let mutated = false;

    const del = (key: string) => {
      if (Object.prototype.hasOwnProperty.call(nextAttrs, key)) {
        delete nextAttrs[key];
        mutated = true;
      }
    };
    const delPrefix = (prefix: string) => {
      for (const k of Object.keys(nextAttrs)) {
        if (k.startsWith(prefix)) {
          delete nextAttrs[k];
          mutated = true;
        }
      }
    };

    for (const forbidden of UNAUTHORIZED_TARGET_ATTRIBUTES) del(forbidden);

    if (ev.name === CANONICAL_EVENTS.httpRequest.name) {
      if (hideReqBody) {
        for (const k of HTTP_BODY_ALIASES.request) del(k);
        delPrefix("http.request.body.");
      }
      if (hideReqHeaders) {
        del(HTTP_REQUEST_HEADERS_KEY);
        delPrefix("http.request.header.");
      }
    } else if (ev.name === CANONICAL_EVENTS.httpResponse.name) {
      if (hideRespBody) {
        for (const k of HTTP_BODY_ALIASES.response) del(k);
        delPrefix("http.response.body.");
      }
      if (hideRespHeaders) {
        del(HTTP_RESPONSE_HEADERS_KEY);
        delPrefix("http.response.header.");
      }
    } else if (ev.name === CANONICAL_EVENTS.dbQuery.name) {
      if (hideDb) {
        del(CANONICAL_EVENTS.dbQuery.bodyKey);
        del("db.statement");
      }
    } else if (ev.name === CANONICAL_EVENTS.rpcRequest.name) {
      if (hideRpcReq) del(CANONICAL_EVENTS.rpcRequest.bodyKey);
    } else if (ev.name === CANONICAL_EVENTS.rpcResponse.name) {
      if (hideRpcResp) del(CANONICAL_EVENTS.rpcResponse.bodyKey);
    } else if (ev.name === CANONICAL_EVENTS.messagingMessage.name) {
      const evOmitted = trimmedNonEmptyString(nextAttrs[PAYLOAD_STATUS_KEYS.omittedReason]) !== null;
      if (globalBodySuppressed || evOmitted) {
        del(CANONICAL_EVENTS.messagingMessage.bodyKey);
      }
    } else {
      if (globalBodySuppressed || hideReqBody) {
        for (const k of HTTP_BODY_ALIASES.request) del(k);
        delPrefix("http.request.body.");
      }
      if (globalBodySuppressed || hideRespBody) {
        for (const k of HTTP_BODY_ALIASES.response) del(k);
        delPrefix("http.response.body.");
      }
      if (globalHeadersSuppressed || hideReqHeaders) {
        del(HTTP_REQUEST_HEADERS_KEY);
        delPrefix("http.request.header.");
      }
      if (globalHeadersSuppressed || hideRespHeaders) {
        del(HTTP_RESPONSE_HEADERS_KEY);
        delPrefix("http.response.header.");
      }
      if (hideDb) {
        del(CANONICAL_EVENTS.dbQuery.bodyKey);
        del("db.statement");
      }
      if (hideRpcReq) del(CANONICAL_EVENTS.rpcRequest.bodyKey);
      if (hideRpcResp) del(CANONICAL_EVENTS.rpcResponse.bodyKey);
      if (globalBodySuppressed) del(CANONICAL_EVENTS.messagingMessage.bodyKey);
    }

    return mutated ? ({ ...ev, attributes: nextAttrs } as E) : ev;
  });
}

/**
 * Normalizes and sanitizes EVERY displayable container on a span (`attributes`, `spanAttributes`,
 * `resource_attributes`, `resourceAttributes`, `events`, and physical HTTP body/header columns)
 * according to the resolved 4-way + domain payload states so suppressed/omitted values and
 * unauthorized `sp_target_*` attributes can NEVER leak through raw evidence views.
 */
export function sanitizeObservationSpanDetail<T extends PayloadNormalizableSpan>(span: T): T {
  const payloads = normalizeSpanPayloads(span);
  let mutated = false;
  const out: Record<string, unknown> = { ...(span as Record<string, unknown>) };

  if (span.attributes && typeof span.attributes === "object") {
    const cleaned = sanitizeAttributeMapForPayloads(span.attributes, payloads);
    if (cleaned !== span.attributes) {
      out.attributes = cleaned;
      mutated = true;
    }
  }
  if (span.spanAttributes && typeof span.spanAttributes === "object") {
    const cleaned = sanitizeAttributeMapForPayloads(span.spanAttributes, payloads);
    if (cleaned !== span.spanAttributes) {
      out.spanAttributes = cleaned;
      mutated = true;
    }
  }
  if (span.resource_attributes && typeof span.resource_attributes === "object") {
    const cleaned = sanitizeAttributeMapForPayloads(span.resource_attributes, payloads);
    if (cleaned !== span.resource_attributes) {
      out.resource_attributes = cleaned;
      mutated = true;
    }
  }
  if (span.resourceAttributes && typeof span.resourceAttributes === "object") {
    const cleaned = sanitizeAttributeMapForPayloads(span.resourceAttributes, payloads);
    if (cleaned !== span.resourceAttributes) {
      out.resourceAttributes = cleaned;
      mutated = true;
    }
  }
  if (Array.isArray(span.events)) {
    const cleanedEvents = sanitizeEventsForPayloads(span.events, payloads);
    const changed =
      cleanedEvents.length !== span.events.length ||
      cleanedEvents.some((ev, idx) => ev !== span.events![idx]);
    if (changed) {
      out.events = cleanedEvents;
      mutated = true;
    }
  }
  if (isFieldHidden(payloads.http.requestBody) && span.http_request_body != null) {
    out.http_request_body = null;
    mutated = true;
  }
  if (isFieldHidden(payloads.http.responseBody) && span.http_response_body != null) {
    out.http_response_body = null;
    mutated = true;
  }
  if (isFieldHidden(payloads.http.requestHeaders) && span.http_request_headers != null) {
    out.http_request_headers = null;
    mutated = true;
  }
  if (isFieldHidden(payloads.http.responseHeaders) && span.http_response_headers != null) {
    out.http_response_headers = null;
    mutated = true;
  }

  return mutated ? (out as T) : span;
}

/**
 * Build canonical HTTP Span Events carrying ONLY eligible `present` fields from a legacy OBI
 * `http_body` helper span (where the parent's corresponding field is strictly `absent`),
 * preserving per-side `payload.truncated` / `payload.redacted` capture metadata without ever
 * leaking helper capture-policy overrides (`payload.capture`, `payload.headers.capture`, or
 * omission markers) onto the parent span.
 */
export function buildEligibleHelperHttpEvents(
  parentPayloads: NormalizedSpanPayloads,
  helperPayloads: NormalizedSpanPayloads,
): Array<{ readonly name: string; readonly attributes: Record<string, string> }> {
  const out: Array<{ readonly name: string; readonly attributes: Record<string, string> }> = [];

  const reqAttrs: Record<string, string> = {};
  let reqTruncated = false;
  let reqRedacted = false;
  if (
    canFillFieldFromHelper(parentPayloads.http.requestBody) &&
    helperPayloads.http.requestBody.status === "present" &&
    helperPayloads.http.requestBody.value !== null
  ) {
    reqAttrs[CANONICAL_EVENTS.httpRequest.bodyKey] = helperPayloads.http.requestBody.value;
    reqTruncated = reqTruncated || helperPayloads.http.requestBody.truncated;
    reqRedacted = reqRedacted || helperPayloads.http.requestBody.redacted;
  }
  if (
    canFillFieldFromHelper(parentPayloads.http.requestHeaders) &&
    helperPayloads.http.requestHeaders.status === "present" &&
    helperPayloads.http.requestHeaders.value !== null
  ) {
    reqAttrs[CANONICAL_EVENTS.httpRequest.headersKey] = helperPayloads.http.requestHeaders.value;
    reqTruncated = reqTruncated || helperPayloads.http.requestHeaders.truncated;
    reqRedacted = reqRedacted || helperPayloads.http.requestHeaders.redacted;
  }
  if (Object.keys(reqAttrs).length > 0) {
    if (reqTruncated) reqAttrs[PAYLOAD_STATUS_KEYS.truncated] = "true";
    if (reqRedacted) reqAttrs[PAYLOAD_STATUS_KEYS.redacted] = "true";
    out.push({ name: CANONICAL_EVENTS.httpRequest.name, attributes: reqAttrs });
  }

  const respAttrs: Record<string, string> = {};
  let respTruncated = false;
  let respRedacted = false;
  if (
    canFillFieldFromHelper(parentPayloads.http.responseBody) &&
    helperPayloads.http.responseBody.status === "present" &&
    helperPayloads.http.responseBody.value !== null
  ) {
    respAttrs[CANONICAL_EVENTS.httpResponse.bodyKey] = helperPayloads.http.responseBody.value;
    respTruncated = respTruncated || helperPayloads.http.responseBody.truncated;
    respRedacted = respRedacted || helperPayloads.http.responseBody.redacted;
  }
  if (
    canFillFieldFromHelper(parentPayloads.http.responseHeaders) &&
    helperPayloads.http.responseHeaders.status === "present" &&
    helperPayloads.http.responseHeaders.value !== null
  ) {
    respAttrs[CANONICAL_EVENTS.httpResponse.headersKey] = helperPayloads.http.responseHeaders.value;
    respTruncated = respTruncated || helperPayloads.http.responseHeaders.truncated;
    respRedacted = respRedacted || helperPayloads.http.responseHeaders.redacted;
  }
  if (Object.keys(respAttrs).length > 0) {
    if (respTruncated) respAttrs[PAYLOAD_STATUS_KEYS.truncated] = "true";
    if (respRedacted) respAttrs[PAYLOAD_STATUS_KEYS.redacted] = "true";
    out.push({ name: CANONICAL_EVENTS.httpResponse.name, attributes: respAttrs });
  }

  return out;
}

/**
 * Helper used to project normalized HTTP fields onto a `SpanEvent` array when folding
 * a legacy OBI `http_body` helper span onto a parent span whose fields are `absent`.
 * Strips helper capture/omission controls and only carries eligible `present` helper fields
 * together with their truncation/redaction metadata.
 */
export function mergeHelperEventsRespectingParent(
  parentEvents: readonly SpanEvent[],
  helperEvents: readonly SpanEvent[],
  parentPayloads: NormalizedSpanPayloads,
  helperPayloads?: NormalizedSpanPayloads,
): SpanEvent[] {
  const out = [...parentEvents];
  const resolvedHelper =
    helperPayloads ??
    normalizeSpanPayloads({
      events: helperEvents,
    });
  const eligibleHttpEvents = buildEligibleHelperHttpEvents(parentPayloads, resolvedHelper);
  for (const ev of eligibleHttpEvents) {
    out.push({
      name: ev.name,
      attributes: ev.attributes,
    });
  }
  for (const ev of helperEvents) {
    if (
      ev.name === CANONICAL_EVENTS.httpRequest.name ||
      ev.name === CANONICAL_EVENTS.httpResponse.name
    ) {
      continue;
    }
    out.push(ev);
  }
  return out;
}
