import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { AgentRecord } from "./productData";
import type { TimeRangeValue } from "./sessionRange";
import {
  queryExplicitlyReferencesReplay,
  type ReplayTrafficFilter,
} from "./spUnifiedTrace";
import {
  composeTraceQlQuery,
  decomposeTraceQlQuery,
  isTraceIdHex,
  validateTraceQl,
  type TempoSearchSummary,
  type TraceChipFilters,
} from "./tempoApi";
import { useT } from "./i18n";
import { TimeRangePicker } from "./TimeRangePicker";

type SortDirection = "ascending" | "descending";

const textCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms < 1) return `${Math.round(ms * 1000)}µs`;
  if (ms < 1000) return `${ms < 10 ? ms.toFixed(1) : Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function formatTimestamp(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "Unknown";
  const d = new Date(ms);
  return d.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

function moveElementToEnd(parent: HTMLElement, child: HTMLElement): void {
  const maybeMoveBefore: unknown = Reflect.get(parent, "moveBefore");
  if (typeof maybeMoveBefore === "function") {
    maybeMoveBefore.call(parent, child, null);
  } else {
    parent.appendChild(child);
  }
}

type TracesResultsTableProps = {
  items: TempoSearchSummary[];
  itemsKey: string;
  maxDurationMs: number;
  effectiveQueryRef: React.MutableRefObject<string>;
  onOpenTrace: (traceId: string, activeQuery: string, matchedSpanId?: string) => void;
  onOpenSession: (sessionId: string) => void;
};

const TracesResultsTable = memo(
  function TracesResultsTable({
    items,
    itemsKey,
    maxDurationMs,
    effectiveQueryRef,
    onOpenTrace,
    onOpenSession,
  }: TracesResultsTableProps) {
    const t = useT();
    const captionId = useId();
    const tableRef = useRef<HTMLTableElement>(null);
    const tbodyRef = useRef<HTMLTableSectionElement>(null);
    const statusRef = useRef<HTMLDivElement>(null);

    const initialItems = useMemo(
      () => [...items].sort((a, b) => b.startTimeMs - a.startTimeMs),
      [items],
    );

    useEffect(() => {
      const table = tableRef.current;
      if (!table?.tHead?.rows[0]) return;
      const headers = [...table.tHead.rows[0].cells];
      for (const header of headers) {
        if (header.dataset.sortCol === "startTime") {
          header.setAttribute("aria-sort", "descending");
        } else {
          header.removeAttribute("aria-sort");
        }
      }
      if (statusRef.current) statusRef.current.textContent = "";
    }, [itemsKey]);

  function handleHeaderSort(button: HTMLButtonElement, label: string) {
    const th = button.closest("th");
    const table = tableRef.current;
    const tbody = tbodyRef.current;
    if (!th || !table?.tHead?.rows[0] || !tbody) return;

    const currentSort = th.getAttribute("aria-sort");
    const direction: SortDirection =
      currentSort === "ascending"
        ? "descending"
        : currentSort === "descending"
          ? "ascending"
          : "ascending";

    for (const header of [...table.tHead.rows[0].cells]) {
      header.removeAttribute("aria-sort");
    }
    th.setAttribute("aria-sort", direction);

    const factor = direction === "ascending" ? 1 : -1;
    const colIndex = th.cellIndex;
    const isNumeric = th.dataset.type === "number";
    const rows = [...tbody.rows].map((row) => {
      const cell = row.cells[colIndex];
      const raw = cell?.dataset.value ?? cell?.textContent?.trim() ?? "";
      return { row, raw, num: Number(raw) };
    });

    rows.sort((a, b) =>
      factor * (isNumeric ? a.num - b.num : textCollator.compare(a.raw, b.raw)),
    );

    for (const entry of rows) {
      moveElementToEnd(tbody, entry.row);
    }

    if (statusRef.current) {
      statusRef.current.textContent = `Sorted by ${label}, ${direction}, ${rows.length} rows`;
    }
  }

  return (
    <>
      <div ref={statusRef} className="visually-hidden" role="status" />
      <div
        tabIndex={0}
        role="region"
        aria-labelledby={captionId}
        className="traces-table-wrapper"
      >
        <table ref={tableRef} className="traces-table">
          <caption id={captionId} className="visually-hidden">
            Tempo trace search results
          </caption>
          <thead>
            <tr>
              <th scope="col">{t("trc.colTraceOp")}</th>
              <th scope="col" data-sort-col="service" data-type="text">
                <button
                  type="button"
                  className="traces-sort-btn"
                  onClick={(e) => handleHeaderSort(e.currentTarget, t("trc.colServices"))}
                >
                  {t("trc.colServices")}
                  <span className="traces-sort-icon" aria-hidden="true" />
                </button>
              </th>
              <th scope="col">{t("trc.colSession")}</th>
              <th scope="col" data-sort-col="spans" data-type="number">
                <button
                  type="button"
                  className="traces-sort-btn"
                  onClick={(e) => handleHeaderSort(e.currentTarget, t("trc.colSpans"))}
                >
                  {t("trc.colSpans")}
                  <span className="traces-sort-icon" aria-hidden="true" />
                </button>
              </th>
              <th scope="col" data-sort-col="duration" data-type="number">
                <button
                  type="button"
                  className="traces-sort-btn"
                  onClick={(e) => handleHeaderSort(e.currentTarget, t("trc.colDuration"))}
                >
                  {t("trc.colDuration")}
                  <span className="traces-sort-icon" aria-hidden="true" />
                </button>
              </th>
              <th
                scope="col"
                data-sort-col="startTime"
                data-type="number"
                aria-sort="descending"
              >
                <button
                  type="button"
                  className="traces-sort-btn"
                  onClick={(e) => handleHeaderSort(e.currentTarget, t("trc.colTimestamp"))}
                >
                  {t("trc.colTimestamp")}
                  <span className="traces-sort-icon" aria-hidden="true" />
                </button>
              </th>
            </tr>
          </thead>
          <tbody key={itemsKey} ref={tbodyRef}>
            {initialItems.map((item) => {
              const sessionId = item.sessionId;
              const isoTime =
                item.startTimeMs > 0 ? new Date(item.startTimeMs).toISOString() : undefined;
              return (
                <tr key={item.traceId} data-trace-id={item.traceId} className="traces-row">
                  <th scope="row" className="traces-op-cell">
                    <button
                      type="button"
                      className="traces-open-btn"
                      onClick={() =>
                        onOpenTrace(
                          item.traceId,
                          effectiveQueryRef.current,
                          item.spanCount === 1 ? item.matchedSpanIds[0] : undefined,
                        )
                      }
                    >
                      <span className="traces-op-title">
                        <span className="traces-svc-badge">{item.rootServiceName}</span>
                        <span className="traces-op-name">{item.rootTraceName}</span>
                        {item.isReplay ? (
                          <span
                            className="traces-badge traces-badge--replay"
                            title={
                              [
                                item.spMode ? `mode=${item.spMode}` : null,
                                item.replayId ? `rid=${item.replayId}` : null,
                              ]
                                .filter(Boolean)
                                .join(" · ") || "Arex replay trace"
                            }
                          >
                            {t("trc.replay")}
                          </span>
                        ) : null}
                        {item.errorCount > 0 ? (
                          <span className="tag danger">{item.errorCount} err</span>
                        ) : null}
                      </span>
                      <span className="traces-id-line mono">{item.traceId.slice(0, 16)}…</span>
                    </button>
                  </th>
                  <td data-label={t("trc.colServices")} data-value={item.rootServiceName}>
                    <div className="traces-service-pills">
                      {item.services.map((svc) => (
                        <span
                          key={svc.name}
                          className={`traces-svc-chip ${svc.errorCount > 0 ? "has-error" : ""}`}
                        >
                          {svc.name} · {svc.spanCount}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td data-label={t("trc.session")}>
                    {sessionId ? (
                      <button
                        type="button"
                        className="traces-session-link mono"
                        onClick={() => onOpenSession(sessionId)}
                      >
                        {sessionId}
                      </button>
                    ) : item.orphanParentSpanId ? (
                      <span className="traces-badge traces-badge--orphan">
                        {t("trc.orphanParent", { id: item.orphanParentSpanId.slice(0, 8) })}
                      </span>
                    ) : (
                      <span className="traces-badge traces-badge--unassigned">{t("trc.unassigned")}</span>
                    )}
                  </td>
                  <td data-label={t("trc.colSpans")} data-value={String(item.spanCount)} className="mono">
                    {item.spanCount}
                  </td>
                  <td data-label={t("trc.colDuration")} data-value={String(item.durationMs)} className="mono">
                    <div className="traces-dur-cell">
                      <span>{formatDurationMs(item.durationMs)}</span>
                      <span className="traces-dur-bar">
                        <span
                          className={`traces-dur-fill ${item.errorCount > 0 ? "is-error" : ""}`}
                          style={{
                            width: `${Math.max(4, Math.min(100, (item.durationMs / maxDurationMs) * 100))}%`,
                          }}
                        />
                      </span>
                    </div>
                  </td>
                  <td
                    data-label={t("trc.colTimestamp")}
                    data-value={String(item.startTimeMs)}
                    className="mono traces-time-cell"
                  >
                    {isoTime ? (
                      <time dateTime={isoTime}>{formatTimestamp(item.startTimeMs)}</time>
                    ) : (
                      formatTimestamp(item.startTimeMs)
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
  },
  (prev, next) => prev.itemsKey === next.itemsKey,
);

export type TracesRunSearchArgs = {
  query: string;
  timeRange: TimeRangeValue;
  minDuration?: string;
  maxDuration?: string;
  replayTraffic?: ReplayTrafficFilter;
};

type TracesViewProps = {
  items: TempoSearchSummary[];
  agents: AgentRecord[];
  knownTags: string[];
  initialQuery?: string;
  initialTimeRange?: TimeRangeValue;
  timeRange?: TimeRangeValue;
  minDuration?: string;
  replayTraffic?: ReplayTrafficFilter;
  onTimeRangeChange?: (timeRange: TimeRangeValue) => void;
  onMinDurationChange?: (minDuration: string) => void;
  onReplayTrafficChange?: (replayTraffic: ReplayTrafficFilter) => void;
  loading: boolean;
  error: string | null;
  onRunSearch: (args: TracesRunSearchArgs) => void;
  onOpenTrace: (traceId: string, activeQuery: string, matchedSpanId?: string) => void;
  onOpenSession: (sessionId: string) => void;
};

const DEFAULT_TRACE_TIME_RANGE: TimeRangeValue = { kind: "preset", key: "24h" };

export function TracesView({
  items,
  agents,
  knownTags,
  initialQuery = "{}",
  initialTimeRange = DEFAULT_TRACE_TIME_RANGE,
  timeRange: controlledTimeRange,
  minDuration: controlledMinDuration,
  replayTraffic: controlledReplayTraffic,
  onTimeRangeChange,
  onMinDurationChange,
  onReplayTrafficChange,
  loading,
  error,
  onRunSearch,
  onOpenTrace,
  onOpenSession,
}: TracesViewProps) {
  const t = useT();
  const formHeadingId = useId();
  const queryInputId = useId();
  const queryErrorId = useId();
  const datalistId = useId();
  const minDurId = useId();
  const serviceSelectId = useId();
  const agentSelectId = useId();

  const initialDecomposed = useMemo(
    () => decomposeTraceQlQuery(initialQuery || "{}"),
    [initialQuery],
  );
  const [queryText, setQueryText] = useState(initialDecomposed.customQuery);
  const [editedSinceBlur, setEditedSinceBlur] = useState(false);
  const [queryError, setQueryError] = useState<string | null>(null);
  const [uncontrolledTimeRange, setUncontrolledTimeRange] =
    useState<TimeRangeValue>(initialTimeRange);
  const [uncontrolledMinDuration, setUncontrolledMinDuration] = useState("");
  const [uncontrolledReplayTraffic, setUncontrolledReplayTraffic] =
    useState<ReplayTrafficFilter>("recorded");
  const [chips, setChips] = useState<TraceChipFilters>(initialDecomposed.chips);

  const timeRange = controlledTimeRange ?? uncontrolledTimeRange;
  const minDuration = controlledMinDuration ?? uncontrolledMinDuration;
  const replayTraffic = controlledReplayTraffic ?? uncontrolledReplayTraffic;

  function updateTimeRange(nextTimeRange: TimeRangeValue) {
    if (controlledTimeRange === undefined) setUncontrolledTimeRange(nextTimeRange);
    onTimeRangeChange?.(nextTimeRange);
  }

  function updateMinDuration(nextMinDur: string) {
    if (controlledMinDuration === undefined) setUncontrolledMinDuration(nextMinDur);
    onMinDurationChange?.(nextMinDur);
  }

  function updateReplayTraffic(nextReplay: ReplayTrafficFilter) {
    if (controlledReplayTraffic === undefined) setUncontrolledReplayTraffic(nextReplay);
    onReplayTrafficChange?.(nextReplay);
  }

  const onOpenTraceRef = useRef(onOpenTrace);
  onOpenTraceRef.current = onOpenTrace;
  const onOpenSessionRef = useRef(onOpenSession);
  onOpenSessionRef.current = onOpenSession;

  const stableOpenTrace = useCallback((traceId: string, activeQuery: string, matchedSpanId?: string) => {
    onOpenTraceRef.current(traceId, activeQuery, matchedSpanId);
  }, []);
  const stableOpenSession = useCallback((sessionId: string) => {
    onOpenSessionRef.current(sessionId);
  }, []);

  const queryInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const next = decomposeTraceQlQuery(initialQuery || "{}");
    setQueryText(next.customQuery);
    setChips(next.chips);
    setQueryError(null);
  }, [initialQuery]);

  const distinctServices = useMemo(() => {
    const names = new Set<string>();
    if (chips.serviceName) names.add(chips.serviceName);
    for (const item of items) {
      if (item.rootServiceName) names.add(item.rootServiceName);
      for (const svc of item.services) names.add(svc.name);
    }
    return [...names].sort((a, b) => textCollator.compare(a, b));
  }, [items, chips.serviceName]);

  const maxDurationMs = useMemo(() => {
    let max = 1;
    for (const item of items) {
      if (item.durationMs > max) max = item.durationMs;
    }
    return max;
  }, [items]);

  const timeBounds = useMemo(() => {
    const first = items[0];
    if (!first) return { min: 0, span: 1 };
    let min = first.startTimeMs;
    let max = first.startTimeMs;
    for (const item of items) {
      if (item.startTimeMs < min) min = item.startTimeMs;
      if (item.startTimeMs > max) max = item.startTimeMs;
    }
    return { min, span: Math.max(1, max - min) };
  }, [items]);

  const itemsKey = useMemo(
    () =>
      [...items]
        .sort((a, b) => b.startTimeMs - a.startTimeMs)
        .map(
          (i) =>
            `${i.traceId}:${i.startTimeMs}:${i.durationMs}:${i.spanCount}:${i.matchedSpanIds.join(",")}:${i.errorCount}:${i.sessionId ?? ""}:${i.orphanParentSpanId ?? ""}:${i.isReplay ? "1" : "0"}`,
        )
        .join("|"),
    [items],
  );

  function triggerSearch(
    nextChips: TraceChipFilters,
    nextRawQuery: string,
    nextTimeRange: TimeRangeValue,
    nextMinDur: string,
    nextReplayTraffic: ReplayTrafficFilter = replayTraffic,
  ) {
    const trimmed = nextRawQuery.trim();
    const candidateId = trimmed.toLowerCase();
    if (isTraceIdHex(candidateId)) {
      onOpenTrace(candidateId, "{}");
      return;
    }
    const validation = validateTraceQl(trimmed);
    if (!validation.ok) {
      setQueryError(validation.message);
      queryInputRef.current?.focus();
      return;
    }
    setQueryError(null);
    const effectiveQuery = composeTraceQlQuery(nextChips, validation.normalized);
    const resolvedReplayTraffic: ReplayTrafficFilter =
      nextReplayTraffic === "recorded" && queryExplicitlyReferencesReplay(effectiveQuery)
        ? "all"
        : nextReplayTraffic;
    if (resolvedReplayTraffic !== nextReplayTraffic) {
      updateReplayTraffic(resolvedReplayTraffic);
    }
    onRunSearch({
      query: effectiveQuery,
      timeRange: nextTimeRange,
      minDuration: nextMinDur.trim() || undefined,
      replayTraffic: resolvedReplayTraffic,
    });
  }

  function insertTagSnippet(tag: string) {
    const selector =
      tag === "service.name"
        ? `resource.service.name = ""`
        : tag === "http.response.status_code" || tag === "http.status_code"
          ? `.${tag} = 200`
          : `.${tag} = ""`;
    const trimmed = queryText.trim();
    const next =
      !trimmed || trimmed === "{}"
        ? `{ ${selector} }`
        : trimmed.endsWith("}")
          ? `${trimmed.slice(0, -1).trim()} && ${selector} }`
          : `{ ${selector} }`;
    setQueryText(next);
    setQueryError(null);
    queryInputRef.current?.focus();
  }

  const effectivePreview = useMemo(() => {
    const v = validateTraceQl(queryText);
    return v.ok ? composeTraceQlQuery(chips, v.normalized) : queryText;
  }, [chips, queryText]);

  const effectiveQueryRef = useRef(effectivePreview);
  effectiveQueryRef.current = effectivePreview;

  return (
    <div className="page traces-page">
      <div className="page-head">
        <div>
          <h1 id={formHeadingId}>{t("trc.title")}</h1>
          <div className="page-sub">
            {t("trc.sub")}
          </div>
        </div>
        <div className="page-head-actions">
          <TimeRangePicker
            value={timeRange}
            onChange={(next) => {
              updateTimeRange(next);
              triggerSearch(chips, queryText, next, minDuration);
            }}
            ariaLabel={t("trp.traceAria")}
            align="right"
          />
        </div>
      </div>

      <search className="traces-search-card">
        <form
          action="."
          method="GET"
          aria-labelledby={formHeadingId}
          onSubmit={(e) => {
            e.preventDefault();
            triggerSearch(chips, queryText, timeRange, minDuration);
          }}
        >
          <div className="traces-query-row">
            <div className="traces-query-field">
              <label htmlFor={queryInputId} className="traces-field-label">
                {t("trc.queryLabel")}
              </label>
              <input
                ref={queryInputRef}
                id={queryInputId}
                name="tq"
                type="search"
                list={datalistId}
                className="traces-query-input mono"
                value={queryText}
                placeholder='{ status = error && .sp.session.id !~ ".+" }'
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                enterKeyHint="search"
                aria-invalid={queryError ? "true" : undefined}
                aria-describedby={queryError ? queryErrorId : undefined}
                onChange={(e) => {
                  setQueryText(e.target.value);
                  setEditedSinceBlur(true);
                  if (queryError) {
                    const check = validateTraceQl(e.target.value);
                    if (check.ok || isTraceIdHex(e.target.value.trim().toLowerCase())) {
                      setQueryError(null);
                    }
                  }
                }}
                onBlur={() => {
                  if (!editedSinceBlur) return;
                  setEditedSinceBlur(false);
                  const trimmed = queryText.trim().toLowerCase();
                  if (isTraceIdHex(trimmed)) return;
                  const check = validateTraceQl(queryText);
                  if (!check.ok) setQueryError(check.message);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && e.nativeEvent.isComposing) {
                    e.preventDefault();
                  }
                }}
              />
              <datalist id={datalistId}>
                <option value="{}" />
                <option value="{ status = error }" />
                <option value='{ .sp.session.id !~ ".+" }' />
                <option value='{ .sp.session.id =~ ".+" }' />
                {knownTags.slice(0, 12).map((tag) => (
                  <option
                    key={tag}
                    value={tag === "service.name" ? `{ resource.service.name = "" }` : `{ .${tag} = "" }`}
                  />
                ))}
              </datalist>
              {queryError ? (
                <div id={queryErrorId} className="traces-query-error" role="alert">
                  {queryError}
                </div>
              ) : null}
            </div>

            <div className="traces-min-dur-field">
              <label htmlFor={minDurId} className="traces-field-label">
                {t("trc.minDur")}
              </label>
              <input
                id={minDurId}
                name="minDuration"
                type="text"
                className="traces-min-dur-input mono"
                value={minDuration}
                placeholder="100ms"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                onChange={(e) => updateMinDuration(e.target.value)}
              />
            </div>

            <div className="traces-submit-wrap">
              <button type="submit" className="btn btn--primary traces-run-btn" disabled={loading}>
                {loading ? t("trc.searching") : t("trc.runQuery")}
              </button>
            </div>
          </div>

          <div className="traces-filter-bar">
            <div className="traces-chip-set" role="group" aria-label={t("trc.status")}>
              <span className="traces-chip-label">{t("trc.status")}</span>
              <button
                type="button"
                className={`traces-chip ${chips.status !== "errors" ? "is-active" : ""}`}
                aria-pressed={chips.status !== "errors"}
                onClick={() => {
                  const next = { ...chips, status: "all" } satisfies TraceChipFilters;
                  setChips(next);
                  triggerSearch(next, queryText, timeRange, minDuration);
                }}
              >
                {t("ui.all")}
              </button>
              <button
                type="button"
                className={`traces-chip ${chips.status === "errors" ? "is-active" : ""}`}
                aria-pressed={chips.status === "errors"}
                onClick={() => {
                  const next = { ...chips, status: "errors" } satisfies TraceChipFilters;
                  setChips(next);
                  triggerSearch(next, queryText, timeRange, minDuration);
                }}
              >
                {t("trc.errors")}
              </button>
              <button
                type="button"
                className={`traces-chip ${minDuration === "100ms" ? "is-active" : ""}`}
                aria-pressed={minDuration === "100ms"}
                onClick={() => {
                  const nextMin = minDuration === "100ms" ? "" : "100ms";
                  updateMinDuration(nextMin);
                  triggerSearch(chips, queryText, timeRange, nextMin);
                }}
              >
                {t("trc.slow")}
              </button>
            </div>

            <div className="traces-chip-set" role="group" aria-label={t("trc.colSession")}>
              <span className="traces-chip-label">{t("trc.session")}</span>
              {(["all", "assigned", "unassigned"] as const).map((state) => (
                <button
                  key={state}
                  type="button"
                  className={`traces-chip ${chips.sessionState === state ? "is-active" : ""}`}
                  aria-pressed={chips.sessionState === state}
                  onClick={() => {
                    const next = { ...chips, sessionState: state } satisfies TraceChipFilters;
                    setChips(next);
                    triggerSearch(next, queryText, timeRange, minDuration);
                  }}
                >
                  {state === "all" ? t("ui.all") : state === "assigned" ? t("trc.assigned") : t("trc.unassigned")}
                </button>
              ))}
            </div>

            <div className="traces-chip-set" role="group" aria-label={t("trc.trafficAria")}>
              <span className="traces-chip-label">{t("trc.traffic")}</span>
              {(["recorded", "all", "replay"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={`traces-chip ${replayTraffic === mode ? "is-active" : ""}`}
                  aria-pressed={replayTraffic === mode}
                  onClick={() => {
                    updateReplayTraffic(mode);
                    triggerSearch(chips, queryText, timeRange, minDuration, mode);
                  }}
                >
                  {mode === "recorded" ? t("trc.recorded") : mode === "all" ? t("ui.all") : t("trc.replay")}
                </button>
              ))}
            </div>

            <div className="traces-select-inline">
              <label htmlFor={serviceSelectId} className="traces-chip-label">
                {t("trc.service")}
              </label>
              <select
                id={serviceSelectId}
                name="service"
                className="traces-select"
                value={chips.serviceName ?? ""}
                onChange={(e) => {
                  const next = { ...chips, serviceName: e.target.value };
                  setChips(next);
                  triggerSearch(next, queryText, timeRange, minDuration);
                }}
              >
                <option value="">{t("trc.allServices")}</option>
                {distinctServices.map((svc) => (
                  <option key={svc} value={svc}>
                    {svc}
                  </option>
                ))}
              </select>
            </div>

            {agents.length > 0 ? (
              <div className="traces-select-inline">
                <label htmlFor={agentSelectId} className="traces-chip-label">
                  {t("trc.agent")}
                </label>
                <select
                  id={agentSelectId}
                  name="agent"
                  className="traces-select"
                  value={chips.agentName ?? ""}
                  onChange={(e) => {
                    const next = { ...chips, agentName: e.target.value };
                    setChips(next);
                    triggerSearch(next, queryText, timeRange, minDuration);
                  }}
                >
                  <option value="">{t("trc.allAgents")}</option>
                  {agents.map((agent) => (
                    <option key={agent.id} value={agent.name}>
                      {agent.name}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
          </div>

          {knownTags.length > 0 ? (
            <div className="traces-tag-hints" aria-label={t("trc.insertTag")}>
              <span className="traces-chip-label">{t("trc.insertTag")}</span>
              {knownTags.slice(0, 8).map((tag) => (
                <button
                  key={tag}
                  type="button"
                  className="traces-tag-pill mono"
                  onClick={() => insertTagSnippet(tag)}
                >
                  +{tag}
                </button>
              ))}
              {effectivePreview !== queryText.trim() ? (
                <span className="traces-effective-query mono">
                  {t("trc.effective", { q: effectivePreview })}
                </span>
              ) : null}
            </div>
          ) : null}
        </form>
      </search>

      {error ? (
        <div className="errbar" role="alert">
          <span className="errbar__t">{t("trc.queryFailed")}</span>
          <span className="errbar__d">{error}</span>
        </div>
      ) : null}

      {items.length > 0 ? (
        <div className="traces-scatter-strip" aria-label={t("trc.latencyDist", { n: items.length })}>
          <div className="traces-scatter-head">
            <span>{t("trc.latencyDist", { n: items.length })}</span>
            <span className="mono">{t("trc.peak", { d: formatDurationMs(maxDurationMs) })}</span>
          </div>
          <div className="traces-scatter-plot">
            {items.map((item) => {
              const xPct =
                items.length === 1
                  ? 50
                  : 4 + ((item.startTimeMs - timeBounds.min) / timeBounds.span) * 92;
              const yPct = 12 + (item.durationMs / maxDurationMs) * 76;
              return (
                <button
                  key={item.traceId}
                  type="button"
                  className={`traces-scatter-dot ${item.errorCount > 0 ? "is-error" : item.orphanParentSpanId ? "is-orphan" : ""}`}
                  style={{ left: `${xPct}%`, bottom: `${yPct}%` }}
                  aria-label={`Open trace ${item.traceId.slice(0, 8)} (${item.rootServiceName} ${item.rootTraceName}, ${formatDurationMs(item.durationMs)})`}
                  onClick={() =>
                    onOpenTrace(
                      item.traceId,
                      effectivePreview,
                      item.spanCount === 1 ? item.matchedSpanIds[0] : undefined,
                    )
                  }
                />
              );
            })}
          </div>
        </div>
      ) : null}

      {items.length === 0 && !loading ? (
        <div className="empty-state">
          <b>{t("trc.emptyTitle")}</b>
          <span>
            {t("trc.emptySubBefore")}<code>{"{}"}</code>{t("trc.emptySubAfter")}
          </span>
        </div>
      ) : (
        <TracesResultsTable
          items={items}
          itemsKey={itemsKey}
          maxDurationMs={maxDurationMs}
          effectiveQueryRef={effectiveQueryRef}
          onOpenTrace={stableOpenTrace}
          onOpenSession={stableOpenSession}
        />
      )}
    </div>
  );
}
