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

export type SpObsMode = "legacy" | "direct_obs" | "obs_disabled";

type AttributeRecord = Record<string, unknown> | null | undefined;

export type ReplayInspectableSpan = {
  readonly attributes?: AttributeRecord;
  readonly spanAttributes?: AttributeRecord;
  readonly resourceAttributes?: AttributeRecord;
  readonly resource_attributes?: AttributeRecord;
  readonly record_replay_id?: unknown;
  readonly recordReplayId?: unknown;
  readonly record_environment?: unknown;
  readonly recordEnvironment?: unknown;
};

const HEX_SPAN_ID_RE = /^[0-9a-fA-F]{16}$/;
const ZERO_SPAN_ID_RE = /^0{16}$/;

const REPLAY_ID_ATTR_KEYS = [
  "sp.replay.id",
  "sp.replay_id",
  "sp_replay_id",
  "record_replay_id",
  "sp.record.replay_id",
  "sp.rec.replay_id",
  "arex-replay-id",
  "sp.arex.replay.id",
  "arex_replay_id",
  "arex.replay.id",
] as const;

const RECORD_ENV_ATTR_KEYS = [
  "record_environment",
  "sp_record_environment",
  "sp.rec.env",
  "sp.record.environment",
  "arex.record.environment",
] as const;

const REPLAY_MODE_ATTR_KEYS = ["sp.mode", "sp_mode"] as const;

/**
 * RE2/Rust-compatible pattern matching any non-empty `sp.obs.mode` that is NOT exact `"legacy"`.
 *
 * NOTE on TheLake TraceQL SQL (`thelake/src/sql/tempo/mod.rs` & `compat/tempo/traceql.rs`):
 * TheLake's TraceQL grammar has no `nil` keyword and compiles `!~` via
 * `NOT regexp_matches(COALESCE(CAST(actual AS VARCHAR), ''), pattern)`, so any `!~` pattern that
 * matches `""` would reject SQL `NULL` (pure observation spans). Using this scoped non-legacy
 * pattern on BOTH `span.sp.obs.mode` and `resource.sp.obs.mode` rejects every non-empty
 * non-`"legacy"` value independently across both containers without dropping absent-key spans,
 * while present `""` and non-string/`null` values are rejected fail-closed by TheLake's
 * unconditional server-side `tempo_obs_isolation_filter_sql()` AND Explorer's client-side
 * `isObsModeVisibleAttributes` / `filterRawTempoSearchReplayTraces`.
 */
const NON_LEGACY_NON_EMPTY_OBS_MODE_RE =
  "(?s)^([^l].*|l($|[^e].*|e($|[^g].*|g($|[^a].*|a($|[^c].*|c($|[^y].*|y.+))))))$";

const REPLAY_MODE_TRACEQL_RE = "(?i)^\\\\s*(replay|full-replay)\\\\s*$";
const REPLAY_ENV_TWO_TRACEQL_RE = "^\\\\s*\\\\+?0*2\\\\s*$";

/**
 * Spec B §5.4 / v3.1 §1.2 3-state mixed-fleet observation isolation clause (`SB-P0-01`).
 * Independently checks `span.sp.obs.mode` and `resource.sp.obs.mode` so a `"legacy"` value on one
 * scope can never mask a non-legacy value on the other, and never uses `!~ ".+"`.
 */
export const OBS_MODE_ISOLATION_TRACEQL_CLAUSE =
  `span.sp.obs.mode !~ "${NON_LEGACY_NON_EMPTY_OBS_MODE_RE}" && resource.sp.obs.mode !~ "${NON_LEGACY_NON_EMPTY_OBS_MODE_RE}"`;

