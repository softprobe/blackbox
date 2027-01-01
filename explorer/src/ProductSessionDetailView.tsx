import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import {
  getSessionRecording,
  isDemoMode,
  type ExplorerConfig,
  type SpanDetail,
  type SpanSummary,
  type SessionDetail,
  type SessionSummary,
} from "./api";
import { WebReplayPane } from "./detail/WebReplayPane";
import type { FindingItem } from "./productData";
import { childSpans, parseSpanNodeId, parseTraceNodeId, resolveSpanSelection, traceNodeId, uniqueSpans } from "./e2eForest";
import { E2eSpanDetails, E2eTraceGraph, UiActionScreenshotCard, USER_ID } from "./E2eTraceGraph";
import { FindingComposerDrawer } from "./FindingComposerDrawer";
import { FindingReview } from "./FindingReview";
import { SessionEvaluateModal } from "./SessionEvaluateModal";
import { SessionLabels } from "./SessionLabels";
import {
  findingsForSession,
  formatSessionClock,
  mapSessionTechnical,
} from "./productSessionMap";
import { RichPayloadView } from "./RichPayloadView";
import { SessionVariation } from "./SessionVariation";
import { buildSessionTestPrompt, type SessionTestPlatform } from "./sessionTestPrompt";
import { filterSessionSpansForObservation, isArexReplaySpan } from "./spUnifiedTrace";
import {
  SESSION_VIEW_MODES,
  allEvidenceCandidates,
  buildSessionTrajectory,
  collectExpandableIds,
  evidenceNodes,
  filterTrajectoryTree,
  flattenVisibleNodes,
  matchesSessionListFilter,
  nodeChildSummary,
  nodeDetailContent,
  nodeKindLabel,
  nodeListTitle,
  selectionSpanId,
  traceTree,
  trajectoryForest,
  type SessionViewMode,
  type TrajectoryNode,
} from "./sessionTrajectory";
import { sanitizeObservationSpanDetail } from "./payloadNormalizer";
import {
  coalesceHttpBodySpans,
  extractUiActionSemantics,
  formatUiCaptureSourceBadge,
  formatUiPlatformBadge,
} from "./spanSemantics";
import { useT, type T } from "./i18n";

type Props = {
  session: SessionDetail;
  listSummary?: SessionSummary | null;
  spans: SpanSummary[];
  findings: Record<string, FindingItem>;
  selectedFindingId?: string;
  onSelectFinding: (findingId: string) => void;
  onFindingUpdated: (finding: FindingItem) => void;
  canInvestigate?: boolean;
  selectedStepId?: string;
  viewMode?: SessionViewMode;
  config?: ExplorerConfig | null;
  workspaceId: string;
  onSelectStep: (stepId: string) => void;
  onViewModeChange: (mode: SessionViewMode) => void;
  onBack: () => void;
  onFindingPublished: (finding: FindingItem) => void;
};

function statusLabel(status: FindingItem["status"], t: T): string {
  if (status === "needs-review") return t("fnd.needsReview");
  if (status === "confirmed") return t("fnd.confirmed");
  return t("fnd.dismissed");
}

function statusClass(status: FindingItem["status"]): string {
  if (status === "needs-review") return "warning";
  if (status === "confirmed") return "confirmed";
  return "neutral";
}

function CodeCard({
  title,
  meta,
  content,
  message,
}: {
  title: string;
  meta?: string;
  content: string;
  message?: boolean;
}) {
  return (
    <div className="code-card">
      <div className="code-head">
        {title}
        {meta ? <span>{meta}</span> : null}
      </div>
      <div className={message ? "message-content" : "code"}>
        <RichPayloadView content={content || ""} message={message} />
      </div>
    </div>
  );
}

function RawDetails({ title, content }: { title: string; content: string }) {
  return (
    <details className="raw-details">
      <summary>{title}</summary>
      <div className="code">
        <pre className="rich-plain">{content}</pre>
      </div>
    </details>
  );
}

function cleanPolicyRuleDisplay(finding: FindingItem): {
  ruleText: string;
  citationText: string | null;
} {
  let ruleText = (finding.expected || "").trim();
  const prefixes = [
    `${finding.policy} — ${finding.rule} · `,
    `${finding.policy} - ${finding.rule} · `,
    `${finding.policy} · ${finding.rule} · `,
    `${finding.policy} · Rule ${finding.rule} · `,
    `Rule ${finding.rule} · `,
    `${finding.rule} · `,
  ];
  for (const prefix of prefixes) {
    if (ruleText.toLowerCase().startsWith(prefix.toLowerCase())) {
      ruleText = ruleText.slice(prefix.length).trim();
      break;
    }
  }
  const rawCitation = (finding.citation || "").trim();
  if (!rawCitation) {
    return { ruleText, citationText: null };
  }
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const combinedNorm = norm(`${finding.policy} ${finding.rule} ${ruleText}`);
  const citationNorm = norm(rawCitation);
  if (combinedNorm.includes(citationNorm)) {
    return { ruleText, citationText: null };
  }
  return { ruleText, citationText: rawCitation };
}

