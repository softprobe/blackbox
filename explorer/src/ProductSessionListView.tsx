import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";

import type { SessionSummary } from "./api";
import type { AgentRecord, FindingItem } from "./productData";
import {
  filterSessionRows,
  mapSessionToListRow,
  parseFindingFilter,
  serializeFindingFilter,
  type FindingFilterKey,
  type ProductListRow,
} from "./productSessionMap";
import {
  formatTimeRangeLabel,
  timeRangeValueFromParts,
  type SessionRangeKey,
  type TimeRangeValue,
} from "./sessionRange";
import { TimeRangePicker } from "./TimeRangePicker";
import { validateRawSessionId } from "./payloadNormalizer";
import { useT, type T, type TKey } from "./i18n";

type Props = {
  items: SessionSummary[];
  findings: Record<string, FindingItem>;
  agents: AgentRecord[];
  range: string;
  from: string;
  to: string;
  agent: string;
  loading: boolean;
  truncated: boolean;
  onOpen: (sessionId: string) => void;
  onLoadMore?: () => void;
  onRefresh: () => void;
  onRangeChange: (range: SessionRangeKey) => void;
  onCustomRange: (from: string, to: string) => void;
  onAgentChange: (agent: string) => void;
  findingStates?: string;
  onFindingStatesChange: (value: string) => void;
  initialScrollTop?: number;
};

const DEFAULT_FINDING: Record<FindingFilterKey, boolean> = {
  "needs-review": true,
  "no-finding": true,
  confirmed: true,
  dismissed: true,
};

function statusTag(row: ProductListRow, t: T): { className: string; label: string } {
  if (row.findingCount > 1 && row.findingStatus) {
    return {
      className: row.findingStatus === "needs-review" ? "warning" : row.findingStatus === "confirmed" ? "confirmed" : "neutral",
      label: t("fnd.countTag", { n: row.findingCount }),
    };
  }
  if (row.findingStatus === "needs-review") return { className: "warning", label: t("fnd.needsReview") };
  if (row.findingStatus === "confirmed") return { className: "confirmed", label: t("fnd.confirmed") };
  if (row.findingStatus === "dismissed") return { className: "neutral", label: t("fnd.dismissed") };
  return { className: "success", label: t("fnd.noFinding") };
}