const REPLAY_EXCLUSION_PREDICATES: readonly string[] = [
  ...REPLAY_ID_ATTR_KEYS.flatMap((k) => [
    `span.${k} !~ "\\\\S"`,
    `resource.${k} !~ "\\\\S"`,
  ]),
  ...REPLAY_MODE_ATTR_KEYS.flatMap((k) => [
    `span.${k} !~ "${REPLAY_MODE_TRACEQL_RE}"`,
    `resource.${k} !~ "${REPLAY_MODE_TRACEQL_RE}"`,
  ]),
  ...RECORD_ENV_ATTR_KEYS.flatMap((k) => [
    `span.${k} !~ "${REPLAY_ENV_TWO_TRACEQL_RE}"`,
    `resource.${k} !~ "${REPLAY_ENV_TWO_TRACEQL_RE}"`,
  ]),
];

const REPLAY_ONLY_EXCLUSION_TRACEQL_CLAUSE = REPLAY_EXCLUSION_PREDICATES.join(" && ");

/**
 * TraceQL predicates evaluated by TheLake `/api/search` (DuckDB RE2 + Rust regex).
 * Excludes Arex replay spans marked on either span or resource attributes by any canonical or
 * legacy replay ID key, `sp.mode` / `sp_mode` in {"replay", "full-replay"} (with optional
 * surrounding whitespace), or any record environment key parsing to integer `2` (`"2"`, `"02"`,
 * `"+2"`, `" 2 "`), and enforces v3.1 §1.2 3-state `sp.obs.mode` isolation on both scopes.
 * Never matches web rrweb recordings (`sp.observation.type = "recording"`).
 */
export const EXCLUDE_REPLAY_TRACEQL_CLAUSE = `${REPLAY_ONLY_EXCLUSION_TRACEQL_CLAUSE} && ${OBS_MODE_ISOLATION_TRACEQL_CLAUSE}`;

const ONLY_REPLAY_PREDICATES: readonly string[] = [
  ...REPLAY_ID_ATTR_KEYS.flatMap((k) => [
    `span.${k} =~ "\\\\S"`,
    `resource.${k} =~ "\\\\S"`,
  ]),
  ...REPLAY_MODE_ATTR_KEYS.flatMap((k) => [
    `span.${k} =~ "${REPLAY_MODE_TRACEQL_RE}"`,
    `resource.${k} =~ "${REPLAY_MODE_TRACEQL_RE}"`,
  ]),
  ...RECORD_ENV_ATTR_KEYS.flatMap((k) => [
    `span.${k} =~ "${REPLAY_ENV_TWO_TRACEQL_RE}"`,
    `resource.${k} =~ "${REPLAY_ENV_TWO_TRACEQL_RE}"`,
  ]),
];

export const ONLY_REPLAY_TRACEQL_CLAUSE = `(${ONLY_REPLAY_PREDICATES.join(" || ")})`;

const REPLAY_ID_TRACEQL_FIELDS = new Set<string>(REPLAY_ID_ATTR_KEYS);

const REPLAY_ENV_TRACEQL_FIELDS = new Set<string>(RECORD_ENV_ATTR_KEYS);

const REPLAY_MODE_TRACEQL_FIELDS = new Set<string>(REPLAY_MODE_ATTR_KEYS);

const POSIX_CLASS_MAP: Record<string, string> = {
  alnum: "A-Za-z0-9",
  alpha: "A-Za-z",
  ascii: "\\x00-\\x7F",
  blank: " \\t",
  cntrl: "\\x00-\\x1F\\x7F",
  digit: "0-9",
  graph: "\\x21-\\x7E",
  lower: "a-z",
  print: "\\x20-\\x7E",
  punct: "!-/:-@\\[-`{-~",
  space: "\\s",
  upper: "A-Z",
  word: "A-Za-z0-9_",
  xdigit: "0-9A-Fa-f",
};