function NodeEvidence({
  node,
  detail,
  onSelectStep,
}: {
  node: TrajectoryNode;
  detail?: SpanDetail | SpanSummary;
  onSelectStep?: (stepId: string) => void;
}) {
  const t = useT();
  const label = nodeKindLabel(node.kind);
  const failed = node.status === "Failed";
  const listTitle =
    node.kind === "round"
      ? [node.model || t("psd.modelStep"), node.duration, node.tokens ? `${node.tokens} tokens` : null]
          .filter(Boolean)
          .join(" · ")
      : nodeListTitle(node);
  const { input, output } = nodeDetailContent(node, detail);
  const uiSemantics = detail
    ? extractUiActionSemantics(detail, "events" in detail ? detail : null)
    : null;
  const uiPlatformBadge = formatUiPlatformBadge(uiSemantics?.platform);
  const uiCaptureSourceBadge = formatUiCaptureSourceBadge(
    uiSemantics?.captureSource,
    uiSemantics?.platform,
  );
  const metadataText = [
    `Kind: ${label}`,
    uiPlatformBadge ? `Platform: ${uiPlatformBadge}` : null,
    uiCaptureSourceBadge ? `Capture Source: ${uiCaptureSourceBadge}` : null,
    node.turnIndex != null ? `Turn: ${node.turnIndex}` : null,
    node.duration ? `Duration: ${node.duration}` : null,
    node.tokens ? `Tokens: ${node.tokens}` : null,
    node.model ? `Model: ${node.model}` : null,
    failed ? "Status: Failed" : null,
  ]
    .filter(Boolean)
    .join("\n");

  const spanId = selectionSpanId(node.id);
  const raw = detail
    ? JSON.stringify(
        {
          ...detail,
          attributes: (detail as SpanDetail).attributes ?? {},
          events: (detail as SpanDetail).events ?? [],
        },
        null,
        2,
      )
    : JSON.stringify({ span_id: spanId, node_id: node.id }, null, 2);

  let primary: ReactNode = null;
  if (node.kind === "tool" || node.kind === "skill") {
    primary = (
      <div className="io-grid">
        <CodeCard
          title={node.kind === "skill" ? t("psd.skill") : t("psd.input")}
          meta={label}
          content={input || t("psd.noInput")}
        />
        <CodeCard
          title={failed ? t("psd.error") : t("psd.output")}
          meta={failed ? t("psd.failed") : t("psd.result")}
          content={output || t("psd.noPayload")}
        />
      </div>
    );
  } else if (node.kind === "retriever") {
    primary = (
      <div className="io-grid">
        <CodeCard title={t("psd.input")} meta={label} content={input || t("psd.noQuery")} />
        <CodeCard
          title={failed ? t("psd.error") : t("psd.documents")}
          meta={
            failed
              ? t("psd.failed")
              : node.retrievedDocuments?.length
                ? t("psd.retrievedCount", { n: node.retrievedDocuments.length })
                : t("psd.result")
          }
          content={output || t("psd.noDocs")}
        />
      </div>
    );
  } else if (node.kind === "user" || node.kind === "assistant" || node.kind === "thought") {
    primary = (
      <CodeCard
        title={node.kind === "thought" ? t("psd.thought") : t("psd.message")}
        meta={label}
        content={output || input || ""}
        message
      />
    );
  } else if (node.kind === "round" || node.kind === "turn") {
    const kids = node.children ?? [];
    const hasChildThought = kids.some((c) => c.kind === "thought");
    const showInlineReasoning =
      node.kind === "round" && Boolean(node.reasoningText) && !hasChildThought;
    const inputMeta =
      node.kind === "round" && (node.priorHistoryCount ?? 0) > 0
        ? t("psd.priorShort", { label, n: node.priorHistoryCount ?? 0 })
        : label;
    const outputMeta =
      node.kind === "round" && node.toolCalls?.length
        ? t("psd.toolCallsCount", { n: node.toolCalls.length })
        : label;
    primary = (
      <div className="io-grid">
        {input ? <CodeCard title={t("psd.input")} meta={inputMeta} content={input} /> : null}
        {showInlineReasoning && node.reasoningText ? (
          <CodeCard title={t("psd.reasoning")} meta={label} content={node.reasoningText} message />
        ) : null}
        {output ? (
          <CodeCard
            title={failed && output === node.errorText ? t("psd.error") : t("psd.output")}
            meta={failed && output === node.errorText ? t("psd.failed") : outputMeta}
            content={output}
            message={!node.toolCalls?.length}
          />
        ) : null}
        {failed && node.errorText && output !== node.errorText ? (
          <CodeCard title={t("psd.error")} meta={t("psd.failed")} content={node.errorText} />
        ) : null}
        {kids.length > 0 ? (
          <div className="code-card">
            <div className="code-head">
              {t("psd.childSteps", { n: kids.length })}
              <span>{label}</span>
            </div>
            <div className="round-children-list">
              {kids.map((child) => (
                <button
                  key={child.id}
                  type="button"
                  className="round-child-item"
                  onClick={() => onSelectStep?.(selectionSpanId(child.id))}
                >
                  <span className={`step-type ${child.kind}`}>{nodeKindLabel(child.kind)}</span>
                  <span className="round-child-label">{nodeListTitle(child)}</span>
                  {child.preview && child.preview !== nodeListTitle(child) ? (
                    <span className="round-child-preview">{child.preview}</span>
                  ) : null}
                  {child.status === "Failed" ? (
                    <span className="tag danger" style={{ marginLeft: "auto" }}>
                      {t("psd.failed")}
                    </span>
                  ) : null}
                </button>
              ))}
            </div>
          </div>
        ) : !input && !output && !showInlineReasoning ? (
          <CodeCard title={t("psd.output")} meta={label} content={t("psd.noAssistantText")} message />
        ) : null}
      </div>
    );
  } else {
    primary = (
      <CodeCard title={t("psd.details")} meta={label} content={output || input || node.label} message />
    );
  }

  return (
    <div className="step-evidence">
      <div className="evidence-title">{listTitle}</div>
      {failed || uiPlatformBadge || uiCaptureSourceBadge ? (
        <div className="step-meta-strip">
          {uiPlatformBadge ? (
            <span className="e2e-ui-meta-pill e2e-ui-meta-pill--platform">
              {uiPlatformBadge}
            </span>
          ) : null}
          {uiCaptureSourceBadge ? (
            <span className="e2e-ui-meta-pill e2e-ui-meta-pill--source">
              {uiCaptureSourceBadge}
            </span>
          ) : null}
          {failed ? <span className="tag danger">{t("psd.failed")}</span> : null}
        </div>
      ) : null}
      {uiSemantics?.screenshotUrl ? (
        <UiActionScreenshotCard
          screenshotUrl={uiSemantics.screenshotUrl}
          alt={`Screenshot for ${listTitle}`}
          platformBadge={uiPlatformBadge}
        />
      ) : null}
      {primary}
      {node.kind === "round" && (node.priorHistoryCount ?? 0) > 0 && node.priorHistoryText ? (
        <RawDetails
          title={t("psd.priorContext", { n: node.priorHistoryCount ?? 0 })}
          content={node.priorHistoryText}
        />
      ) : null}
      {node.kind === "round" && node.systemText ? (
        <RawDetails title={t("psd.systemInstructions")} content={node.systemText} />
      ) : null}
      <RawDetails title={t("psd.nodeMetadata")} content={metadataText} />
      <RawDetails title={t("psd.rawSpan")} content={raw} />
    </div>
  );
}

function viewModeLabel(mode: SessionViewMode, t: T): string {
  switch (mode) {
    case "trace":
      return t("psd.mode.trace");
    case "evidence":
      return t("psd.mode.evidence");
    case "e2e":
      return t("psd.mode.e2e");
    case "replay":
      return t("psd.mode.replay");
    case "labels":
      return t("psd.mode.labels");
    default:
      return t("psd.mode.trajectory");
  }
}

