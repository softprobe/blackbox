import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { TraceViewerMode } from "./api";
import { parseSpanNodeId, spanNodeId } from "./e2eForest";
import { E2eTraceGraph } from "./E2eTraceGraph";
import {
  describePayloadFieldStatus,
  sanitizeAttributeMapForPayloads,
  sanitizeEventsForPayloads,
} from "./payloadNormalizer";
import { useT } from "./i18n";
import { RichPayloadView } from "./RichPayloadView";
import { extractArexReplayMetadata } from "./spUnifiedTrace";
import {
  buildWaterfallRows,
  filterTempoTraceReplaySpans,
  resolveTempoTraceParents,
  tempoSpansToE2eInputs,
  type TempoSpan,
  type TempoTraceDetail,
} from "./tempoApi";

function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms < 1) return `${Math.round(ms * 1000)}µs`;
  if (ms < 1000) return `${ms < 10 ? ms.toFixed(2) : ms.toFixed(1)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

type TraceViewerProps = {
  trace: TempoTraceDetail;
  selectedSpanId?: string;
  viewMode: TraceViewerMode;
  defaultShowReplaySpans?: boolean;
  onSelectSpan: (spanId: string) => void;
  onViewModeChange: (mode: TraceViewerMode) => void;
  onBack: () => void;
  onOpenSession: (sessionId: string) => void;
  onFilterInTraceQl: (key: string, value: string, scope: "span" | "resource") => void;
};

export function TraceViewer({
  trace,
  selectedSpanId,
  viewMode,
  defaultShowReplaySpans = false,
  onSelectSpan,
  onViewModeChange,
  onBack,
  onOpenSession,
  onFilterInTraceQl,
}: TraceViewerProps) {
  const t = useT();
  const waterfallTabId = useId();
  const graphTabId = useId();
  const searchInTraceId = useId();
  const waterfallTabRef = useRef<HTMLButtonElement>(null);
  const graphTabRef = useRef<HTMLButtonElement>(null);

  const [collapsedIds, setCollapsedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [searchText, setSearchText] = useState("");
  const [copiedTraceId, setCopiedTraceId] = useState(false);
  const [showReplaySpans, setShowReplaySpans] = useState(defaultShowReplaySpans);

  useEffect(() => {
    setShowReplaySpans(defaultShowReplaySpans);
  }, [trace.traceId, defaultShowReplaySpans]);

  useEffect(() => {
    setCollapsedIds(new Set());
  }, [trace.traceId, showReplaySpans]);

  const {
    trace: visibleTrace,
    hiddenReplayCount,
    totalReplayCount,
  } = useMemo(
    () => filterTempoTraceReplaySpans(trace, showReplaySpans),
    [trace, showReplaySpans],
  );

  const activeSpan: TempoSpan | undefined = useMemo(() => {
    if (selectedSpanId) {
      const parsedRef = parseSpanNodeId(selectedSpanId);
      const rawId = parsedRef ? parsedRef.spanId : selectedSpanId;
      const match = visibleTrace.spans.find((s) => s.spanId === rawId);
      if (match) return match;
    }
    return visibleTrace.spans[0];
  }, [visibleTrace.spans, selectedSpanId]);

  const rows = useMemo(
    () => buildWaterfallRows(visibleTrace, collapsedIds, searchText),
    [visibleTrace, collapsedIds, searchText],
  );

  const e2eInputs = useMemo(
    () => tempoSpansToE2eInputs(visibleTrace.spans),
    [visibleTrace.spans],
  );

  const parentSpanIdsWithChildren = useMemo(() => {
    const parents = new Set<string>();
    const effectiveParents = resolveTempoTraceParents(visibleTrace.spans);
    for (const resolved of effectiveParents.values()) {
      parents.add(resolved.parentId);
    }
    return parents;
  }, [visibleTrace.spans]);

  function toggleCollapse(spanId: string) {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(spanId)) next.delete(spanId);
      else next.add(spanId);
      return next;
    });
  }

  const isHttpSpan = Boolean(
    activeSpan &&
      (activeSpan.hasHttpBody ||
        activeSpan.spanAttributes["http.request.method"] ||
        activeSpan.spanAttributes["http.method"] ||
        activeSpan.spanAttributes["url.path"]),
  );

  const sanitizedSpanAttributes = useMemo(
    () =>
      activeSpan
        ? sanitizeAttributeMapForPayloads(activeSpan.spanAttributes, activeSpan.payloads)
        : {},
    [activeSpan],
  );
  const sanitizedResourceAttributes = useMemo(
    () =>
      activeSpan
        ? sanitizeAttributeMapForPayloads(activeSpan.resourceAttributes, activeSpan.payloads)
        : {},
    [activeSpan],
  );
  const sanitizedEvents = useMemo(
    () =>
      activeSpan
        ? sanitizeEventsForPayloads(activeSpan.events, activeSpan.payloads)
        : [],
    [activeSpan],
  );

  return (
    <div className="trace-viewer">
      <div className="trace-viewer__topbar">
        <div className="trace-viewer__title-group">
          <button type="button" className="btn btn--sm" onClick={onBack}>
            {t("trc.backTraces")}
          </button>
          <span className="traces-svc-badge">{visibleTrace.rootServiceName}</span>
          <h1 className="trace-viewer__title">{visibleTrace.rootTraceName}</h1>
          <button
            type="button"
            className="trace-viewer__id-pill mono"
            onClick={() => {
              void navigator.clipboard?.writeText(visibleTrace.traceId);
              setCopiedTraceId(true);
              setTimeout(() => setCopiedTraceId(false), 1500);
            }}
          >
            {copiedTraceId ? t("trc.copiedTraceId") : `trace ${visibleTrace.traceId.slice(0, 12)}…`}
          </button>
        </div>

        <div className="trace-viewer__meta-actions">
          <span className="trace-viewer__stat mono">{formatMs(visibleTrace.durationMs)}</span>
          <span className="trace-viewer__stat">{t("psd.spansCount", { n: visibleTrace.spans.length })}</span>
          <span className="trace-viewer__stat">{t("trc.servicesCount", { n: visibleTrace.services.length })}</span>
          {visibleTrace.errorCount > 0 ? (
            <span className="tag danger">{t("trc.errorsCount", { n: visibleTrace.errorCount })}</span>
          ) : null}
          {totalReplayCount > 0 ? (
            <button
              type="button"
              className={`btn btn--sm trace-replay-toggle${showReplaySpans ? " is-active" : ""}`}
              aria-pressed={showReplaySpans}
              onClick={() => setShowReplaySpans((prev) => !prev)}
            >
              {showReplaySpans
                ? t("psd.hideReplay", { n: totalReplayCount })
                : t("psd.showReplay", { n: hiddenReplayCount })}
            </button>
          ) : null}
          {visibleTrace.correlation.kind === "correlated" ? (
            <button
              type="button"
              className="btn btn--sm btn--primary"
              onClick={() => {
                if (visibleTrace.correlation.kind === "correlated") {
                  onOpenSession(visibleTrace.correlation.sessionId);
                }
              }}
            >
              {t("trc.openSession", { id: visibleTrace.correlation.sessionId })}
            </button>
          ) : null}

          <div
            className="trace-viewer__tablist"
            role="tablist"
            aria-label={t("trc.vizModeAria")}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
                e.preventDefault();
                const next: TraceViewerMode = viewMode === "waterfall" ? "graph" : "waterfall";
                onViewModeChange(next);
                if (next === "waterfall") waterfallTabRef.current?.focus();
                else graphTabRef.current?.focus();
              }
            }}
          >
            <button
              ref={waterfallTabRef}
              type="button"
              role="tab"
              id={waterfallTabId}
              className="trace-viewer__tab"
              aria-selected={viewMode === "waterfall"}
              tabIndex={viewMode === "waterfall" ? 0 : -1}
              onClick={() => onViewModeChange("waterfall")}
            >
              {t("trc.waterfall")}
            </button>
            <button
              ref={graphTabRef}
              type="button"
              role="tab"
              id={graphTabId}
              className="trace-viewer__tab"
              aria-selected={viewMode === "graph"}
              tabIndex={viewMode === "graph" ? 0 : -1}
              onClick={() => onViewModeChange("graph")}
            >
              {t("trc.graph")}
            </button>
          </div>
        </div>
      </div>

      {visibleTrace.spans.length === 0 && hiddenReplayCount > 0 ? null : visibleTrace.correlation.kind === "orphan_parent" ? (
        <div className="trace-diag-banner trace-diag-banner--orphan" role="status">
          <strong>{t("trc.orphanBannerTitle")}</strong> {t("trc.orphanBannerBody1")}
          <code className="mono">{visibleTrace.correlation.serviceName}</code>
          {t("trc.orphanBannerBody2")}
          <code className="mono">{visibleTrace.correlation.orphanParentSpanId}</code>
          {t("trc.orphanBannerBody3")}
        </div>
      ) : visibleTrace.correlation.kind === "unassigned" ? (
        <div className="trace-diag-banner trace-diag-banner--unassigned" role="status">
          <strong>{t("trc.unassignedBannerTitle")}</strong> {t("trc.unassignedBannerBody")}
        </div>
      ) : null}

      <div className="trace-viewer__split">
        <div className="trace-viewer__main-pane">
          <div
            role="tabpanel"
            aria-labelledby={waterfallTabId}
            hidden={viewMode !== "waterfall"}
          >
            <div className="trace-waterfall-panel">
              <div className="trace-waterfall-toolbar">
                <label htmlFor={searchInTraceId} className="visually-hidden">
                  {t("trc.findInTrace")}
                </label>
                <input
                  id={searchInTraceId}
                  type="search"
                  className="trace-waterfall-search"
                  value={searchText}
                  placeholder={t("trc.findInTracePh")}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  onChange={(e) => setSearchText(e.target.value)}
                />
                {parentSpanIdsWithChildren.size > 0 ? (
                  <button
                    type="button"
                    className="btn btn--sm"
                    onClick={() =>
                      setCollapsedIds(
                        collapsedIds.size > 0 ? new Set() : parentSpanIdsWithChildren,
                      )
                    }
                  >
                    {collapsedIds.size > 0 ? t("trc.expandAll") : t("trc.collapseAll")}
                  </button>
                ) : null}
                <span className="trace-critical-legend">
                  <span className="trace-critical-swatch" aria-hidden="true" />
                  {t("trc.criticalPath")}
                </span>
              </div>

              <div className="trace-waterfall-ruler" aria-hidden="true">
                <div className="trace-waterfall-ruler__label">{t("trc.svcAndOp")}</div>
                <div className="trace-waterfall-ruler__ticks mono">
                  <span>0ms</span>
                  <span>{formatMs(visibleTrace.durationMs * 0.25)}</span>
                  <span>{formatMs(visibleTrace.durationMs * 0.5)}</span>
                  <span>{formatMs(visibleTrace.durationMs * 0.75)}</span>
                  <span>{formatMs(visibleTrace.durationMs)}</span>
                </div>
              </div>

              {rows.length === 0 && hiddenReplayCount > 0 ? (
                <div className="empty-state trace-replay-empty" role="status">
                  <b>{t("psd.replayHiddenTitle")}</b>
                  <span>
                    {hiddenReplayCount === 1
                      ? t("trc.allReplayHiddenOne", { n: hiddenReplayCount })
                      : t("trc.allReplayHiddenMany", { n: hiddenReplayCount })}
                  </span>
                  <button
                    type="button"
                    className="btn btn--sm btn--primary"
                    onClick={() => setShowReplaySpans(true)}
                  >
                    {t("psd.showReplaySpans")}
                  </button>
                </div>
              ) : (
              <div className="trace-waterfall-list" role="list">
                {rows.map((row) => {
                  const selected = activeSpan?.spanId === row.span.spanId;
                  const dimmed = Boolean(searchText.trim()) && !row.matchedSearch;
                  const replayMeta = row.isReplay
                    ? extractArexReplayMetadata(row.span.spanAttributes, row.span.resourceAttributes)
                    : null;
                  const replayBadgeTitle = replayMeta
                    ? [
                        replayMeta.mode ? `mode=${replayMeta.mode}` : null,
                        replayMeta.replayId ? `rid=${replayMeta.replayId}` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")
                    : undefined;
                  return (
                    <div
                      key={row.span.spanId}
                      role="listitem"
                      className={[
                        "trace-wf-row",
                        selected ? "is-selected" : "",
                        row.span.statusCode === "ERROR" ? "is-error" : "",
                        dimmed ? "is-dimmed" : "",
                      ]
                        .filter(Boolean)
                        .join(" ")}
                    >
                      <div
                        className="trace-wf-row__tree"
                        style={{ paddingInlineStart: `${12 + row.depth * 18}px` }}
                      >
                        {row.childCount > 0 ? (
                          <button
                            type="button"
                            className="trace-wf-toggle"
                            aria-expanded={!row.collapsed}
                            aria-label={
                              row.collapsed
                                ? `Expand ${row.childCount} child spans of ${row.span.name}`
                                : `Collapse child spans of ${row.span.name}`
                            }
                            onClick={() => toggleCollapse(row.span.spanId)}
                          >
                            {row.collapsed ? `+${row.childCount}` : "−"}
                          </button>
                        ) : (
                          <span className="trace-wf-leaf-spacer" aria-hidden="true" />
                        )}

                        <button
                          type="button"
                          className="trace-wf-select-btn"
                          onClick={() => onSelectSpan(row.span.spanId)}
                        >
                          <span
                            className={`trace-wf-svc trace-wf-svc--c${row.serviceColorIndex}`}
                          >
                            {row.span.serviceName}
                          </span>
                          <span className="trace-wf-name">{row.span.name}</span>
                          {row.stitchedVia ? (
                            <span
                              className="trace-wf-stitch-badge mono"
                              title={`Parent stitched via ${row.stitchedVia}`}
                            >
                              stitched
                            </span>
                          ) : null}
                          {row.isReplay ? (
                            <span
                              className="tag trace-wf-replay-badge"
                              title={replayBadgeTitle || "Arex replay span"}
                            >
                              REPLAY
                            </span>
                          ) : null}
                          {row.span.hasHttpBody ? (
                            <span className="trace-wf-body-badge mono" aria-label="HTTP body captured">
                              {"{}"}
                            </span>
                          ) : null}
                          {row.span.statusCode === "ERROR" ? (
                            <span className="tag danger">ERR</span>
                          ) : null}
                        </button>
                      </div>

                      <button
                        type="button"
                        className="trace-wf-row__timeline"
                        aria-label={`Inspect ${row.span.serviceName} ${row.span.name} (${formatMs(row.span.durationMs)})`}
                        onClick={() => onSelectSpan(row.span.spanId)}
                      >
                        <span className="trace-wf-track">
                          <span
                            className={[
                              "trace-wf-bar",
                              `trace-wf-bar--c${row.serviceColorIndex}`,
                              row.isCriticalPath ? "is-critical" : "",
                              row.span.statusCode === "ERROR" ? "is-error" : "",
                            ]
                              .filter(Boolean)
                              .join(" ")}
                            style={{
                              left: `${row.offsetPct}%`,
                              width: `${row.widthPct}%`,
                            }}
                          />
                        </span>
                        <span className="trace-wf-dur mono">
                          {formatMs(row.span.durationMs)}
                        </span>
                      </button>
                    </div>
                  );
                })}
              </div>
              )}
            </div>
          </div>

          <div
            role="tabpanel"
            aria-labelledby={graphTabId}
            hidden={viewMode !== "graph"}
          >
            {viewMode === "graph" ? (
              e2eInputs.length === 0 && hiddenReplayCount > 0 ? (
                <div className="empty-state trace-replay-empty" role="status">
                  <b>{t("psd.replayHiddenTitle")}</b>
                  <span>
                    {hiddenReplayCount === 1
                      ? t("trc.allReplayHiddenOne", { n: hiddenReplayCount })
                      : t("trc.allReplayHiddenMany", { n: hiddenReplayCount })}
                  </span>
                  <button
                    type="button"
                    className="btn btn--sm btn--primary"
                    onClick={() => setShowReplaySpans(true)}
                  >
                    {t("psd.showReplaySpans")}
                  </button>
                </div>
              ) : (
                <div className="trace-graph-panel">
                  <E2eTraceGraph
                    spans={e2eInputs}
                    selectedId={
                      activeSpan ? spanNodeId(activeSpan.traceId, activeSpan.spanId) : undefined
                    }
                    includeReplaySpans={showReplaySpans}
                    layoutHint={`trace:${visibleTrace.traceId}:${showReplaySpans ? "with-replay" : "recorded"}`}
                    onSelect={(nodeId) => {
                      const ref = parseSpanNodeId(nodeId);
                      if (ref) onSelectSpan(ref.spanId);
                    }}
                  />
                </div>
              )
            ) : null}
          </div>
        </div>

        <aside className="trace-viewer__inspector" aria-label={t("trc.spanInspectorAria")}>
          {activeSpan ? (
            <div className="step-evidence trace-span-inspector">
              <div className="evidence-title">{activeSpan.name}</div>
              <div className="step-meta-strip">
                <span className="traces-svc-badge">{activeSpan.serviceName}</span>
                <span>{activeSpan.kind}</span>
                <span className="mono">{formatMs(activeSpan.durationMs)}</span>
                <span className="mono">span {activeSpan.spanId}</span>
                {activeSpan.statusCode === "ERROR" ? (
                  <span className="tag danger">
                    {activeSpan.statusMessage || "ERROR"}
                  </span>
                ) : null}
              </div>

              {isHttpSpan ? (
                <div className="io-grid">
                  <div className="code-card">
                    <div className="code-head">
                      {t("trc.request")}
                      {activeSpan.spanAttributes["http.request.method"] ? (
                        <span>{activeSpan.spanAttributes["http.request.method"]}</span>
                      ) : null}
                    </div>
                    <div className="code">
                      <RichPayloadView
                        content={
                          activeSpan.httpRequestBody !== null
                            ? activeSpan.httpRequestBody
                            : describePayloadFieldStatus(
                                activeSpan.payloads.http.requestBody,
                                "Request body",
                              ) ?? t("trc.noReqBody")
                        }
                      />
                    </div>
                  </div>
                  <div className="code-card">
                    <div className="code-head">
                      {t("trc.response")}
                      {activeSpan.spanAttributes["http.response.status_code"] ? (
                        <span>{activeSpan.spanAttributes["http.response.status_code"]}</span>
                      ) : null}
                    </div>
                    <div className="code">
                      <RichPayloadView
                        content={
                          activeSpan.httpResponseBody !== null
                            ? activeSpan.httpResponseBody
                            : describePayloadFieldStatus(
                                activeSpan.payloads.http.responseBody,
                                "Response body",
                              ) ?? t("trc.noRespBody")
                        }
                      />
                    </div>
                  </div>
                </div>
              ) : null}

              <section className="trace-attr-group" aria-label={t("trc.spanAttrs", { n: Object.keys(sanitizedSpanAttributes).length })}>
                <h2 className="trace-attr-heading">
                  {t("trc.spanAttrs", { n: Object.keys(sanitizedSpanAttributes).length })}
                </h2>
                <dl className="trace-attr-list">
                  {Object.entries(sanitizedSpanAttributes).map(([k, v]) => (
                    <div key={k} className="trace-attr-row">
                      <dt className="mono">{k}</dt>
                      <dd className="mono">
                        <span className="trace-attr-val">{v}</span>
                        <button
                          type="button"
                          className="trace-attr-pivot"
                          aria-label={`Filter in TraceQL by ${k}`}
                          onClick={() => onFilterInTraceQl(k, v, "span")}
                        >
                          {t("trc.filterInTraceQl")}
                        </button>
                      </dd>
                    </div>
                  ))}
                </dl>
              </section>

              <section className="trace-attr-group" aria-label={t("trc.resourceAttrs", { n: Object.keys(sanitizedResourceAttributes).length })}>
                <h2 className="trace-attr-heading">
                  {t("trc.resourceAttrs", { n: Object.keys(sanitizedResourceAttributes).length })}
                </h2>
                <dl className="trace-attr-list">
                  {Object.entries(sanitizedResourceAttributes).map(([k, v]) => (
                    <div key={k} className="trace-attr-row">
                      <dt className="mono">{k}</dt>
                      <dd className="mono">
                        <span className="trace-attr-val">{v}</span>
                        <button
                          type="button"
                          className="trace-attr-pivot"
                          aria-label={`Filter in TraceQL by resource.${k}`}
                          onClick={() => onFilterInTraceQl(k, v, "resource")}
                        >
                          {t("trc.filterInTraceQl")}
                        </button>
                      </dd>
                    </div>
                  ))}
                </dl>
              </section>

              {activeSpan.scopeName ? (
                <section className="trace-attr-group" aria-label={t("trc.instScope")}>
                  <h2 className="trace-attr-heading">{t("trc.instScope")}</h2>
                  <div className="trace-scope-line mono">
                    {activeSpan.scopeName}
                    {activeSpan.scopeVersion ? ` @ ${activeSpan.scopeVersion}` : ""}
                  </div>
                </section>
              ) : null}

              {sanitizedEvents.length > 0 ? (
                <section className="trace-attr-group" aria-label={t("trc.events", { n: sanitizedEvents.length })}>
                  <h2 className="trace-attr-heading">{t("trc.events", { n: sanitizedEvents.length })}</h2>
                  <ul className="trace-events-list">
                    {sanitizedEvents.map((ev, idx) => (
                      <li key={`${ev.name}-${idx}`} className="trace-event-item">
                        <div className="trace-event-head">
                          <strong>{ev.name}</strong>
                          <span className="mono">+{formatMs(ev.offsetMs)}</span>
                        </div>
                        {Object.keys(ev.attributes).length > 0 ? (
                          <pre className="mono trace-event-attrs">
                            {JSON.stringify(ev.attributes, null, 2)}
                          </pre>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}

              {activeSpan.links.length > 0 ? (
                <section className="trace-attr-group" aria-label={t("trc.links", { n: activeSpan.links.length })}>
                  <h2 className="trace-attr-heading">{t("trc.links", { n: activeSpan.links.length })}</h2>
                  <ul className="trace-events-list">
                    {activeSpan.links.map((ln, idx) => (
                      <li key={`${ln.traceId}-${idx}`} className="mono">
                        trace {ln.traceId} / span {ln.spanId}
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
            </div>
          ) : null}
        </aside>
      </div>
    </div>
  );
}