function compileTraceQlRegex(pattern: string): RegExp | null {
  let body = pattern;
  let flags = "";
  const inlineFlagMatch = body.match(/^\(\?([imsU-]+)\)/);
  if (inlineFlagMatch) {
    const rawFlags = inlineFlagMatch[1]!;
    body = body.slice(inlineFlagMatch[0].length);
    const enabled = rawFlags.split("-")[0] ?? "";
    if (enabled.includes("i")) flags += "i";
    if (enabled.includes("m")) flags += "m";
    if (enabled.includes("s")) flags += "s";
  }
  // Translate RE2 POSIX character classes (including negated [[:^name:]]) so JS RegExp matches RE2 semantics;
  // enable /u when Unicode property escapes (\p{...}/\P{...}) are present; fail closed on unknown POSIX syntax.
  let unsupported = false;
  body = body.replace(/\[\[:\^([a-z]+):\]\]/g, (_m, name: string) => {
    const mapped = POSIX_CLASS_MAP[name];
    if (!mapped) {
      unsupported = true;
      return "";
    }
    return `[^${mapped}]`;
  });
  body = body.replace(/\[:([a-z]+):\]/g, (_m, name: string) => {
    const mapped = POSIX_CLASS_MAP[name];
    if (!mapped) {
      unsupported = true;
      return "";
    }
    return mapped;
  });
  if (unsupported || /\[:/.test(body)) return null;
  if (/\\[pP]\{/.test(body) && !flags.includes("u")) {
    flags += "u";
  }
  try {
    return new RegExp(body, flags);
  } catch {
    return null;
  }
}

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
      } else if (typeof raw === "number" && Number.isFinite(raw)) {
        return String(raw);
      }
    }
  }
  return null;
}

const INT64_ENV_TWO_RE = /^\s*\+?0*2\s*$/;

export function isArexReplayMode(mode: unknown): boolean {
  if (typeof mode !== "string") return false;
  const normalized = mode.trim().toLowerCase();
  return normalized === "replay" || normalized === "full-replay";
}

/**
 * Matches integer `2` identically to `thelake` (`models/span.rs`) and `meerkat` (`traces_sql.rs`):
 * accepts `2`, `"2"`, `"02"`, `"+2"`, `" 2 "`, `" +002 "`; rejects `"-2"`, `"2.0"`, `"20"`, `"1"`, `""`, booleans, null.
 */
export function isArexReplayEnvironment(env: unknown): boolean {
  if (typeof env === "number") {
    return Number.isInteger(env) && env === 2;
  }
  if (typeof env === "string") {
    return INT64_ENV_TWO_RE.test(env);
  }
  return false;
}

export function normalizeSpObsMode(raw: unknown): SpObsMode | "unknown" {
  if (raw === undefined) return "legacy";
  if (typeof raw !== "string") return "unknown";
  if (raw === "legacy") return "legacy";
  if (raw === "direct_obs") return "direct_obs";
  if (raw === "obs_disabled") return "obs_disabled";
  return "unknown";
}

function sourceObsModeIsVisible(source: AttributeRecord): boolean {
  if (!source || !Object.prototype.hasOwnProperty.call(source, "sp.obs.mode")) {
    return true;
  }
  const raw = source["sp.obs.mode"];
  if (raw === undefined) return true;
  // §1.2 Fail-Closed: ONLY exact string "legacy" is visible when key is present.
  // Present null, "", whitespace, wrong case, numeric, boolean, object, array, or non-legacy -> HIDDEN.
  return typeof raw === "string" && raw === "legacy";
}

export function extractSpObsMode(
  attrs?: AttributeRecord,
  resourceAttrs?: AttributeRecord,
): SpObsMode | "unknown" {
  // Evaluate EVERY source independently: any non-legacy / invalid present mode takes precedence
  // over `"legacy"` so one container can never mask a conflicting mode in another container.
  let sawLegacy = false;
  for (const source of [attrs, resourceAttrs]) {
    if (!source || !Object.prototype.hasOwnProperty.call(source, "sp.obs.mode")) continue;
    const raw = source["sp.obs.mode"];
    if (raw === undefined) continue;
    const normalized = normalizeSpObsMode(raw);
    if (normalized !== "legacy") return normalized;
    sawLegacy = true;
  }
  return sawLegacy ? "legacy" : "legacy";
}