export function ProductSessionDetailView({
  session,
  listSummary,
  spans,
  findings,
  selectedFindingId,
  onSelectFinding,
  onFindingUpdated,
  canInvestigate,
  selectedStepId: graphStepId,
  viewMode: viewModeProp = "trajectory",
  config = null,
  workspaceId,
  onSelectStep,
  onViewModeChange,
  onBack,
  onFindingPublished,
}: Props) {
  const t = useT();
  const published = useMemo(
    () => findingsForSession(session.session_id, findings),
    [session.session_id, findings],
  );
  const [search, setSearch] = useState("");
  const [relevantOnly, setRelevantOnly] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const [evaluateOpen, setEvaluateOpen] = useState(false);
  const [authoring, setAuthoring] = useState(false);
  const [inspectorExpanded, setInspectorExpanded] = useState(false);
  const [graphDetailsOpen, setGraphDetailsOpen] = useState(true);
  const [promptCopied, setPromptCopied] = useState(false);
  const copyPromptTimerRef = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(copyPromptTimerRef.current), []);
  const [draftEvidenceIds, setDraftEvidenceIds] = useState<Set<string>>(() => new Set());
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [selectedGraphTraceId, setSelectedGraphTraceId] = useState<string>();
  const [graphFullscreen, setGraphFullscreen] = useState(false);
  const graphFullscreenRef = useRef<HTMLDivElement>(null);
  const graphFullscreenCloseRef = useRef<HTMLButtonElement>(null);
  const previousGraphFocusRef = useRef<HTMLElement | null>(null);
  const selectedStepId = parseSpanNodeId(graphStepId)?.spanId ?? graphStepId;

  const viewMode = viewModeProp;
  const showingFullscreenGraph = graphFullscreen && viewMode === "e2e";
  useEffect(() => {
    setSelectedGraphTraceId(undefined);
    setGraphFullscreen(false);
  }, [viewMode, session.session_id]);

  useEffect(() => {
    if (!graphFullscreen || viewMode !== "e2e") return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    graphFullscreenCloseRef.current?.focus();

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        setGraphFullscreen(false);
        return;
      }
      if (event.key !== "Tab") return;
      const dialog = graphFullscreenRef.current;
      if (!dialog) return;
      const focusable = [...dialog.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )].filter((element) => element.getClientRects().length > 0);
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      previousGraphFocusRef.current?.focus();
    };
  }, [graphFullscreen, viewMode]);
  const [recordingProbe, setRecordingProbe] = useState<"pending" | "yes" | "no">("pending");
  const [showInternalSpans, setShowInternalSpans] = useState(false);
  const [showReplaySpans, setShowReplaySpans] = useState(false);

  useEffect(() => {
    setShowReplaySpans(false);
  }, [session.session_id]);

  useEffect(() => {
    if (!config) {
      setRecordingProbe("no");
      return;
    }
    const ac = new AbortController();
    setRecordingProbe("pending");
    void getSessionRecording(config, session.session_id, ac.signal, 1)
      .then((recording) => {
        if (!ac.signal.aborted) setRecordingProbe(recording.batches.length > 0 ? "yes" : "no");
      })
      .catch(() => {
        if (!ac.signal.aborted) setRecordingProbe("no");
      });
    return () => ac.abort();
  }, [config, session.session_id]);

  useEffect(() => {
    if (viewMode === "replay" && recordingProbe === "no") onViewModeChange("trajectory");
  }, [viewMode, recordingProbe, onViewModeChange]);

  const viewModes = SESSION_VIEW_MODES.filter(
    (mode) => mode !== "trace" && mode !== "evidence" && (mode !== "replay" || recordingProbe === "yes") && (mode !== "labels" || (config && !isDemoMode())),
  );

  const finding =
    published.find((item) => item.id === selectedFindingId) ?? published[0] ?? null;

  // Trajectory / Trace always default to the full tree. "Relevant" is an
  // explicit opt-in toggle (do not auto-enable when a Finding appears).

  const sessionFilter = useMemo(
    () => filterSessionSpansForObservation(session.spans, showReplaySpans),
    [session.spans, showReplaySpans],
  );
  const propFilter = useMemo(
    () =>
      filterSessionSpansForObservation(
        spans as readonly (SpanSummary & Partial<SpanDetail>)[],
        showReplaySpans,
      ),
    [spans, showReplaySpans],
  );
  const coalescedSession = useMemo(
    () => coalesceHttpBodySpans(sessionFilter.isolatedSpans.map(sanitizeObservationSpanDetail)),
    [sessionFilter.isolatedSpans],
  );
  const coalescedProp = useMemo(
    () =>
      coalesceHttpBodySpans(
        propFilter.isolatedSpans.map(sanitizeObservationSpanDetail),
      ),
    [propFilter.isolatedSpans],
  );
  const details = useMemo(() => {
    const map = new Map<string, SpanDetail>(coalescedSession.details);
    for (const [id, d] of coalescedProp.details) {
      map.set(id, d);
    }
    return map;
  }, [coalescedSession.details, coalescedProp.details]);

  const replaySpanCount = useMemo(() => {
    const seen = new Set<string>();
    for (const s of sessionFilter.obsVisibleSpans) {
      if (isArexReplaySpan(s, details.get(s.span_id))) {
        seen.add(`${s.trace_id}:${s.span_id}`);
      }
    }
    for (const s of propFilter.obsVisibleSpans) {
      if (isArexReplaySpan(s as Partial<SpanDetail>, details.get(s.span_id))) {
        seen.add(`${s.trace_id}:${s.span_id}`);
      }
    }
    return seen.size;
  }, [sessionFilter.obsVisibleSpans, propFilter.obsVisibleSpans, details]);

  const normalizedSession = useMemo(
    () => ({ ...session, spans: coalescedSession.spans }),
    [session, coalescedSession.spans],
  );
  const effectiveSpans = coalescedProp.spans;

  const sessionMobileBadges = useMemo(() => {
    const platforms = new Set<"iOS" | "Android">();
    const sources = new Set<"Host Agent" | "OTel SDK">();
    for (const s of normalizedSession.spans) {
      const sem = extractUiActionSemantics(s, details.get(s.span_id));
      if (!sem) continue;
      const pBadge = formatUiPlatformBadge(sem.platform);
      const sBadge = formatUiCaptureSourceBadge(sem.captureSource, sem.platform);
      if (pBadge) platforms.add(pBadge);
      if (sBadge) sources.add(sBadge);
    }
    return {
      platforms: [...platforms],
      sources: [...sources],
    };
  }, [normalizedSession.spans, details]);

  const trajectory = useMemo(
    () =>
      buildSessionTrajectory(coalescedProp.spans, details, {
        includeReplaySpans: showReplaySpans,
      }),
    [coalescedProp.spans, details, showReplaySpans],
  );
  const clock = formatSessionClock(listSummary?.start_time ?? normalizedSession.from);
  const tech = mapSessionTechnical(normalizedSession, listSummary, trajectory);
  const primaryTraceId = normalizedSession.spans[0]?.trace_id ?? null;
  const agentName =
    listSummary?.agent_name?.trim() || finding?.agent || "Unknown agent";

  const evidenceIds = useMemo(() => {
    const fromFinding = new Set<string>();
    if (!finding) return fromFinding;
    if (finding.spanId) fromFinding.add(finding.spanId);
    for (const s of finding.steps) {
      if (s.spanId) fromFinding.add(s.spanId);
    }
    if (authoring) return draftEvidenceIds;
    if (fromFinding.size > 0 || finding.steps.some((s) => s.pivotal || s.harm)) {
      return fromFinding;
    }
    // Fallback only when a Finding has no step/span references at all
    const failed = allEvidenceCandidates(trajectory).filter((n) => n.status === "Failed");
    const tools = allEvidenceCandidates(trajectory).filter(
      (n) => n.kind === "tool" || n.kind === "skill",
    );
    for (const n of [...failed, ...tools.slice(0, 3)]) fromFinding.add(selectionSpanId(n.id));
    return fromFinding;
  }, [authoring, draftEvidenceIds, finding, trajectory]);

  function toggleDraftEvidence(nodeId: string) {
    const span = selectionSpanId(nodeId);
    setDraftEvidenceIds((prev) => {
      const next = new Set(prev);
      if (next.has(span)) next.delete(span);
      else next.add(span);
      return next;
    });
  }

  function toggleExpanded(id: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const listRoots: TrajectoryNode[] = useMemo(() => {
    if (viewMode === "e2e") return [];
    if (viewMode === "trace") return traceTree(trajectory.traceRoots);
    if (viewMode === "evidence") {
      if (!finding) return [];
      return evidenceNodes(trajectory, evidenceIds).flatMap((n) => {
        if (n.kind === "round" && n.children?.length) {
          return n.children.map((c) => ({ ...c, depth: 0, children: undefined }));
        }
        return [{ ...n, depth: 0, children: undefined }];
      });
    }
    return trajectoryForest(trajectory.narrative);
  }, [viewMode, trajectory, finding, evidenceIds]);

  // Trace: start collapsed. Trajectory expansion is forced via effectiveExpanded.
  const defaultExpanded = useMemo(() => new Set<string>(), [viewMode, session.session_id]);
  useEffect(() => {
    setExpanded(defaultExpanded);
  }, [defaultExpanded]);

  const displayRoots = useMemo(() => {
    return filterTrajectoryTree(listRoots, (n) =>
      matchesSessionListFilter(n, {
        // Only apply Relevant when a Finding is present — same gate as the toggle UI.
        relevantOnly: Boolean(relevantOnly && finding),
        evidenceIds,
        search,
      }),
    );
  }, [listRoots, search, relevantOnly, finding, evidenceIds]);

  const effectiveExpanded = useMemo(() => {
    if (viewMode === "trajectory") return collectExpandableIds(displayRoots);
    const out = new Set(expanded);
    const hasTarget = (n: TrajectoryNode): boolean => {
      const span = selectionSpanId(n.id);
      const selfMatch =
        (selectedStepId && (span === selectedStepId || n.id === selectedStepId)) ||
        evidenceIds.has(span);
      let childMatch = false;
      for (const c of n.children ?? []) {
        if (hasTarget(c)) childMatch = true;
      }
      if (childMatch) out.add(n.id);
      return Boolean(selfMatch || childMatch);
    };
    for (const r of displayRoots) hasTarget(r);
    return out;
  }, [viewMode, displayRoots, expanded, selectedStepId, evidenceIds]);

  const visible = useMemo(
    () => flattenVisibleNodes(displayRoots, effectiveExpanded),
    [displayRoots, effectiveExpanded],
  );

  const appliedFindingIdRef = useRef<string | null>(null);
  const traceStepsRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (viewMode === "e2e" || !visible.length) return;
    const findingJustArrived = Boolean(finding && appliedFindingIdRef.current !== finding.id);
    if (findingJustArrived && finding) {
      appliedFindingIdRef.current = finding.id;
      const alreadyOnEvidence =
        selectedStepId && evidenceIds.has(selectionSpanId(selectedStepId));
      if (!alreadyOnEvidence) {
        const evidenceMatches = visible.filter((n) =>
          evidenceIds.has(selectionSpanId(n.id)),
        );
        const primaryMatch =
          (finding.spanId &&
            visible.find(
              (n) =>
                selectionSpanId(n.id) === finding.spanId || n.id === finding.spanId,
            )) ??
          evidenceMatches[evidenceMatches.length - 1] ??
          evidenceMatches[0];
        if (primaryMatch) {
          onSelectStep(selectionSpanId(primaryMatch.id));
          return;
        }
      }
    }

    if (
      selectedStepId &&
      visible.some(
        (n) => selectionSpanId(n.id) === selectedStepId || n.id === selectedStepId,
      )
    ) {
      return;
    }
    const evidenceMatches = visible.filter((n) =>
      evidenceIds.has(selectionSpanId(n.id)),
    );
    const preferred =
      (finding?.spanId &&
        visible.find(
          (n) =>
            selectionSpanId(n.id) === finding.spanId || n.id === finding.spanId,
        )) ??
      evidenceMatches[evidenceMatches.length - 1] ??
      visible.find((n) => n.status === "Failed" && n.kind !== "round") ??
      visible.find((n) => n.kind !== "round" && n.kind !== "turn") ??
      visible[0];
    if (preferred) onSelectStep(selectionSpanId(preferred.id));
  }, [viewMode, visible, selectedStepId, evidenceIds, finding, onSelectStep]);

  useEffect(() => {
    if (!selectedStepId || !traceStepsRef.current) return;
    const id = requestAnimationFrame(() => {
      const el = traceStepsRef.current?.querySelector(".step.selected");
      if (el && typeof (el as HTMLElement).scrollIntoView === "function") {
        (el as HTMLElement).scrollIntoView({ block: "nearest" });
      }
    });
    return () => cancelAnimationFrame(id);
  }, [selectedStepId, visible.length, viewMode]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (viewMode === "e2e") return;
      if (document.querySelector('[aria-modal="true"]')) return;
      if (["INPUT", "TEXTAREA", "SELECT"].includes((e.target as HTMLElement)?.tagName)) return;
      if (e.key.toLowerCase() !== "j" && e.key.toLowerCase() !== "k") return;
      e.preventDefault();
      const dir = e.key.toLowerCase() === "j" ? 1 : -1;
      if (!visible.length) return;
      const at = visible.findIndex(
        (n) => n.id === selectedStepId || selectionSpanId(n.id) === selectedStepId,
      );
      const next = Math.max(0, Math.min(visible.length - 1, (at < 0 ? 0 : at) + dir));
      onSelectStep(selectionSpanId(visible[next]!.id));
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [viewMode, visible, selectedStepId, onSelectStep]);

  const selected =
    (selectedStepId && trajectory.byId.get(selectedStepId)) ||
    (selectedStepId &&
      [...trajectory.byId.values()].find(
        (n) => selectionSpanId(n.id) === selectedStepId,
      )) ||
    visible.find((n) => n.id === selectedStepId || selectionSpanId(n.id) === selectedStepId) ||
    null;

  const e2eSpans = useMemo(() => uniqueSpans(normalizedSession.spans), [normalizedSession.spans]);
  useEffect(() => {
    if (
      selectedGraphTraceId &&
      !normalizedSession.spans.some((s) => s.trace_id === selectedGraphTraceId)
    ) {
      setSelectedGraphTraceId(undefined);
    }
  }, [selectedGraphTraceId, normalizedSession.spans]);
  const selectedE2eSpan = selectedGraphTraceId
    ? undefined
    : resolveSpanSelection(normalizedSession.spans, graphStepId, {
        details,
        includeReplaySpans: showReplaySpans,
      });
  const e2eAt = useMemo(
    () =>
      selectedE2eSpan
        ? e2eSpans.findIndex(
            (s) =>
              s.trace_id === selectedE2eSpan.trace_id &&
              s.span_id === selectedE2eSpan.span_id,
          )
        : -1,
    [e2eSpans, selectedE2eSpan],
  );
  const selectGraphNode = (id: string) => {
    setGraphDetailsOpen(true);
    const traceId = parseTraceNodeId(id);
    if (traceId !== undefined) {
      setSelectedGraphTraceId(traceId);
      return;
    }
    setSelectedGraphTraceId(undefined);
    onSelectStep(id);
  };
  const openGraphFullscreen = () => {
    previousGraphFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    setGraphFullscreen(true);
  };

  const selectedDetail = selected
    ? details.get(selectionSpanId(selected.id)) ??
      effectiveSpans.find((o) => o.span_id === selectionSpanId(selected.id)) ??
      undefined
    : undefined;
  const visibleAt = visible.findIndex(
    (n) => n.id === selected?.id || selectionSpanId(n.id) === selectedStepId,
  );

  const sourceSpan = viewMode === "e2e" ? selectedE2eSpan : selectedDetail;
  const sourceDetail = sourceSpan && details.get(sourceSpan.span_id);
  const agent = listSummary?.agent_name || finding?.agent || "—";
  const metaLine = `${agent} · ${clock.date}${clock.time ? ` · ${clock.time}` : ""} · ${t("psd.llmCalls", { n: trajectory.roundCount })}`;

  function openComposer() {
    if (!selectedStepId) return;
    setDraftEvidenceIds(new Set([selectionSpanId(selectedStepId)]));
    setComposerOpen(true);
  }

  const candidates = useMemo(() => allEvidenceCandidates(trajectory), [trajectory]);
  const demoMode = isDemoMode();
  const policyRuleDisplay = useMemo(
    () => (finding ? cleanPolicyRuleDisplay(finding) : null),
    [finding],
  );
  const findingEvidenceNodes = useMemo(() => {
    if (!finding) return [];
    const seen = new Set<string>();
    const out: TrajectoryNode[] = [];
    for (const n of candidates) {
      const span = selectionSpanId(n.id);
      if (evidenceIds.has(span) && !seen.has(span)) {
        seen.add(span);
        out.push(n);
      }
    }
    return out;
  }, [finding, candidates, evidenceIds]);

  return (
    <section className={`explorer-page${inspectorExpanded ? " explorer-page--expanded" : ""}`}>
      <div className="finding-header">
        <div className="finding-header-line">
          <div className="finding-header-main">
            <div className="finding-title-row">
              <h1>{session.session_id}</h1>
              <div className="finding-status-row">
                <span className="tag neutral">{tech.outcome}</span>
                {sessionMobileBadges.platforms.map((badge) => (
                  <span
                    key={badge}
                    className="e2e-ui-meta-pill e2e-ui-meta-pill--platform"
                  >
                    {badge}
                  </span>
                ))}
                {sessionMobileBadges.sources.map((badge) => (
                  <span
                    key={badge}
                    className="e2e-ui-meta-pill e2e-ui-meta-pill--source"
                  >
                    {badge}
                  </span>
                ))}
                {finding ? (
                  <span className={`tag ${statusClass(finding.status)}`}>
                    {t("psd.findingPrefix", { status: statusLabel(finding.status, t) })}
                  </span>
                ) : null}
              </div>
            </div>
            <p>
              {metaLine}
              {tech.model && tech.model !== "—" ? ` · ${tech.model}` : ""}
              {tech.duration && tech.duration !== "—" ? ` · ${tech.duration}` : ""}
              {tech.tokens && tech.tokens !== "—" ? ` · ${tech.tokens} tokens` : ""}
            </p>
          </div>
          <div className="finding-actions">
            {canInvestigate && !demoMode && sourceSpan && sourceDetail &&
              sourceSpan.trace_id === sourceDetail.trace_id && !isArexReplaySpan(sourceSpan, sourceDetail) && (
                <SessionVariation key={sourceDetail.trace_id + sourceDetail.span_id}
                  workspaceId={workspaceId} span={sourceDetail} />
              )}
            {!demoMode ? (
              <button
                type="button"
                className="btn small"
                onClick={() => setEvaluateOpen(true)}
              >
                {t("psd.evaluatePolicy")}
              </button>
            ) : null}
            <button
              type="button"
              className="btn small"
              onClick={() => {
                const platform: SessionTestPlatform = sessionMobileBadges.platforms.some(
                  (p) => p.toLowerCase() === "ios",
                )
                  ? "ios"
                  : sessionMobileBadges.platforms.some((p) => p.toLowerCase() === "android")
                    ? "android"
                    : "web";
                const traceId = parseTraceNodeId(selectedStepId) ?? selectedGraphTraceId;
                const prompt = buildSessionTestPrompt({
                  sessionId: session.session_id,
                  workspaceId,
                  platform,
                  traceId,
                });
                void (async () => {
                  try {
                    await navigator.clipboard?.writeText(prompt);
                    setPromptCopied(true);
                    clearTimeout(copyPromptTimerRef.current);
                    copyPromptTimerRef.current = setTimeout(() => setPromptCopied(false), 2000);
                  } catch {
                    setPromptCopied(false);
                  }
                })();
              }}
            >
              {promptCopied ? t("psd.copiedTestPrompt") : t("psd.copyTestPrompt")}
            </button>
            <details className="session-technical">
              <summary>{t("psd.sessionDetails")}</summary>
              <div className="technical-grid">
                <div className="technical-cell">
                  <label>{t("psd.model")}</label>
                  <div>{tech.model}</div>
                </div>
                <div className="technical-cell">
                  <label>{t("psd.duration")}</label>
                  <div>{tech.duration}</div>
                </div>
                <div className="technical-cell">
                  <label>{t("psd.tokens")}</label>
                  <div>{tech.tokens}</div>
                </div>
                <div className="technical-cell">
                  <label>{t("psd.source")}</label>
                  <div>{tech.source}</div>
                </div>
                <div className="technical-cell">
                  <label>{t("psd.traceId")}</label>
                  <div>{tech.trace}</div>
                </div>
              </div>
            </details>
            <button type="button" className="btn small" onClick={onBack}>
              {t("ui.back")}
            </button>
          </div>
        </div>
      </div>

      {published.length > 1 ? (
        <div className="finding-picker">
          <span>{t("psd.publishedFindings")}</span>
          <select
            value={finding?.id ?? ""}
            onChange={(e) => {
              onSelectFinding(e.target.value);
            }}
          >
            {published.map((f) => (
              <option key={f.id} value={f.id}>
                {f.title}
              </option>
            ))}
          </select>
        </div>
      ) : null}

      {finding ? (
        <div className="summary-grid finding-summary">
          <div className="summary-cell">
            <div className="label">{t("fnd.colFinding")}</div>
            <h2 className="finding-inline-title">{finding.title}</h2>
            <div className="text">{finding.why || finding.what}</div>
            {findingEvidenceNodes.length > 0 ? (
              <div className="finding-evidence-steps">
                <span className="finding-evidence-label">{t("psd.evidenceSteps")}</span>
                {findingEvidenceNodes.map((n) => {
                  const span = selectionSpanId(n.id);
                  const isCurrent = selectedStepId === span || selectedStepId === n.id;
                  return (
                    <button
                      key={span}
                      type="button"
                      className={`finding-step-chip${isCurrent ? " active" : ""}`}
                      onClick={() => {
                        if (viewMode === "replay") {
                          onViewModeChange("trajectory");
                        }
                        if (viewMode === "e2e") {
                          setGraphDetailsOpen(true);
                        }
                        onSelectStep(span);
                      }}
                    >
                      <span className={`step-type ${n.kind}`}>{nodeKindLabel(n.kind)}</span>
                      <span>{nodeListTitle(n)}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
          <div className="summary-cell">
            <div className="label">
              {t("fnd.colRule")} · <span className="rule-ref-inline">{finding.policy} ({finding.rule})</span>
            </div>
            <div className="text">{policyRuleDisplay?.ruleText || finding.expected}</div>
            {policyRuleDisplay?.citationText ? (
              <div className="rule-citation">{t("pol.citationPrefix", { text: policyRuleDisplay.citationText })}</div>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="summary-grid">
          <div className="summary-cell">
            <div className="label">{t("psd.sessionResult")}</div>
            <div className="text">
              {tech.outcome === "Completed"
                ? t("psd.outcomeCompleted")
                : tech.outcome === "Completed with errors"
                  ? t("psd.outcomeErrors")
                  : tech.outcome}
            </div>
          </div>
          <div className="summary-cell">
            <div className="label">{t("fnd.colFinding")}</div>
            <div className="rule-ref" style={{ color: "var(--success)" }}>
              {t("psd.noPublishedFinding")}
            </div>
            <div className="text">{t("psd.noCustomerFinding")}</div>
          </div>
        </div>
      )}

      <div
        ref={showingFullscreenGraph ? graphFullscreenRef : undefined}
        className={`inspector${viewMode === "e2e" ? " inspector--e2e" : ""}${
          viewMode === "e2e" && !graphDetailsOpen ? " inspector--e2e-full" : ""
        }${viewMode === "replay" || viewMode === "labels" ? " inspector--replay" : ""}${
          showingFullscreenGraph ? " inspector--e2e-fullscreen" : ""
        }`}
        role={showingFullscreenGraph ? "dialog" : undefined}
        aria-modal={showingFullscreenGraph ? true : undefined}
        aria-label={showingFullscreenGraph ? t("psd.fullscreenGraphAria") : undefined}
      >
        <div className="trajectory">
          <div className="pane-head">
            {!showingFullscreenGraph ? (
              <div className="view-mode-switch" role="tablist" aria-label={t("psd.viewModeAria")} onKeyDown={(event) => {
                if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="tab"]'));
                const current = tabs.findIndex((tab) => tab === document.activeElement);
                if (current < 0 || tabs.length === 0) return;
                event.preventDefault();
                const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (current + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
                tabs[next]?.focus();
              }}>
                {viewModes.map((mode) => (
                  <button
                    key={mode}
                    id={`session-view-${mode}`}
                    type="button"
                    role="tab"
                    aria-selected={viewMode === mode}
                    tabIndex={viewMode === mode ? 0 : -1}
                    className={`btn small${viewMode === mode ? " active" : ""}`}
                    onClick={() => onViewModeChange(mode)}
                  >
                    {viewModeLabel(mode, t)}
                  </button>
                ))}
              </div>
            ) : (
              <span className="caps">{viewModeLabel(viewMode, t)}</span>
            )}
            <div className="pane-head-actions">
              <span className="mono pane-count">
                {viewMode === "labels"
                  ? ""
                  : viewMode === "replay"
                  ? t("psd.pageRecording")
                  : viewMode === "e2e"
                  ? t("psd.spansCount", { n: e2eSpans.length })
                  : relevantOnly
                    ? t("psd.relevantCount", { n: visible.length })
                    : t("psl.nodesCount", { n: visible.length })}
              </span>
              {replaySpanCount > 0 && viewMode !== "labels" && viewMode !== "replay" ? (
                <button
                  type="button"
                  className={`btn small trace-replay-toggle${showReplaySpans ? " active" : ""}`}
                  aria-pressed={showReplaySpans}
                  onClick={() => setShowReplaySpans((v) => !v)}
                >
                  {showReplaySpans
                    ? t("psd.hideReplay", { n: replaySpanCount })
                    : t("psd.showReplay", { n: replaySpanCount })}
                </button>
              ) : null}
              {viewMode === "e2e" && !graphDetailsOpen ? (
                <button
                  type="button"
                  className="btn small"
                  onClick={() => setGraphDetailsOpen(true)}
                >
                  {t("psd.showDetails")}
                </button>
              ) : null}
              {!showingFullscreenGraph ? (
                <button
                  type="button"
                  className={`btn small${inspectorExpanded ? " active" : ""}`}
                  onClick={() => setInspectorExpanded((v) => !v)}
                  title={
                    inspectorExpanded
                      ? t("psd.restoreHeaderTitle")
                      : t("psd.expandInspectorTitle")
                  }
                >
                  {inspectorExpanded ? t("psd.exitFullView") : t("psd.fullView")}
                </button>
              ) : null}
            </div>
          </div>
          {config && !demoMode && <div role="tabpanel" aria-labelledby="session-view-labels" hidden={viewMode !== "labels"} className="session-label-tab"><SessionLabels config={config} session={session} selectedSpan={selectedDetail ?? selectedE2eSpan} onSelectStep={(id) => { onSelectStep(id); onViewModeChange("e2e"); }} /></div>}
          {viewMode === "labels" ? null : viewMode === "replay" && recordingProbe === "yes" && config ? (
            <WebReplayPane config={config} session={normalizedSession} />
          ) : viewMode === "e2e" ? (
            <E2eTraceGraph
              spans={coalescedSession.spans}
              details={details}
              selectedId={selectedGraphTraceId ? traceNodeId(selectedGraphTraceId) : graphStepId}
              evidenceIds={evidenceIds}
              primaryViolationId={finding?.spanId}
              layoutHint={`${graphDetailsOpen}:${inspectorExpanded}:${showingFullscreenGraph}:${showReplaySpans ? "replay" : "recorded"}`}
              showInternalSpans={showInternalSpans}
              onToggleInternalSpans={setShowInternalSpans}
              includeReplaySpans={showReplaySpans}
              onToggleReplaySpans={setShowReplaySpans}
              onSelect={selectGraphNode}
              onOpenFullscreen={showingFullscreenGraph ? undefined : openGraphFullscreen}
            />
          ) : (
          <>
          <div className="step-toolbar">
            <input
              className="step-search"
              placeholder={t("psd.searchModePh", { mode: viewModeLabel(viewMode, t) })}
              aria-label={t("psd.searchModePh", { mode: viewModeLabel(viewMode, t) })}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {finding && viewMode !== "evidence" ? (
              <div
                className="step-scope-switch"
                role="group"
                aria-label={t("psd.scopeAria")}
              >
                <button
                  type="button"
                  className={`btn small${!relevantOnly ? " active" : ""}`}
                  aria-pressed={!relevantOnly}
                  onClick={() => setRelevantOnly(false)}
                >
                  {t("ui.all")}
                </button>
                <button
                  type="button"
                  className={`btn small${relevantOnly ? " active" : ""}`}
                  aria-pressed={relevantOnly}
                  onClick={() => setRelevantOnly(true)}
                  title={t("psd.relevantTitle")}
                >
                  {t("psd.relevant")}
                </button>
              </div>
            ) : null}
          </div>
          <div className="trace-steps" ref={traceStepsRef}>
            {viewMode === "evidence" && !finding ? (
              <div className="empty-state">
                <b>{t("psd.noPublishedFinding")}</b>
                <span>{t("psd.evidenceEmptySub")}</span>
              </div>
            ) : visible.length === 0 ? (
              listRoots.length === 0 && replaySpanCount > 0 && !showReplaySpans ? (
                <div className="empty-state trace-replay-empty" role="status">
                  <b>{t("psd.replayHiddenTitle")}</b>
                  <span>
                    {t("psd.replayHiddenSub", { n: replaySpanCount })}
                  </span>
                  <button
                    type="button"
                    className="btn small btn--primary"
                    onClick={() => setShowReplaySpans(true)}
                  >
                    {t("psd.showReplaySpans")}
                  </button>
                </div>
              ) : (
                <div className="empty-state">
                  <b>{listRoots.length === 0 ? t("psd.noNodesYet") : t("psd.noMatchingNodes")}</b>
                  <span>
                    {listRoots.length === 0
                      ? t("psd.noNodesSub")
                      : relevantOnly
                        ? t("psd.noRelevantSub")
                        : t("psd.changeSearchSub")}
                  </span>
                </div>
              )
            ) : (
              (() => {
                const renderRow = (n: TrajectoryNode) => {
                  const span = selectionSpanId(n.id);
                  const selected =
                    selectedStepId === span || selectedStepId === n.id;
                  const hasChildren = Boolean(n.children?.length);
                  const isOpen = effectiveExpanded.has(n.id);
                  const summary = nodeChildSummary(n);
                  const rawTitle = nodeListTitle(n);
                  const title =
                    n.kind === "round"
                      ? [
                          n.model || t("psd.modelStep"),
                          summary && !isOpen ? summary : null,
                          n.duration,
                          n.tokens ? `${n.tokens} tok` : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")
                      : rawTitle;
                  const isGroup = n.kind === "round" || n.kind === "turn";
                  const depth = n.depth ?? 0;
                  const isEvidence = evidenceIds.has(span) && Boolean(finding) && !authoring;
                  const isPrimaryHarm = Boolean(finding?.spanId && finding.spanId === span);
                  return (
                    <div
                      key={n.id}
                      className={`step traj-node traj-node--${n.kind} ${
                        n.kind === "tool" || n.kind === "skill" ? "tool" : ""
                      } ${isGroup ? "traj-group" : ""} ${
                        depth > 0 ? "traj-child" : ""
                      } ${
                        isEvidence ? "pivotal" : ""
                      } ${n.status === "Failed" || isPrimaryHarm ? "harm" : ""} ${
                        selected ? "selected" : ""
                      }${authoring ? " authoring" : ""}`}
                      role="link"
                      tabIndex={0}
                      onClick={() => onSelectStep(span)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onSelectStep(span);
                        }
                      }}
                    >
                      {hasChildren && viewMode !== "trajectory" ? (
                        <button
                          type="button"
                          className={`traj-chevron${isOpen ? " open" : ""}`}
                          aria-label={isOpen ? t("psd.collapse") : t("psd.expand")}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleExpanded(n.id);
                          }}
                        >
                          ›
                        </button>
                      ) : null}
                      <div className="traj-node-body">
                        <div className="step-top">
                          <span className={`step-type ${n.kind}`}>{nodeKindLabel(n.kind)}</span>
                          <span className="step-text">{title}</span>
                          {isEvidence ? (
                            <span
                              className={`tag ${isPrimaryHarm ? "danger" : "warning"} evidence-tag`}
                              style={{ marginLeft: "auto" }}
                            >
                              {isPrimaryHarm ? t("psd.violation") : t("psd.evidence")}
                            </span>
                          ) : null}
                          {n.status === "Failed" ? (
                            <span
                              className="tag danger"
                              style={{ marginLeft: isEvidence ? 4 : "auto" }}
                            >
                              {t("psd.failed")}
                            </span>
                          ) : null}
                        </div>
                        {n.kind !== "round" && (summary || n.duration || n.tokens || n.model) ? (
                          <div className="traj-node-meta">
                            {[
                              summary && !isOpen ? summary : null,
                              n.duration,
                              n.tokens,
                              n.model,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </div>
                        ) : null}
                      </div>
                      {authoring ? (
                        <button
                          type="button"
                          className={`evidence-pick${draftEvidenceIds.has(span) ? " selected" : ""}`}
                          aria-label={
                            draftEvidenceIds.has(span) ? t("fcm.removeEvidenceAria") : t("psd.addEvidenceAria")
                          }
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleDraftEvidence(n.id);
                          }}
                        >
                          {draftEvidenceIds.has(span) ? "−" : "+"}
                        </button>
                      ) : null}
                    </div>
                  );
                };

                const subtreeFailed = (n: TrajectoryNode): boolean =>
                  n.status === "Failed";

                const renderTree = (nodes: TrajectoryNode[]): ReactNode =>
                  nodes.map((n) => {
                    const showKids =
                      Boolean(n.children?.length) && effectiveExpanded.has(n.id);
                    if (showKids && n.children?.length) {
                      return (
                        <div
                          key={`nest-${n.id}`}
                          className={`traj-nest${subtreeFailed(n) ? " has-fail" : ""}`}
                        >
                          <div className="traj-nest-head">{renderRow(n)}</div>
                          <div className="traj-nest-children">{renderTree(n.children)}</div>
                        </div>
                      );
                    }
                    return renderRow(n);
                  });

                return renderTree(displayRoots);
              })()
            )}
          </div>
          </>
          )}
        </div>

        {viewMode === "labels" || viewMode === "replay" || (viewMode === "e2e" && !graphDetailsOpen) ? null : (
        <div className="evidence">
          <div className="pane-head">
            <span className="caps">{t("psd.details")}</span>
            <span className="mono">
              {viewMode === "e2e"
                ? selectedE2eSpan?.span_type || (selectedStepId === USER_ID ? "user" : "")
                : selected
                  ? nodeKindLabel(selected.kind).toLowerCase()
                  : ""}
            </span>
            {selected && !demoMode ? (
              <button
                type="button"
                className="btn small internal-action"
                onClick={openComposer}
                disabled={composerOpen}
              >
                {t("fcm.createTitle")}
              </button>
            ) : null}
            <div className="step-nav">
              {viewMode === "e2e" ? (
                <>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={t("psd.prevSpan")}
                    disabled={e2eAt <= 0}
                    onClick={() => {
                      if (e2eAt > 0) onSelectStep(e2eSpans[e2eAt - 1]!.span_id);
                    }}
                  >
                    ←
                  </button>
                  <span>
                    {e2eAt >= 0 && e2eSpans.length
                      ? t("psd.indexOf", { i: e2eAt + 1, n: e2eSpans.length })
                      : "—"}
                  </span>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={t("psd.nextSpan")}
                    disabled={e2eAt < 0 || e2eAt >= e2eSpans.length - 1}
                    onClick={() => {
                      if (e2eAt >= 0 && e2eAt < e2eSpans.length - 1) {
                        onSelectStep(e2eSpans[e2eAt + 1]!.span_id);
                      }
                    }}
                  >
                    →
                  </button>
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => setGraphDetailsOpen(false)}
                    title={t("psd.hideDetailsTitle")}
                  >
                    {t("psd.hide")}
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={t("psd.prevNode")}
                    disabled={visibleAt <= 0}
                    onClick={() => {
                      if (visibleAt > 0) onSelectStep(selectionSpanId(visible[visibleAt - 1]!.id));
                    }}
                  >
                    ←
                  </button>
                  <span>
                    {selected && visible.length
                      ? t("psd.indexOf", { i: Math.max(1, visibleAt + 1), n: visible.length })
                      : "—"}
                  </span>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={t("psd.nextNode")}
                    disabled={visibleAt < 0 || visibleAt >= visible.length - 1}
                    onClick={() => {
                      if (visibleAt >= 0 && visibleAt < visible.length - 1) {
                        onSelectStep(selectionSpanId(visible[visibleAt + 1]!.id));
                      }
                    }}
                  >
                    →
                  </button>
                </>
              )}
            </div>
            {showingFullscreenGraph ? (
              <button
                ref={graphFullscreenCloseRef}
                type="button"
                className="icon-btn e2e-fullscreen-close"
                aria-label={t("psd.closeFullscreen")}
                title={t("psd.closeFullscreen")}
                onClick={() => setGraphFullscreen(false)}
              >
                ×
              </button>
            ) : null}
          </div>
          <div className="evidence-body">
            {viewMode === "e2e" ? (
              selectedStepId === USER_ID || selectedGraphTraceId || selectedE2eSpan ? (
                <E2eSpanDetails
                  span={selectedE2eSpan}
                  traceId={selectedGraphTraceId}
                  traceIds={selectedStepId === USER_ID && !selectedGraphTraceId ? [...new Set(normalizedSession.spans.map((span) => span.trace_id))] : undefined}
                  sessionSpans={normalizedSession.spans}
                  details={details}
                  children={selectedGraphTraceId
                    ? childSpans(normalizedSession.spans, undefined, selectedGraphTraceId, { showInternalSpans, includeReplaySpans: showReplaySpans, details })
                    : selectedE2eSpan
                      ? childSpans(normalizedSession.spans, { traceId: selectedE2eSpan.trace_id, spanId: selectedE2eSpan.span_id }, undefined, { showInternalSpans, includeReplaySpans: showReplaySpans, details })
                      : []}
                  onSelect={selectGraphNode}
                />
              ) : (
                <div className="empty-state">
                  <b>{t("psd.noSpanSelected")}</b>
                  <span>{t("psd.chooseSpan")}</span>
                </div>
              )
            ) : selected ? (
              <NodeEvidence node={selected} detail={selectedDetail} onSelectStep={onSelectStep} />
            ) : (
              <div className="empty-state">
                <b>{t("psd.noNodeSelected")}</b>
                <span>{t("psd.chooseNode", { mode: viewModeLabel(viewMode, t).toLowerCase() })}</span>
              </div>
            )}
          </div>
        </div>
        )}
      </div>

      {finding ? <FindingReview key={finding.id} finding={finding} onUpdated={onFindingUpdated} /> : null}

      <FindingComposerDrawer
        open={composerOpen}
        workspaceId={workspaceId}
        sessionId={session.session_id}
        traceId={primaryTraceId}
        agentName={agentName}
        nodes={candidates}
        selectedStepId={selectedStepId ?? null}
        evidenceStepIds={draftEvidenceIds}
        onToggleEvidence={toggleDraftEvidence}
        onClose={() => setComposerOpen(false)}
        onPublished={(item) => {
          onFindingPublished(item);
          onSelectFinding(item.id);
        }}
        onAuthoringChange={setAuthoring}
      />

      <SessionEvaluateModal
        open={evaluateOpen}
        workspaceId={workspaceId}
        sessionId={session.session_id}
        agentName={agentName}
        onClose={() => setEvaluateOpen(false)}
        onFindingCreated={(item) => {
          onFindingPublished(item);
          onSelectFinding(item.id);
        }}
      />
    </section>
  );
}
