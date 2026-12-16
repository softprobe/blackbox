/**
 * Unified Softprobe Blackbox <-> Arex trace stitching & replay traffic helpers
 * (Phase 1 Block 4 — aligned with docs/contracts/propagation-v1.json).
 */

export type ParentStitchSource =
  | "parent_span_id"
  | "sp.upstream.sid"
  | "sp.upstream.span_id";

export type ResolvedSpanParent = {
  readonly parentId: string;
  readonly source: ParentStitchSource;
};

export type ReplayTrafficFilter = "recorded" | "all" | "replay";

export type ArexReplayMetadata = {
  readonly isReplay: boolean;
  readonly replayId: string | null;
  readonly mode: string | null;
  readonly recordTraceId: string | null;
};

type AttributeRecord = Record<string, string | undefined> | null | undefined;

export type ReplayInspectableSpan = {
  readonly attributes?: AttributeRecord;
  readonly spanAttributes?: AttributeRecord;
  readonly resourceAttributes?: AttributeRecord;
  readonly resource_attributes?: AttributeRecord;
};

const HEX_SPAN_ID_RE = /^[0-9a-fA-F]{16}$/;
const ZERO_SPAN_ID_RE = /^0{16}$/;

/**
 * TraceQL predicates evaluated by TheLake `/api/search` (DuckDB RE2 + Rust regex).
 * Excludes Arex replay spans marked by `sp.replay.id`, legacy `sp.replay_id`,
 * `record_replay_id`, `sp.record.replay_id`, or `sp.mode` in {"replay", "full-replay"}.
 * Never matches web rrweb recordings (`sp.observation.type = "recording"`).
 */
export const EXCLUDE_REPLAY_TRACEQL_CLAUSE =
  '.sp.replay.id !~ ".+" && .sp.replay_id !~ ".+" && .record_replay_id !~ ".+" && .sp.record.replay_id !~ ".+" && .sp.mode !~ "(?i)^(replay|full-replay)$"';

export const ONLY_REPLAY_TRACEQL_CLAUSE =
  '(.sp.replay.id =~ ".+" || .sp.replay_id =~ ".+" || .record_replay_id =~ ".+" || .sp.record.replay_id =~ ".+" || .sp.mode =~ "(?i)^(replay|full-replay)$")';

const EXPLICIT_REPLAY_FIELD_RE =
  /(?:^|[\s({&|])(?:\.|span\.|resource\.)(?:sp\.replay\.id|sp\.replay_id|record_replay_id|sp\.record\.replay_id|sp\.mode)(?=[\s=!<>~)}]|$)/;

function firstNonEmptyAttr(
  sources: readonly AttributeRecord[],
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    for (const source of sources) {
      const raw = source?.[key];
      if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (trimmed) return trimmed;
      }
    }
  }
  return null;
}

export function isArexReplayMode(mode: string | null | undefined): boolean {
  if (!mode) return false;
  const normalized = mode.trim().toLowerCase();
  return normalized === "replay" || normalized === "full-replay";
}

export function extractArexReplayMetadata(
  attrs?: AttributeRecord,
  resourceAttrs?: AttributeRecord,
): ArexReplayMetadata {
  const sources: readonly AttributeRecord[] = [attrs, resourceAttrs];
  const replayId = firstNonEmptyAttr(sources, [
    "sp.replay.id",
    "sp.replay_id",
    "record_replay_id",
    "sp.record.replay_id",
  ]);
  const mode = firstNonEmptyAttr(sources, ["sp.mode"]);
  const recordTraceId = firstNonEmptyAttr(sources, ["sp.record.trace_id"]);
  const isReplay = replayId !== null || isArexReplayMode(mode);
  return { isReplay, replayId, mode, recordTraceId };
}

export function isArexReplayAttributes(
  attrs?: AttributeRecord,
  resourceAttrs?: AttributeRecord,
): boolean {
  return extractArexReplayMetadata(attrs, resourceAttrs).isReplay;
}

export function isArexReplaySpan(
  span: ReplayInspectableSpan | null | undefined,
  detail?: ReplayInspectableSpan | null | undefined,
): boolean {
  if (!span && !detail) return false;
  const sources: readonly AttributeRecord[] = [
    detail?.spanAttributes,
    detail?.attributes,
    span?.spanAttributes,
    span?.attributes,
    detail?.resourceAttributes,
    detail?.resource_attributes,
    span?.resourceAttributes,
    span?.resource_attributes,
  ];
  const replayId = firstNonEmptyAttr(sources, [
    "sp.replay.id",
    "sp.replay_id",
    "record_replay_id",
    "sp.record.replay_id",
  ]);
  if (replayId !== null) return true;
  const mode = firstNonEmptyAttr(sources, ["sp.mode"]);
  return isArexReplayMode(mode);
}

export function parseReplayTrafficFilter(
  raw: string | null | undefined,
): ReplayTrafficFilter | undefined {
  if (raw === "recorded" || raw === "all" || raw === "replay") return raw;
  return undefined;
}

function stripDoubleQuotedStrings(input: string): string {
  let out = "";
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (escaped) {
      escaped = false;
      out += " ";
      continue;
    }
    if (ch === "\\" && inQuotes) {
      escaped = true;
      out += " ";
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      out += " ";
      continue;
    }
    out += inQuotes ? " " : ch;
  }
  return out;
}

export function queryExplicitlyReferencesReplay(query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed || trimmed === "{}") return false;
  const unquoted = stripDoubleQuotedStrings(trimmed);
  return EXPLICIT_REPLAY_FIELD_RE.test(unquoted);
}