/**
 * Checks strictly the `sp.obs.mode` 3-state visibility gate (`absent` or exact `"legacy"`),
 * evaluating EVERY attribute source independently (span AND resource) and failing closed on
 * any present non-string/`null`/`""`/non-`"legacy"` value.
 */
export function isObsModeVisibleAttributes(
  attrs?: AttributeRecord,
  resourceAttrs?: AttributeRecord,
): boolean {
  return sourceObsModeIsVisible(attrs) && sourceObsModeIsVisible(resourceAttrs);
}

export function isObsModeVisibleSpan(
  span: ReplayInspectableSpan | null | undefined,
  detail?: ReplayInspectableSpan | null | undefined,
): boolean {
  if (!span && !detail) return true;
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
  return sources.every(sourceObsModeIsVisible);
}

/**
 * Unified v3.1 §1.2 observation visibility predicate:
 * A span is observation-visible iff it carries NO replay evidence (checking both `sp.mode`
 * and `sp_mode` on span & resource attributes, all replay ID keys, and all `env == 2` keys)
 * AND its `sp.obs.mode` is absent or exact `"legacy"`.
 */
export function isObservationVisibleAttributes(
  attrs?: AttributeRecord,
  resourceAttrs?: AttributeRecord,
): boolean {
  if (isArexReplayAttributes(attrs, resourceAttrs)) return false;
  return isObsModeVisibleAttributes(attrs, resourceAttrs);
}

export function isObservationVisibleSpan(
  span: ReplayInspectableSpan | null | undefined,
  detail?: ReplayInspectableSpan | null | undefined,
): boolean {
  if (!span && !detail) return true;
  if (isArexReplaySpan(span, detail)) return false;
  return isObsModeVisibleSpan(span, detail);
}

export function isObservationVisible(
  span: ReplayInspectableSpan | null | undefined,
  detail?: ReplayInspectableSpan | null | undefined,
): boolean {
  return isObservationVisibleSpan(span, detail);
}

function anyAttrMatches(
  sources: readonly AttributeRecord[],
  keys: readonly string[],
  predicate: (val: unknown) => boolean,
): boolean {
  for (const key of keys) {
    for (const source of sources) {
      if (!source || !Object.prototype.hasOwnProperty.call(source, key)) continue;
      const raw = source[key];
      if (raw !== undefined && raw !== null && predicate(raw)) return true;
    }
  }
  return false;
}

export function extractArexReplayMetadata(
  attrs?: AttributeRecord,
  resourceAttrs?: AttributeRecord,
): ArexReplayMetadata {
  const sources: readonly AttributeRecord[] = [attrs, resourceAttrs];
  const replayId = firstNonEmptyAttr(sources, REPLAY_ID_ATTR_KEYS);
  const mode = firstNonEmptyAttr(sources, REPLAY_MODE_ATTR_KEYS);
  const recordTraceId = firstNonEmptyAttr(sources, ["sp.record.trace_id"]);
  const isReplay =
    replayId !== null ||
    anyAttrMatches(sources, REPLAY_MODE_ATTR_KEYS, isArexReplayMode) ||
    anyAttrMatches(sources, RECORD_ENV_ATTR_KEYS, isArexReplayEnvironment);
  return { isReplay, replayId, mode, recordTraceId };
}

export function isArexReplayAttributes(
  attrs?: AttributeRecord,
  resourceAttrs?: AttributeRecord,
): boolean {
  return extractArexReplayMetadata(attrs, resourceAttrs).isReplay;
}

function hasPromotedReplayColumns(span: ReplayInspectableSpan | null | undefined): boolean {
  if (!span) return false;
  for (const rawId of [span.record_replay_id, span.recordReplayId]) {
    if (typeof rawId === "string" && rawId.trim().length > 0) return true;
  }
  for (const rawEnv of [span.record_environment, span.recordEnvironment]) {
    if (rawEnv !== undefined && rawEnv !== null && isArexReplayEnvironment(rawEnv)) {
      return true;
    }
  }
  return false;
}

