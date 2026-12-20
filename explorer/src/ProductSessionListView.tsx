import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";

import type { SessionSummary } from "./api";
import type { AgentRecord, FindingItem } from "./productData";
import {
  filterSessionRows,
  mapSessionToListRow,
  parseFindingFilter,
  serializeFindingFilter,
  findingFilterLabel,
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

function statusTag(row: ProductListRow): { className: string; label: string } {
  if (row.findingCount > 1 && row.findingStatus) {
    return {
      className: row.findingStatus === "needs-review" ? "warning" : row.findingStatus === "confirmed" ? "confirmed" : "neutral",
      label: `${row.findingCount} Findings`,
    };
  }
  if (row.findingStatus === "needs-review") return { className: "warning", label: "Needs review" };
  if (row.findingStatus === "confirmed") return { className: "confirmed", label: "Confirmed" };
  if (row.findingStatus === "dismissed") return { className: "neutral", label: "Dismissed" };
  return { className: "success", label: "No finding" };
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
  const rangeLabel = formatTimeRangeLabel(timeRange);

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
          <h1>Sessions</h1>
          <div className="page-sub">Complete records of agent activity.</div>
        </div>
        <div className="page-head-actions">
          <button type="button" className="btn small" disabled={loading} onClick={onRefresh}>
            Refresh
          </button>
        </div>
      </div>

      <div className="session-table-wrap table">
        <div className="session-table-toolbar">
          <div className="session-filter-summary">
            <TimeRangePicker
              value={timeRange}
              onChange={handleTimeRangeChange}
              ariaLabel="Session time range"
            />
            {dimensionCount === 0 ? (
              <span className="filter-default">{rangeLabel} · All Agents</span>
            ) : (
              <>
                {agent ? (
                  <button type="button" className="filter-chip" onClick={() => onAgentChange("")}>
                    <b>Agent:</b> {agent} <span className="x">×</span>
                  </button>
                ) : null}
                {findingFiltered ? (
                  <button
                    type="button"
                    className="filter-chip"
                    onClick={() => setFindingFilter({ ...DEFAULT_FINDING })}
                  >
                    <b>Finding:</b> {findingFilterLabel(findingFilter)} <span className="x">×</span>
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
                placeholder="Session ID"
                spellCheck={false}
                value={sessionQuery}
                onChange={(event) => setSessionQuery(event.target.value)}
              />
              <button type="submit" className="btn small" disabled={!sessionQuery.trim()}>
                Open
              </button>
            </form>
            {dimensionCount > 0 ? (
              <button type="button" className="btn ghost small" onClick={clearFilters}>
                Clear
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
                <span>Filter</span>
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
                    <div className="filter-menu-title">Agent</div>
                    <select
                      className="filter-select"
                      aria-label="Filter Sessions by Agent"
                      value={agent}
                      onChange={(e) => onAgentChange(e.target.value)}
                    >
                      <option value="">All Agents</option>
                      {agentOptions.map((a) => (
                        <option key={a} value={a}>
                          {a}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="filter-section">
                    <div className="filter-menu-title">Finding</div>
                    {(
                      [
                        ["needs-review", "Needs review"],
                        ["no-finding", "No finding"],
                        ["confirmed", "Confirmed"],
                        ["dismissed", "Dismissed"],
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
                        Clear filters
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
            <div>Session</div>
            <div>Agent</div>
            <div>Date</div>
            <div>Activity</div>
            <div>Finding</div>
            <div />
          </div>

          {visible.length === 0 ? (
            <div className="empty-state">
              <b>{loading ? "Loading Sessions…" : "No Sessions match these filters"}</b>
              <span>
                {loading
                  ? "Fetching captured Sessions from thelake."
                  : "Change the range or Agent filter, or clear Finding filters."}
              </span>
            </div>
          ) : (
            visible.map((row) => {
              const tag = statusTag(row);
              return (
                <div
                  key={row.sessionId}
                  className="table-row session-table-row"
                  role="link"
                  tabIndex={0}
                  aria-label={`Open Session ${row.sessionId}`}
                  onClick={() => onOpen(row.sessionId)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onOpen(row.sessionId);
                    }
                  }}
                >
                  <div>
                    <div className="session-primary">{row.summary}</div>
                    <div className="session-secondary">{row.sessionId}</div>
                  </div>
                  <div className="session-agent">{row.agent}</div>
                  <div>
                    <span className="observed-date">{row.date}</span>
                    <span className="observed-time">{row.time}</span>
                  </div>
                  <div>
                    <span className="activity-main">{row.nodeCount} nodes</span>
                    {row.errorCount > 0 ? (
                      <span className="activity-sub">
                        {row.errorCount} error{row.errorCount === 1 ? "" : "s"}
                      </span>
                    ) : null}
                  </div>
                  <div>
                    <span className={`tag ${tag.className}`}>{tag.label}</span>
                  </div>
                  <div className="chev" title="Open Session">
                    ›
                  </div>
                </div>
              );
            })
          )}

          <div className="table-pagination">
            {visible.length > 0 ? (
              <span>
                Showing {visible.length}
                {truncated ? " · results may be truncated" : ""}
              </span>
            ) : null}
            {onLoadMore ? (
              <button type="button" className="btn small" disabled={loading} onClick={onLoadMore}>
                Load more
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
