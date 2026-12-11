/** Relative Sessions windows — stored as `range=` in the URL, resolved at query time. */

export const SESSION_RANGES = [
  { key: "15m", label: "Last 15 minutes", ms: 15 * 60_000 },
  { key: "30m", label: "Last 30 minutes", ms: 30 * 60_000 },
  { key: "1h", label: "Last 1 hour", ms: 60 * 60_000 },
  { key: "6h", label: "Last 6 hours", ms: 6 * 60 * 60_000 },
  { key: "24h", label: "Last 24 hours", ms: 24 * 60 * 60_000 },
  { key: "3d", label: "Last 3 days", ms: 3 * 24 * 60 * 60_000 },
  { key: "7d", label: "Last 7 days", ms: 7 * 24 * 60 * 60_000 },
  { key: "14d", label: "Last 14 days", ms: 14 * 24 * 60 * 60_000 },
  { key: "30d", label: "Last 30 days", ms: 30 * 24 * 60 * 60_000 },
  { key: "3mo", label: "Last 3 months", months: 3 },
  { key: "6mo", label: "Last 6 months", months: 6 },
] as const;

export type SessionRangeKey = (typeof SESSION_RANGES)[number]["key"];

export const DEFAULT_SESSION_RANGE: SessionRangeKey = "7d";
export const DEFAULT_DETAIL_LOOKBACK_MS = 90 * 24 * 60 * 60_000;
export const DEFAULT_LOGS_LOOKBACK_MS = 30 * 24 * 60 * 60_000;
export const DEFAULT_CLOCK_SKEW_PAD_MS = 5 * 60_000;

export function isSessionRangeKey(value: string): value is SessionRangeKey {
  return SESSION_RANGES.some((r) => r.key === value);
}

export function sessionRangeMs(key: string): number | null {
  const spec = SESSION_RANGES.find((r) => r.key === key);
  return spec && "ms" in spec ? spec.ms : null;
}

/** ISO (UTC) to a `datetime-local` value in the browser's timezone. */
export function toLocalInput(isoStr: string): string {
  const t = Date.parse(isoStr);
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** `datetime-local` value (no timezone) interpreted as local time, stored as UTC ISO. */
export function fromLocalInput(value: string): string {
  if (!value) return "";
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 19) + "Z" : "";
}

export function isoUtc(d: Date): string {
  return d.toISOString().slice(0, 19) + "Z";
}

export type TimeRangeValue =
  | { kind: "preset"; key: SessionRangeKey }
  | { kind: "custom"; from: string; to: string };

export function timeRangePartsFromValue(
  value: TimeRangeValue,
): { range: string; from: string; to: string } {
  return value.kind === "preset"
    ? { range: value.key, from: "", to: "" }
    : { range: "", from: value.from, to: value.to };
}

export function timeRangeValueFromParts(
  range: string,
  from: string,
  to: string,
  fallback: SessionRangeKey = DEFAULT_SESSION_RANGE,
): TimeRangeValue {
  if (isSessionRangeKey(range)) {
    return { kind: "preset", key: range };
  }
  if (from && to) {
    return { kind: "custom", from, to };
  }
  return { kind: "preset", key: fallback };
}

export function resolveTimeRangeSec(
  value: TimeRangeValue,
  nowMs: number = Date.now(),
  bucketSec: number = 15,
): { startSec: number; endSec: number } {
  if (value.kind === "custom") {
    const startMs = Date.parse(value.from);
    const endMs = Date.parse(value.to);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && startMs < endMs) {
      return {
        startSec: Math.floor(startMs / 1000),
        endSec: Math.ceil(endMs / 1000),
      };
    }
  }
  const key = value.kind === "preset" ? value.key : DEFAULT_SESSION_RANGE;
  const resolved = resolveWindow(key, "", "", new Date(nowMs));
  const spanSec = Math.max(
    1,
    Math.round((Date.parse(resolved.to) - Date.parse(resolved.from)) / 1000),
  );
  const safeBucketSec =
    Number.isFinite(bucketSec) && bucketSec > 0 ? Math.floor(bucketSec) : 15;
  const endSec = (Math.floor(nowMs / (safeBucketSec * 1000)) + 1) * safeBucketSec;
  return {
    startSec: endSec - spanSec,
    endSec,
  };
}

export function formatTimeRangeLabel(value: TimeRangeValue): string {
  if (value.kind === "preset") {
    return SESSION_RANGES.find((r) => r.key === value.key)?.label ?? value.key;
  }
  const fromMs = Date.parse(value.from);
  const toMs = Date.parse(value.to);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
    return "Custom range";
  }
  const fmt = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return `${fmt.format(new Date(fromMs))} – ${fmt.format(new Date(toMs))}`;
}

/** Resolve a relative range (or pass through absolute from/to). */
export function resolveWindow(
  range: string,
  from: string,
  to: string,
  now = new Date(),
): { from: string; to: string } {
  const spec = SESSION_RANGES.find((r) => r.key === range);
  if (spec && "months" in spec) {
    const start = new Date(now.getTime());
    start.setUTCMonth(start.getUTCMonth() - spec.months);
    return { from: isoUtc(start), to: isoUtc(now) };
  }
  if (spec && "ms" in spec) {
    return { from: isoUtc(new Date(now.getTime() - spec.ms)), to: isoUtc(now) };
  }
  return { from, to };
}

const STRICT_UTC_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

function normalizeToUtcIso(raw: string, parsedMs: number): string {
  return STRICT_UTC_ISO_RE.test(raw) ? raw : new Date(parsedMs).toISOString();
}

/**
 * TheLake detail endpoints (/v1/traces/{id}, /v1/spans/{id}) and fact-table SQL
 * require finite lower and upper UTC bounds for DuckLake partition pruning.
 */
export function resolveBoundedTimeWindow(
  options: {
    from?: string | null;
    to?: string | null;
    lookbackMs?: number;
    futurePadMs?: number;
    now?: Date;
  } = {},
): { from: string; to: string } {
  const now = options.now ?? new Date();
  const lookbackMs = options.lookbackMs ?? DEFAULT_DETAIL_LOOKBACK_MS;
  const futurePadMs = options.futurePadMs ?? DEFAULT_CLOCK_SKEW_PAD_MS;

  const rawFrom = options.from?.trim() || "";
  const rawTo = options.to?.trim() || "";
  const parsedFrom = rawFrom ? Date.parse(rawFrom) : Number.NaN;
  const parsedTo = rawTo ? Date.parse(rawTo) : Number.NaN;
  const hasValidFrom = Number.isFinite(parsedFrom);
  const hasValidTo = Number.isFinite(parsedTo);

  if (hasValidFrom && hasValidTo) {
    const normalizedTo = normalizeToUtcIso(rawTo, parsedTo);
    if (parsedFrom <= parsedTo) {
      return { from: normalizeToUtcIso(rawFrom, parsedFrom), to: normalizedTo };
    }
    return {
      from: new Date(parsedTo - lookbackMs).toISOString(),
      to: normalizedTo,
    };
  }
  if (hasValidFrom) {
    const upperMs = Math.max(now.getTime() + futurePadMs, parsedFrom + futurePadMs);
    return {
      from: normalizeToUtcIso(rawFrom, parsedFrom),
      to: new Date(upperMs).toISOString(),
    };
  }
  if (hasValidTo) {
    return {
      from: new Date(parsedTo - lookbackMs).toISOString(),
      to: normalizeToUtcIso(rawTo, parsedTo),
    };
  }
  return {
    from: new Date(now.getTime() - lookbackMs).toISOString(),
    to: new Date(now.getTime() + futurePadMs).toISOString(),
  };
}