export function isArexReplaySpan(
  span: ReplayInspectableSpan | null | undefined,
  detail?: ReplayInspectableSpan | null | undefined,
): boolean {
  if (!span && !detail) return false;
  if (hasPromotedReplayColumns(span) || hasPromotedReplayColumns(detail)) return true;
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
  const replayId = firstNonEmptyAttr(sources, REPLAY_ID_ATTR_KEYS);
  if (replayId !== null) return true;
  if (anyAttrMatches(sources, REPLAY_MODE_ATTR_KEYS, isArexReplayMode)) return true;
  return anyAttrMatches(sources, RECORD_ENV_ATTR_KEYS, isArexReplayEnvironment);
}

export function parseReplayTrafficFilter(
  raw: string | null | undefined,
): ReplayTrafficFilter | undefined {
  if (raw === "recorded" || raw === "all" || raw === "replay") return raw;
  return undefined;
}

export type SessionSpanFilterInput = ReplayInspectableSpan & {
  readonly span_id?: string;
  readonly trace_id?: string;
  readonly parent_span_id?: string | null;
  readonly name?: string;
  readonly span_type?: string;
};

function isHttpBodyHelperSpan(span: SessionSpanFilterInput): boolean {
  const attrs = span.attributes ?? span.spanAttributes ?? {};
  return (
    span.name === "softprobe.http.body.capture" ||
    span.span_type === "http_body" ||
    attrs["sp.observation.type"] === "http_body" ||
    attrs["observation_type"] === "http_body"
  );
}

/**
 * Filter session spans BEFORE `coalesceHttpBodySpans` so:
 * 1. Non-legacy recording spans (`direct_obs` / `obs_disabled`) AND any unmarked
 *    `http_body` helper spans whose parent is non-legacy are permanently excluded
 *    per Spec B §5.4 (`SB-P0-01`).
 * 2. When `showReplaySpans` is false, replay spans AND any unmarked `http_body`
 *    helper spans whose parent is a replay span are hidden without leaving orphan
 *    request/response bodies visible or folding replay bodies into normal spans.
 */
export function filterSessionSpansForObservation<T extends SessionSpanFilterInput>(
  spans: readonly T[],
  showReplaySpans: boolean,
): {
  readonly obsVisibleSpans: T[];
  readonly replaySpanCount: number;
  readonly isolatedSpans: T[];
} {
  const byKey = new Map<string, T>();
  const byId = new Map<string, T>();
  for (const s of spans) {
    if (s.span_id) {
      if (s.trace_id) {
        byKey.set(`${s.trace_id}:${s.span_id}`, s);
      }
      if (!byId.has(s.span_id)) {
        byId.set(s.span_id, s);
      }
    }
  }

  const resolveHelperParent = (s: T): T | undefined => {
    if (!isHttpBodyHelperSpan(s) || !s.parent_span_id) return undefined;
    const parent =
      (s.trace_id ? byKey.get(`${s.trace_id}:${s.parent_span_id}`) : undefined) ??
      byId.get(s.parent_span_id);
    if (!parent || parent === s) return undefined;
    return parent;
  };

  const obsVisibleSpans: T[] = [];
  for (const s of spans) {
    if (!isObsModeVisibleSpan(s)) continue;
    const helperParent = resolveHelperParent(s);
    if (helperParent && !isObsModeVisibleSpan(helperParent)) continue;
    obsVisibleSpans.push(s);
  }

  let replaySpanCount = 0;
  const isolatedSpans: T[] = [];
  for (const s of obsVisibleSpans) {
    const selfReplay = isArexReplaySpan(s);
    if (selfReplay) replaySpanCount += 1;
    if (showReplaySpans) {
      isolatedSpans.push(s);
      continue;
    }
    if (selfReplay) continue;
    const helperParent = resolveHelperParent(s);
    if (helperParent && isArexReplaySpan(helperParent)) continue;
    isolatedSpans.push(s);
  }

  return { obsVisibleSpans, replaySpanCount, isolatedSpans };
}