function hasTopLevelTraceQlOr(inner: string): boolean {
  let inQuotes = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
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
      else if (depth === 0 && ch === "|" && inner[i + 1] === "|") return true;
    }
  }
  return false;
}

export function applyReplayFilterToTraceQl(
  query: string,
  mode: ReplayTrafficFilter,
): string {
  const trimmed = query.trim() || "{}";
  if (mode === "all") return trimmed;
  if (queryExplicitlyReferencesReplay(trimmed)) return trimmed;
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return trimmed;
  const inner = trimmed.slice(1, -1).trim();
  const clause =
    mode === "replay" ? ONLY_REPLAY_TRACEQL_CLAUSE : EXCLUDE_REPLAY_TRACEQL_CLAUSE;
  if (!inner) return `{ ${clause} }`;
  const wrappedInner = hasTopLevelTraceQlOr(inner) ? `(${inner})` : inner;
  return `{ ${wrappedInner} && ${clause} }`;
}

export type TraceParentStitchAdapter<T> = {
  readonly getId: (span: T) => string;
  readonly getParentId: (span: T) => string | null | undefined;
  readonly getAttributes: (span: T) => AttributeRecord;
  readonly compareChronologically: (a: T, b: T) => number;
};

function matchCandidateSpanId(
  raw: string | null | undefined,
  selfId: string,
  canonicalIdByKey: ReadonlyMap<string, string>,
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || ZERO_SPAN_ID_RE.test(trimmed)) return null;
  const exact = canonicalIdByKey.get(trimmed);
  if (exact) return exact === selfId ? null : exact;
  if (HEX_SPAN_ID_RE.test(trimmed)) {
    const lower = canonicalIdByKey.get(trimmed.toLowerCase());
    if (lower) return lower === selfId ? null : lower;
  }
  return null;
}

/**
 * Resolves effective parent span IDs within a single trace according to
 * `propagation-v1.json#blackboxIdentityAndParentResolution.explorerGraphStitchingPriority`:
 *   1. `parent_span_id` (if present in trace span set)
 *   2. `attributes['sp.upstream.sid']` (if present in trace span set)
 *   3. `attributes['sp.upstream.span_id']` (if present in trace span set)
 *   4. Independent sub-root (absent from returned map)
 *
 * Guarantees cycle-freedom by deterministically breaking cycles (preferring to
 * break stitched edges before explicit `parent_span_id` edges, and otherwise
 * breaking the chronologically earliest span in the cycle).
 */
export function resolveTraceEffectiveParents<T>(
  spans: readonly T[],
  adapter: TraceParentStitchAdapter<T>,
): Map<string, ResolvedSpanParent> {
  const byId = new Map<string, T>();
  const canonicalIdByKey = new Map<string, string>();

  for (const span of spans) {
    const id = adapter.getId(span);
    if (!id || byId.has(id)) continue;
    byId.set(id, span);
    canonicalIdByKey.set(id, id);
    if (HEX_SPAN_ID_RE.test(id)) {
      const lower = id.toLowerCase();
      if (!canonicalIdByKey.has(lower)) {
        canonicalIdByKey.set(lower, id);
      }
    }
  }

  const resolved = new Map<string, ResolvedSpanParent>();

  for (const [id, span] of byId.entries()) {
    const explicit = matchCandidateSpanId(
      adapter.getParentId(span),
      id,
      canonicalIdByKey,
    );
    if (explicit) {
      resolved.set(id, { parentId: explicit, source: "parent_span_id" });
      continue;
    }
    const attrs = adapter.getAttributes(span);
    const upstreamSid = matchCandidateSpanId(
      attrs?.["sp.upstream.sid"],
      id,
      canonicalIdByKey,
    );
    if (upstreamSid) {
      resolved.set(id, { parentId: upstreamSid, source: "sp.upstream.sid" });
      continue;
    }
    const upstreamSpanId = matchCandidateSpanId(
      attrs?.["sp.upstream.span_id"],
      id,
      canonicalIdByKey,
    );
    if (upstreamSpanId) {
      resolved.set(id, { parentId: upstreamSpanId, source: "sp.upstream.span_id" });
    }
  }

  // Deterministic cycle breaking (every span has out-degree <= 1).
  const state = new Map<string, 0 | 1 | 2>();
  for (const id of byId.keys()) {
    if ((state.get(id) ?? 0) !== 0) continue;

    const chain: string[] = [];
    const indexInChain = new Map<string, number>();
    let cur: string | undefined = id;

    while (cur) {
      const st = state.get(cur) ?? 0;
      if (st === 2) break;
      if (st === 1) {
        const cycleStart = indexInChain.get(cur) ?? 0;
        const cycleIds = chain.slice(cycleStart);
        const stitchedInCycle = cycleIds.filter(
          (cid) => resolved.get(cid)?.source !== "parent_span_id",
        );
        const candidates = stitchedInCycle.length > 0 ? stitchedInCycle : cycleIds;
        candidates.sort((a, b) =>
          adapter.compareChronologically(byId.get(a)!, byId.get(b)!),
        );
        const toBreak = candidates[0];
        if (toBreak) {
          resolved.delete(toBreak);
        }
        break;
      }
      state.set(cur, 1);
      indexInChain.set(cur, chain.length);
      chain.push(cur);
      cur = resolved.get(cur)?.parentId;
    }

    for (const cid of chain) {
      state.set(cid, 2);
    }
  }

  return resolved;
}