export function ProductSessionListView({
  items,
  findings,
  agents,
  range,
  from,
  to,
  agent,
  loading,
  truncated,
  onOpen,
  onLoadMore,
  onRefresh,
  onRangeChange,
  onCustomRange,
  onAgentChange,
  findingStates,
  onFindingStatesChange,
  initialScrollTop = 0,
}: Props) {
  const t = useT();
  const findingFilter = useMemo(() => parseFindingFilter(findingStates), [findingStates]);
  const setFindingFilter = (next: Record<FindingFilterKey, boolean>) => onFindingStatesChange(serializeFindingFilter(next));
  const [filterOpen, setFilterOpen] = useState(false);
  const [sessionQuery, setSessionQuery] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const filterButtonRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { if (scrollRef.current) scrollRef.current.scrollTop = initialScrollTop; }, [initialScrollTop]);

  useEffect(() => {
    if (!filterOpen) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!(t instanceof Element) || !t.closest(".filter-wrap")) setFilterOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { setFilterOpen(false); filterButtonRef.current?.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [filterOpen]);

  const rows = useMemo(
    () => items.map((s) => mapSessionToListRow(s, findings)),
    [items, findings],
  );

  const agentOptions = useMemo(() => {
    const names = new Set<string>();
    for (const a of agents) {
      if (a.name.trim()) names.add(a.name.trim());
    }
    for (const r of rows) {
      if (r.agent && r.agent !== "—") names.add(r.agent);
    }
    if (agent.trim()) names.add(agent.trim());
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [agents, rows, agent]);

  // Agent is applied server-side (and via URL); Finding stays local on the loaded page.
  const visible = useMemo(
    () =>
      filterSessionRows(rows, {
        agent: null,
        finding: findingFilter,
      }).sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt)),
    [rows, findingFilter],
  );

  const findingFiltered =
    !findingFilter["needs-review"] ||
    !findingFilter["no-finding"] ||
    !findingFilter.confirmed ||
    !findingFilter.dismissed;
  const dimensionCount = (agent ? 1 : 0) + (findingFiltered ? 1 : 0);
  const timeRange = useMemo(
    () => timeRangeValueFromParts(range, from, to),
    [range, from, to],
  );
  const rangeLabel =
    timeRange.kind === "preset"
      ? t(`trp.${timeRange.key}` as TKey)
      : formatTimeRangeLabel(timeRange);

  function handleTimeRangeChange(next: TimeRangeValue) {
    if (next.kind === "preset") {
      onRangeChange(next.key);
    } else {
      onCustomRange(next.from, next.to);
    }
  }

  function findSession(event: FormEvent) {
    event.preventDefault();
    const sessionId = validateRawSessionId(sessionQuery);
    if (!sessionId) return;
    onOpen(sessionId);
  }

  function clearFilters() {
    onAgentChange("");
    setFindingFilter({ ...DEFAULT_FINDING });
    setFilterOpen(false);
  }

  function toggleFinding(key: FindingFilterKey) {
    setFindingFilter({ ...findingFilter, [key]: !findingFilter[key] });
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>{t("psl.title")}</h1>
          <div className="page-sub">{t("psl.sub")}</div>
        </div>
        <div className="page-head-actions">
          <button type="button" className="btn small" disabled={loading} onClick={onRefresh}>
            {t("ui.refresh")}
          </button>
        </div>
      </div>

      <div className="session-table-wrap table">
        <div className="session-table-toolbar">
          <div className="session-filter-summary">
            <TimeRangePicker
              value={timeRange}
              onChange={handleTimeRangeChange}
              ariaLabel={t("trp.sessionAria")}
            />
            {dimensionCount === 0 ? (
              <span className="filter-default">{t("psl.defaultSummary", { range: rangeLabel })}</span>
            ) : (
              <>
                {agent ? (
                  <button type="button" className="filter-chip" onClick={() => onAgentChange("")}>
                    <b>{t("psl.agentChip")}</b> {agent} <span className="x">×</span>
                  </button>
                ) : null}
                {findingFiltered ? (
                  <button
                    type="button"
                    className="filter-chip"
                    onClick={() => setFindingFilter({ ...DEFAULT_FINDING })}
                  >
                    <b>{t("psl.findingChip")}</b>{" "}
                    {(() => {
                      const picked: string[] = [];
                      if (findingFilter["needs-review"]) picked.push(t("fnd.needsReview"));
                      if (findingFilter.confirmed) picked.push(t("fnd.confirmed"));
                      if (findingFilter.dismissed) picked.push(t("fnd.dismissed"));
                      if (findingFilter["no-finding"]) picked.push(t("fnd.noFinding"));
                      if (picked.length === 0) return t("psl.findingNone");
                      return picked.length === 1 ? picked[0] : `${picked[0]} +${picked.length - 1}`;
                    })()}{" "}
                    <span className="x">×</span>
                  </button>
                ) : null}
              </>
            )}
          </div>
          <div className="session-toolbar-actions">
            <form className="session-id-find" onSubmit={findSession}>
              <input
                className="session-id-input"
                type="search"
                aria-label="Session ID"
                placeholder={t("psl.sessionIdPh")}
                spellCheck={false}
                value={sessionQuery}
                onChange={(event) => setSessionQuery(event.target.value)}
              />
              <button type="submit" className="btn small" disabled={!sessionQuery.trim()}>
                {t("ui.open")}
              </button>
            </form>
            {dimensionCount > 0 ? (
              <button type="button" className="btn ghost small" onClick={clearFilters}>
                {t("ui.clear")}
              </button>
            ) : null}
            <div className="filter-wrap">
              <button
                type="button"
                className={`session-filter-trigger${dimensionCount > 0 ? " filter-active" : ""}`}
                ref={filterButtonRef}
                aria-expanded={filterOpen}
                onClick={(e) => {
                  e.stopPropagation();
                  setFilterOpen((o) => !o);
                }}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M2 3h12l-4.5 5v4l-3 1V8Z" />
                </svg>
                <span>{t("psl.filter")}</span>
                {dimensionCount > 0 ? (
                  <span className="filter-count">{dimensionCount}</span>
                ) : null}
              </button>
              {filterOpen ? (
                <div
                  className="filter-menu session-filter-popover open"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="filter-section">
                    <div className="filter-menu-title">{t("psl.agent")}</div>
                    <select
                      className="filter-select"
                      aria-label={t("psl.filterByAgentAria")}
                      value={agent}
                      onChange={(e) => onAgentChange(e.target.value)}
                    >
                      <option value="">{t("psl.allAgents")}</option>
                      {agentOptions.map((a) => (
                        <option key={a} value={a}>
                          {a}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="filter-section">
                    <div className="filter-menu-title">{t("psl.finding")}</div>
                    {(
                      [
                        ["needs-review", t("fnd.needsReview")],
                        ["no-finding", t("fnd.noFinding")],
                        ["confirmed", t("fnd.confirmed")],
                        ["dismissed", t("fnd.dismissed")],
                      ] as const
                    ).map(([key, label]) => (
                      <label key={key} className="filter-option">
                        <input
                          type="checkbox"
                          checked={findingFilter[key]}
                          onChange={() => toggleFinding(key)}
                        />
                        <span>{label}</span>
                      </label>
                    ))}
                  </div>
                  <div className="filter-popover-footer">
                    {dimensionCount > 0 ? (
                      <button type="button" onClick={clearFilters}>
                        {t("psl.clearFilters")}
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </div>

        <div className="table-scroll" ref={scrollRef}>
          <div className="table-head session-table-head">
            <div>{t("psl.colSession")}</div>
            <div>{t("psl.colAgent")}</div>
            <div>{t("psl.colDate")}</div>
            <div>{t("psl.colActivity")}</div>
            <div>{t("psl.colFinding")}</div>
            <div />
          </div>

          {visible.length === 0 ? (
            <div className="empty-state">
              <b>{loading ? t("psl.loadingTitle") : t("psl.emptyTitle")}</b>
              <span>
                {loading ? t("psl.loadingSub") : t("psl.emptySub")}
              </span>
            </div>
          ) : (
            visible.map((row) => {
              const tag = statusTag(row, t);
              return (
                <div
                  key={row.sessionId}
                  className="table-row session-table-row"
                  role="link"
                  tabIndex={0}
                  aria-label={t("psl.openSessionAria", { id: row.sessionId })}
                  onClick={() => onOpen(row.sessionId)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onOpen(row.sessionId);
                    }
                  }}
                >
                  <div>
                    <div className="session-primary">
                      {row.summary === "Captured session"
                        ? t("psl.capturedSession")
                        : row.summary === `${row.agent} session`
                          ? t("psl.agentSession", { agent: row.agent })
                          : row.summary}
                    </div>
                    <div className="session-secondary">{row.sessionId}</div>
                  </div>
                  <div className="session-agent">{row.agent}</div>
                  <div>
                    <span className="observed-date">{row.date}</span>
                    <span className="observed-time">{row.time}</span>
                  </div>
                  <div>
                    <span className="activity-main">{t("psl.nodesCount", { n: row.nodeCount })}</span>
                    {row.errorCount > 0 ? (
                      <span className="activity-sub">
                        {t("psl.errorsCount", { n: row.errorCount })}
                      </span>
                    ) : null}
                  </div>
                  <div>
                    <span className={`tag ${tag.className}`}>{tag.label}</span>
                  </div>
                  <div className="chev" title={t("psl.openSessionTitle")}>
                    ›
                  </div>
                </div>
              );
            })
          )}

          <div className="table-pagination">
            {visible.length > 0 ? (
              <span>
                {t("psl.showing", { n: visible.length })}
                {truncated ? t("psl.truncated") : ""}
              </span>
            ) : null}
            {onLoadMore ? (
              <button type="button" className="btn small" disabled={loading} onClick={onLoadMore}>
                {t("psl.loadMore")}
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