export function queryExplicitlyReferencesReplay(query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed || trimmed === "{}") return false;

  const isBoundary = (ch: string | undefined): boolean =>
    ch === undefined || /[\s({&|!]/.test(ch);

  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    // Skip quoted string literals outside of a field=value expression so
    // values like `.url.path = "/docs/sp.replay.id"` never trigger false positives.
    if (ch === '"') {
      i += 1;
      while (i < trimmed.length) {
        if (trimmed[i] === "\\" && i + 1 < trimmed.length) {
          i += 2;
          continue;
        }
        if (trimmed[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (isBoundary(i === 0 ? undefined : trimmed[i - 1])) {
      const rest = trimmed.slice(i);
      const fieldMatch = rest.match(/^(?:\.|span\.|resource\.)([A-Za-z0-9_.-]+)/);
      if (fieldMatch) {
        const fieldName = fieldMatch[1]!;
        let cursor = i + fieldMatch[0].length;
        while (cursor < trimmed.length && /\s/.test(trimmed[cursor]!)) cursor += 1;

        let op: "=" | "==" | "=~" | null = null;
        if (trimmed.startsWith("=~", cursor)) {
          op = "=~";
          cursor += 2;
        } else if (trimmed.startsWith("==", cursor)) {
          op = "==";
          cursor += 2;
        } else if (
          trimmed[cursor] === "=" &&
          trimmed[cursor + 1] !== "~" &&
          trimmed[cursor + 1] !== "="
        ) {
          op = "=";
          cursor += 1;
        }

        if (
          op &&
          (REPLAY_ID_TRACEQL_FIELDS.has(fieldName) ||
            REPLAY_MODE_TRACEQL_FIELDS.has(fieldName) ||
            REPLAY_ENV_TRACEQL_FIELDS.has(fieldName))
        ) {
          while (cursor < trimmed.length && /\s/.test(trimmed[cursor]!)) cursor += 1;
          let value: string | null = null;
          if (trimmed[cursor] === '"') {
            cursor += 1;
            let buf = "";
            let closed = false;
            while (cursor < trimmed.length) {
              const c = trimmed[cursor]!;
              if (c === "\\" && cursor + 1 < trimmed.length) {
                buf += trimmed[cursor + 1]!;
                cursor += 2;
                continue;
              }
              if (c === '"') {
                cursor += 1;
                closed = true;
                break;
              }
              buf += c;
              cursor += 1;
            }
            if (closed) value = buf;
          } else {
            const unquotedMatch = trimmed.slice(cursor).match(/^[^\s"&|)}=~!]+/);
            if (unquotedMatch) {
              value = unquotedMatch[0];
              cursor += unquotedMatch[0].length;
            }
          }

          if (value !== null) {
            if (REPLAY_ID_TRACEQL_FIELDS.has(fieldName)) {
              if (op === "=~") {
                const re = compileTraceQlRegex(value);
                if (re && !re.test("")) return true;
              } else if (value.trim().length > 0) {
                return true;
              }
            } else if (REPLAY_MODE_TRACEQL_FIELDS.has(fieldName)) {
              if (op === "=~") {
                const re = compileTraceQlRegex(value);
                if (
                  re &&
                  !re.test("") &&
                  !re.test("record") &&
                  !re.test("RECORD") &&
                  (re.test("replay") ||
                    re.test("full-replay") ||
                    re.test("REPLAY") ||
                    re.test("FULL-REPLAY"))
                ) {
                  return true;
                }
              } else if (isArexReplayMode(value)) {
                return true;
              }
            } else if (REPLAY_ENV_TRACEQL_FIELDS.has(fieldName)) {
              if (op === "=~") {
                const re = compileTraceQlRegex(value);
                if (
                  re &&
                  !re.test("") &&
                  !re.test("0") &&
                  !re.test("1") &&
                  re.test("2")
                ) {
                  return true;
                }
              } else if (isArexReplayEnvironment(value)) {
                return true;
              }
            }
          }
          i = cursor;
          continue;
        }
      }
    }

    i += 1;
  }

  return false;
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
  raw: unknown,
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
