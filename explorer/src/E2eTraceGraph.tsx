import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Background,
  BaseEdge,
  Controls,
  Handle,
  Panel,
  Position,
  ReactFlow,
  getSmoothStepPath,
  useReactFlow,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import dagre from "@dagrejs/dagre";
import "@xyflow/react/dist/style.css";

import type { SpanDetail } from "./api";
import { useT, type TKey } from "./i18n";
import { RichPayloadView } from "./RichPayloadView";
import { resolveTraceEffectiveParents } from "./spUnifiedTrace";
import {
  allCollapsedIds,
  buildE2eForest,
  httpFields,
  initialCollapsedIds,
  resolveSpanSelection,
  shownChildCounts,
  spanNodeId,
  toSpanDetail,
  traceNodeId,
  visibleSpanIds,
  type E2eForest,
  type E2eGraphNode,
  type E2eSpanInput,
} from "./e2eForest";
import {
  describePayloadFieldStatus,
  HTTP_BODY_ALIASES,
  HTTP_REQUEST_HEADERS_KEY,
  HTTP_RESPONSE_HEADERS_KEY,
  normalizeSpanPayloads,
  sanitizeObservationSpanDetail,
} from "./payloadNormalizer";
import {
  coalesceHttpBodySpans,
  computeSessionPromptDeltas,
  effectiveSpanType,
  extractUiActionSemantics,
  formatCanonicalMessages,
  formatCanonicalPart,
  formatHttpSpanDisplayTitle,
  formatStructuredValue,
  formatUiCaptureSourceBadge,
  formatUiPlatformBadge,
  nearestAgentAncestor,
  normalizeSpanPayload,
  parseJsonAttr,
  resolveComponentIdentity,
  resolveSpanIdentities,
  stripSpJsonPrefix,
} from "./spanSemantics";
import "./e2e-graph.css";

export const USER_ID = "user_0";

export function UiActionScreenshotCard({
  screenshotUrl,
  alt,
  platformBadge,
}: {
  screenshotUrl: string;
  alt: string;
  platformBadge?: string | null;
}) {
  const t = useT();
  return (
    <div className="code-card">
      <div className="code-head">
        {t("e2e.screenshot")}
        <span>{platformBadge ?? "UI"}</span>
      </div>
      <div className="ui-action-screenshot-wrap">
        <img
          className="ui-action-screenshot"
          src={screenshotUrl}
          alt={alt}
          loading="lazy"
        />
      </div>
    </div>
  );
}
const NODE_WIDTH = 252;
const NODE_HEIGHT = 86;

type ServiceTone = "indigo" | "plum" | "emerald" | "teal" | "amber" | "sky" | "violet" | "slate";

type ServiceColorMode = "off" | "tint" | "stripe" | "both";

const SERVICE_COLOR_MODES: readonly { id: ServiceColorMode; labelKey: TKey }[] = [
  { id: "off", labelKey: "e2e.colorOff" },
  { id: "tint", labelKey: "e2e.colorTint" },
  { id: "stripe", labelKey: "e2e.colorStripe" },
  { id: "both", labelKey: "e2e.colorBoth" },
];

const SERVICE_TONES: readonly ServiceTone[] = [
  "teal",
  "indigo",
  "emerald",
  "sky",
  "plum",
  "violet",
  "amber",
  "slate",
];

function serviceTone(serviceName: string | undefined): ServiceTone {
  if (!serviceName || serviceName === "unknown-service") return "slate";
  const lower = serviceName.toLowerCase();
  if (lower.includes("web") || lower.includes("browser") || lower.includes("frontend")) {
    return "indigo";
  }
  if (
    lower.includes("app") ||
    lower.includes("agent") ||
    lower.includes("opencode") ||
    lower === "pi"
  ) {
    return "plum";
  }
  if (lower.includes("ota") || lower.includes("api") || lower.includes("backend")) {
    return "emerald";
  }
  let hash = 0;
  for (let i = 0; i < lower.length; i += 1) {
    hash = (hash * 31 + lower.charCodeAt(i)) >>> 0;
  }
  return SERVICE_TONES[hash % SERVICE_TONES.length] ?? "slate";
}

export type E2eNodeData = {
  kind: "session" | "trace" | "span";
  traceId?: string;
  spanId?: string;
  title: string;
  subtitle: string;
  kindLabel?: string;
  isTurn?: boolean;
  serviceBadge?: string;
  serviceName?: string;
  serviceBadges?: string[];
  uiPlatformBadge?: "iOS" | "Android";
  uiCaptureSourceBadge?: "Host Agent" | "OTel SDK";
  evidenceBadge?: "Violation" | "Evidence";
  error: boolean;
  selected: boolean;
  user: boolean;
  childCount: number;
  collapsed: boolean;
  onToggle?: () => void;
};

export function E2eNodeCard({
  data,
  includeHandles = false,
}: {
  data: E2eNodeData;
  includeHandles?: boolean;
}) {
  const t = useT();
  const className = [
    "e2e-node",
    data.user ? "e2e-node--user" : "",
    data.error || data.evidenceBadge === "Violation" ? "e2e-node--error" : "",
    data.evidenceBadge === "Evidence" ? "e2e-node--evidence" : "",
    data.selected ? "e2e-node--selected" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const kindSlug = data.kindLabel
    ? data.kindLabel.toLowerCase().replace(/\s+/g, "-")
    : "";

  const nodeServiceName =
    data.serviceName && data.serviceName !== "unknown-service"
      ? data.serviceName
      : data.serviceBadges?.length === 1
        ? data.serviceBadges[0]
        : undefined;

  return (
    <div
      className={className}
      data-node-kind={data.kind}
      data-trace-id={data.traceId}
      data-span-id={data.spanId}
      data-node-service-tone={nodeServiceName ? serviceTone(nodeServiceName) : undefined}
    >
      {includeHandles ? <Handle type="target" position={Position.Left} /> : null}
      <div className="e2e-node__head">
        {data.kindLabel ? (
          <span
            className={`e2e-node__kind e2e-node__kind--${kindSlug}`}
            data-node-kind={data.isTurn ? "turn" : undefined}
          >
            {data.kindLabel}
          </span>
        ) : null}
        <span className="e2e-node__badges">
          {data.uiPlatformBadge ? (
            <span className="e2e-ui-meta-pill e2e-ui-meta-pill--platform">
              {data.uiPlatformBadge}
            </span>
          ) : null}
          {data.uiCaptureSourceBadge ? (
            <span className="e2e-ui-meta-pill e2e-ui-meta-pill--source">
              {data.uiCaptureSourceBadge}
            </span>
          ) : null}
          {data.evidenceBadge ? (
            <span
              className={`tag ${
                data.evidenceBadge === "Violation" ? "danger" : "warning"
              } e2e-node__badge`}
            >
              {data.evidenceBadge === "Violation" ? t("psd.violation") : t("psd.evidence")}
            </span>
          ) : data.error ? (
            <span className="tag danger e2e-node__badge">{t("psd.failed")}</span>
          ) : null}
        </span>
      </div>
      <div className="e2e-node__title" title={data.title}>
        {data.title}
      </div>
      {data.subtitle ? (
        <div className="e2e-node__sub" title={data.subtitle}>
          {data.subtitle}
        </div>
      ) : null}
      {data.serviceBadge ? (
        <div className="e2e-node__services">
          <span
            className="e2e-service-pill"
            data-service-tone={serviceTone(data.serviceName)}
            title={data.serviceBadge}
          >
            {data.serviceBadge}
          </span>
        </div>
      ) : data.serviceBadges && data.serviceBadges.length > 0 ? (
        <div className="e2e-node__services">
          {data.serviceBadges.slice(0, 3).map((svc) => (
            <span
              key={svc}
              className="e2e-service-pill"
              data-service-tone={serviceTone(svc)}
              title={svc}
            >
              {svc}
            </span>
          ))}
        </div>
      ) : null}
      {data.childCount > 0 ? (
        <>
          {includeHandles ? (
            <Handle type="source" position={Position.Right} className="e2e-connector__anchor" />
          ) : null}
          <button
            type="button"
            className={`e2e-connector nodrag nopan${data.collapsed ? " e2e-connector--closed" : ""}`}
            aria-expanded={!data.collapsed}
            aria-label={
              data.collapsed
                ? `Show ${data.childCount} hidden spans`
                : "Collapse child spans"
            }
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              data.onToggle?.();
            }}
          >
            {data.collapsed ? `+${data.childCount}` : "−"}
          </button>
        </>
      ) : includeHandles ? (
        <Handle type="source" position={Position.Right} />
      ) : null}
    </div>
  );
}

function E2eNode({ data }: NodeProps<Node<E2eNodeData>>) {
  return <E2eNodeCard data={data} includeHandles />;
}

export function E2eEdge({
  sourceX,
  sourceY,
  sourcePosition,
  targetX,
  targetY,
  targetPosition,
  markerEnd,
  style,
}: EdgeProps) {
  // Keep horizontal SVG paths slightly non-degenerate so browsers do not cull zero-height boxes on zoom/resize.
  const safeTargetY = Math.abs(targetY - sourceY) < 0.5 ? sourceY + 0.05 : targetY;
  const [path] = getSmoothStepPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY: safeTargetY,
    targetPosition,
  });
  return <BaseEdge path={path} markerEnd={markerEnd} style={style} />;
}

const nodeTypes = { e2e: E2eNode };
const edgeTypes = { e2e: E2eEdge };

function place(node: { x: number; y: number }): { x: number; y: number } {
  return {
    x: node.x - NODE_WIDTH / 2,
    y: node.y - NODE_HEIGHT / 2,
  };
}

function compareGraphNodesChronologically(a: E2eGraphNode, b: E2eGraphNode): number {
  const ta = a.startTimeMs ?? Number.POSITIVE_INFINITY;
  const tb = b.startTimeMs ?? Number.POSITIVE_INFINITY;
  if (ta !== tb) return ta - tb;
  const sa = a.startTimeRaw ?? "";
  const sb = b.startTimeRaw ?? "";
  if (sa !== sb) return sa < sb ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function orderedVisibleForest(
  forest: E2eForest,
  visible: ReadonlySet<string>,
): { orderedNodes: E2eGraphNode[]; orderedEdges: Array<[string, string]> } {
  const nodeById = new Map<string, E2eGraphNode>();
  const childrenByParent = new Map<string, E2eGraphNode[]>();

  for (const node of forest.nodes) {
    if (!visible.has(node.id)) continue;
    nodeById.set(node.id, node);
    const parent = node.parentId ?? USER_ID;
    const list = childrenByParent.get(parent) ?? [];
    list.push(node);
    childrenByParent.set(parent, list);
  }

  for (const kids of childrenByParent.values()) {
    kids.sort(compareGraphNodesChronologically);
  }

  const orderedNodes: E2eGraphNode[] = [];
  const orderedEdges: Array<[string, string]> = [];
  const visited = new Set<string>();

  const visit = (node: E2eGraphNode, parentId: string): void => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    orderedNodes.push(node);
    orderedEdges.push([parentId, node.id]);
    const kids = childrenByParent.get(node.id) ?? [];
    for (const child of kids) {
      visit(child, node.id);
    }
  };

  for (const rootId of forest.roots) {
    const rootNode = nodeById.get(rootId);
    if (rootNode) {
      visit(rootNode, USER_ID);
    }
  }

  return { orderedNodes, orderedEdges };
}

export function layoutE2eGraph(
  forest: E2eForest,
  visible: ReadonlySet<string>,
  counts: ReadonlyMap<string, number>,
  collapsed: ReadonlySet<string>,
  selectedId: string | undefined,
  evidenceIds: ReadonlySet<string> | undefined,
  primaryViolationId: string | undefined,
  onToggle: (id: string) => void,
): { nodes: Node<E2eNodeData>[]; edges: Edge[] } {
  const { orderedNodes, orderedEdges } = orderedVisibleForest(forest, visible);

  const graph = new dagre.graphlib.Graph();
  graph.setDefaultEdgeLabel(() => ({}));
  graph.setGraph({ rankdir: "LR", nodesep: 22, ranksep: 64 });
  graph.setNode(USER_ID, { width: NODE_WIDTH, height: NODE_HEIGHT });

  // Dagre LR assigns smaller y coordinates to nodes/edges inserted last within a rank.
  for (const node of [...orderedNodes].reverse()) {
    graph.setNode(node.id, { width: NODE_WIDTH, height: NODE_HEIGHT });
  }
  for (const [source, target] of [...orderedEdges].reverse()) {
    graph.setEdge(source, target);
  }
  dagre.layout(graph);

  const nodes: Node<E2eNodeData>[] = [
    {
      id: USER_ID,
      type: "e2e",
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
      position: place(graph.node(USER_ID)),
      ariaLabel: "Session",
      data: {
        kind: "session",
        title: "Session",
        subtitle: `${forest.roots.length} ${forest.roots.length === 1 ? "trace" : "traces"}`,
        kindLabel: "Session",
        error: false,
        selected: selectedId === USER_ID,
        user: true,
        childCount: counts.get(USER_ID) ?? 0,
        collapsed: collapsed.has(USER_ID),
        onToggle: () => onToggle(USER_ID),
      },
    },
    ...orderedNodes.map((node) => {
      const rawSpanId = node.kind === "span" ? node.spanId : node.id;
      const isViolation = Boolean(
        primaryViolationId &&
          (node.id === primaryViolationId || rawSpanId === primaryViolationId),
      );
      const isEvidence = Boolean(
        !isViolation &&
          (evidenceIds?.has(node.id) || evidenceIds?.has(rawSpanId)),
      );
      const evidenceBadge: E2eNodeData["evidenceBadge"] = isViolation
        ? "Violation"
        : isEvidence
          ? "Evidence"
          : undefined;
      const uiPlatformBadge = formatUiPlatformBadge(node.identity?.uiPlatform);
      const uiCaptureSourceBadge = formatUiCaptureSourceBadge(
        node.identity?.uiCaptureSource,
        node.identity?.uiPlatform,
      );
      return {
        id: node.id,
        type: "e2e" as const,
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
        position: place(graph.node(node.id)),
        ariaLabel:
          node.kind === "trace"
            ? `Trace ${node.traceId}`
            : `${node.title}, trace ${node.traceId}, span ${node.spanId}`,
        data: {
          kind: node.kind,
          traceId: node.traceId,
          spanId: node.kind === "span" ? node.spanId : undefined,
          title: node.title,
          subtitle: node.subtitle,
          kindLabel: node.kindLabel,
          isTurn: node.isTurn,
          serviceBadge:
            node.identity && node.identity.serviceName !== "unknown-service"
              ? node.identity.displayBadge
              : node.identity?.peerTarget
                ? node.identity.displayBadge
                : undefined,
          serviceName: node.identity?.serviceName,
          serviceBadges: node.serviceBadges,
          ...(uiPlatformBadge ? { uiPlatformBadge } : {}),
          ...(uiCaptureSourceBadge ? { uiCaptureSourceBadge } : {}),
          evidenceBadge,
          error: node.error,
          selected: node.id === selectedId || rawSpanId === selectedId,
          user: false,
          childCount: counts.get(node.id) ?? 0,
          collapsed: collapsed.has(node.id),
          onToggle: () => onToggle(node.id),
        },
      };
    }),
  ];

  const edges: Edge[] = orderedEdges.map(([source, target]) => edge(source, target));
  return { nodes, edges };
}

function FitVisible({ layoutKey }: { layoutKey: string }) {
  const { fitView } = useReactFlow();
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      void fitView({ padding: 0.1 });
    });
    const timer = setTimeout(() => {
      void fitView({ padding: 0.1 });
    }, 120);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [layoutKey, fitView]);
  return null;
}

function edge(source: string, target: string): Edge {
  return {
    id: `${source}->${target}`,
    source,
    target,
    type: "e2e",
  };
}

function expandAncestors(
  forest: E2eForest,
  baseCollapsed: ReadonlySet<string>,
  targetIds: Iterable<string>,
): Set<string> {
  const next = new Set(baseCollapsed);
  next.delete(USER_ID);
  const nodeById = new Map(forest.nodes.map((n) => [n.id, n]));
  const nodeByRawSpan = new Map(
    forest.nodes
      .filter((n): n is Extract<E2eGraphNode, { kind: "span" }> => n.kind === "span")
      .map((n) => [n.spanId, n]),
  );
  for (const id of targetIds) {
    const targetNode = nodeById.get(id) ?? nodeByRawSpan.get(id);
    if (!targetNode) continue;
    if (targetNode.kindLabel !== "HTTP") {
      next.delete(targetNode.id);
    }
    let cur = targetNode.parentId;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      next.delete(cur);
      cur = nodeById.get(cur)?.parentId;
    }
  }
  return next;
}

export function E2eTraceGraph({
  spans,
  details,
  selectedId,
  evidenceIds,
  primaryViolationId,
  layoutHint,
  showInternalSpans: controlledShowInternal,
  onToggleInternalSpans,
  includeReplaySpans = false,
  onToggleReplaySpans,
  onSelect,
  onOpenFullscreen,
}: {
  spans: E2eSpanInput[];
  details?: Map<string, SpanDetail>;
  selectedId?: string;
  evidenceIds?: ReadonlySet<string>;
  primaryViolationId?: string;
  layoutHint?: string;
  showInternalSpans?: boolean;
  onToggleInternalSpans?: (next: boolean) => void;
  includeReplaySpans?: boolean;
  onToggleReplaySpans?: (next: boolean) => void;
  onSelect: (spanId: string) => void;
  onOpenFullscreen?: () => void;
}) {
  const t = useT();
  const [uncontrolledShowInternal, setUncontrolledShowInternal] = useState(false);
  const [serviceColorMode, setServiceColorMode] = useState<ServiceColorMode>("tint");
  const effectiveShowInternal = controlledShowInternal ?? uncontrolledShowInternal;

  const handleToggleInternal = useCallback(() => {
    const next = !effectiveShowInternal;
    if (onToggleInternalSpans) {
      onToggleInternalSpans(next);
    } else {
      setUncontrolledShowInternal(next);
    }
  }, [effectiveShowInternal, onToggleInternalSpans]);

  const forest = useMemo(
    () =>
      buildE2eForest(spans, {
        showInternalSpans: effectiveShowInternal,
        includeReplaySpans,
        details,
      }),
    [spans, effectiveShowInternal, includeReplaySpans, details],
  );

  const spanKey = `${includeReplaySpans ? "replay" : "recorded"}:${spans.map((span) => spanNodeId(span.trace_id, span.span_id)).join("\n")}`;
  const selectedSpan = resolveSpanSelection(spans, selectedId, {
    details,
    includeReplaySpans,
  });
  const selectedNodeId = selectedSpan
    ? spanNodeId(selectedSpan.trace_id, selectedSpan.span_id)
    : selectedId;

  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [appliedKey, setAppliedKey] = useState("");
  let shownCollapsed = collapsed;
  if (appliedKey !== spanKey) {
    const base = initialCollapsedIds(forest, USER_ID);
    const focusIds = new Set<string>();
    if (selectedId && selectedId !== USER_ID) focusIds.add(selectedId);
    for (const id of evidenceIds ?? []) focusIds.add(id);
    if (primaryViolationId) focusIds.add(primaryViolationId);
    shownCollapsed = expandAncestors(forest, base, focusIds);
    setAppliedKey(spanKey);
    setCollapsed(shownCollapsed);
  }

  useEffect(() => {
    if (!selectedId || selectedId === USER_ID) return;
    setCollapsed((current) => expandAncestors(forest, current, [selectedId]));
  }, [forest, selectedId]);

  useEffect(() => {
    if (!evidenceIds || evidenceIds.size === 0) return;
    setCollapsed((current) => expandAncestors(forest, current, evidenceIds));
  }, [forest, evidenceIds]);

  const counts = useMemo(() => shownChildCounts(forest, USER_ID), [forest]);
  const visible = useMemo(
    () => visibleSpanIds(forest, shownCollapsed, USER_ID),
    [forest, shownCollapsed],
  );

  const toggle = useCallback((id: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const { nodes, edges } = useMemo(
    () =>
      layoutE2eGraph(
        forest,
        visible,
        counts,
        shownCollapsed,
        selectedNodeId,
        evidenceIds,
        primaryViolationId,
        toggle,
      ),
    [
      forest,
      visible,
      counts,
      shownCollapsed,
      selectedNodeId,
      evidenceIds,
      primaryViolationId,
      toggle,
    ],
  );

  const layoutKey = `${layoutHint || ""}:${effectiveShowInternal ? "raw" : "folded"}:${[...visible].sort().join("\n")}`;
  const [moved, setMoved] = useState<Record<string, { x: number; y: number }>>({});
  const [movedKey, setMovedKey] = useState("");
  if (movedKey !== layoutKey) {
    setMovedKey(layoutKey);
    setMoved({});
  }
  const placedNodes = nodes.map((node) => {
    const position = movedKey === layoutKey ? moved[node.id] : undefined;
    return position ? { ...node, position } : node;
  });

  if (spans.length === 0) {
    return (
      <div className="empty-state">
        <b>{t("e2e.noSpansTitle")}</b>
        <span>{t("e2e.noSpansSub")}</span>
      </div>
    );
  }

  const hiddenReplayCount = forest.hiddenReplayCount ?? 0;
  if (forest.nodes.length === 0 && hiddenReplayCount > 0) {
    return (
      <div className="empty-state trace-replay-empty" role="status">
        <b>{t("psd.replayHiddenTitle")}</b>
        <span>
          {hiddenReplayCount === 1
            ? t("e2e.replayHiddenOne", { n: hiddenReplayCount })
            : t("e2e.replayHiddenMany", { n: hiddenReplayCount })}
        </span>
        {onToggleReplaySpans ? (
          <button
            type="button"
            className="btn btn--sm btn--primary"
            onClick={() => onToggleReplaySpans(true)}
          >
            {t("psd.showReplaySpans")}
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="e2e-graph" data-service-color-mode={serviceColorMode}>
      <ReactFlow
        nodes={placedNodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        fitView
        minZoom={0.2}
        nodesConnectable={false}
        elementsSelectable
        onNodesChange={(changes) => {
          setMoved((current) => {
            const next = { ...current };
            let dirty = false;
            for (const change of changes) {
              if (change.type === "position" && change.position) {
                next[change.id] = change.position;
                dirty = true;
              }
            }
            return dirty ? next : current;
          });
        }}
        onNodeClick={(_, node) => {
          onSelect(node.id);
        }}
        proOptions={{ hideAttribution: true }}
      >
        <FitVisible layoutKey={layoutKey} />
        <Background />
        <Controls showInteractive={false} />
        {onOpenFullscreen ? (
          <Panel position="top-left">
            <button
              type="button"
              className="e2e-fullscreen-button"
              aria-label={t("e2e.openFullScreenAria")}
              title={t("e2e.openFullScreenAria")}
              onClick={onOpenFullscreen}
            >
              <span aria-hidden="true">⛶</span>
              <span>{t("e2e.fullScreen")}</span>
            </button>
          </Panel>
        ) : null}
        <Panel position="top-right">
          <div className="e2e-toolbar">
            <div className="e2e-color-mode" role="group" aria-label={t("e2e.colorModeAria")}>
              {SERVICE_COLOR_MODES.map((mode) => (
                <button
                  key={mode.id}
                  type="button"
                  className={`e2e-color-mode__btn${serviceColorMode === mode.id ? " e2e-color-mode__btn--active" : ""}`}
                  aria-pressed={serviceColorMode === mode.id}
                  onClick={() => setServiceColorMode(mode.id)}
                >
                  {t(mode.labelKey)}
                </button>
              ))}
            </div>
            <button
              type="button"
              className={`e2e-fold${effectiveShowInternal ? " e2e-fold--active" : ""}`}
              aria-pressed={effectiveShowInternal}
              aria-label={t("e2e.showInternal")}
              onClick={handleToggleInternal}
            >
              <span>{t("e2e.showInternal")}</span>
              {forest.foldedInternalCount > 0 ? (
                <span className="e2e-fold__count" aria-hidden="true">
                  {forest.foldedInternalCount}
                </span>
              ) : null}
            </button>
            {shownCollapsed.size > 0 ? (
              <button
                type="button"
                className="e2e-fold"
                onClick={() => setCollapsed(new Set())}
              >
                {t("trc.expandAll")}
              </button>
            ) : (
              <button
                type="button"
                className="e2e-fold"
                onClick={() => setCollapsed(allCollapsedIds(forest, USER_ID))}
              >
                {t("trc.collapseAll")}
              </button>
            )}
          </div>
        </Panel>
      </ReactFlow>
    </div>
  );
}

function formatStart(value: string | null | undefined): string {
  if (!value) return "No timestamp";
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return value;
  const date = new Date(parsed);
  const clock = date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  return `${clock}.${String(date.getMilliseconds()).padStart(3, "0")}`;
}

function formatDurationMs(span: E2eSpanInput): string {
  if (!span.start_time || !span.end_time) return "—";
  const ms = Date.parse(span.end_time) - Date.parse(span.start_time);
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function formatNormalizedHeadersMap(headersMap: Record<string, string>): string {
  const entries = Object.entries(headersMap);
  if (entries.length === 0) return "";
  return entries.map(([k, v]) => `${k}: ${v}`).join("\n");
}

const OPAQUE_PAYLOAD_ATTR_KEYS = new Set<string>([
  ...HTTP_BODY_ALIASES.request,
  ...HTTP_BODY_ALIASES.response,
  HTTP_REQUEST_HEADERS_KEY,
  HTTP_RESPONSE_HEADERS_KEY,
  "db.query.text",
  "db.statement",
  "rpc.request.body",
  "rpc.response.body",
  "messaging.message.body",
]);

function cleanAttributesForRawDisplay(
  attrs: Record<string, string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(attrs).sort()) {
    const rawVal = attrs[key] ?? "";
    if (OPAQUE_PAYLOAD_ATTR_KEYS.has(key)) {
      out[key] = rawVal;
      continue;
    }
    const stripped = stripSpJsonPrefix(rawVal);
    const parsed = parseJsonAttr(stripped);
    out[key] = parsed !== null ? parsed : stripped;
  }
  return out;
}

function childDisplayTitle(child: E2eSpanInput): string {
  const detail = toSpanDetail(child);
  const identity = resolveComponentIdentity(detail, detail);
  const eff = effectiveSpanType(detail, detail);
  const http = httpFields(detail);
  if (eff === "ui_action" || identity.domain === "ui" || identity.domain === "http" || http.method || http.path) {
    return formatHttpSpanDisplayTitle(detail, detail);
  }
  if (eff === "tool") {
    const norm = normalizeSpanPayload(detail, detail);
    return (
      norm.toolName ||
      detail.attributes["gen_ai.tool.name"] ||
      detail.attributes["sp.tool.name"] ||
      detail.name.replace(/^execute_tool\s+/i, "") ||
      detail.name
    );
  }
  if (eff === "generation") {
    const model =
      detail.attributes["gen_ai.request.model"] ||
      detail.attributes["gen_ai.response.model"] ||
      detail.model_name ||
      "";
    return model
      ? `LLM call · ${model}`
      : detail.name === "opencode.generation" || detail.name === "pi.generation"
        ? "LLM call"
        : detail.name;
  }
  if (eff === "agent") {
    return detail.name === "opencode.turn" || detail.name === "pi.turn"
      ? "Agent Turn"
      : detail.name;
  }
  return detail.name || detail.span_id;
}

export function E2eSpanDetails({
  span,
  traceId,
  traceIds,
  children,
  sessionSpans,
  details,
  onSelect,
}: {
  span?: E2eSpanInput;
  traceId?: string;
  traceIds?: string[];
  children: E2eSpanInput[];
  sessionSpans?: E2eSpanInput[];
  details?: Map<string, SpanDetail>;
  onSelect: (spanId: string) => void;
}) {
  const t = useT();
  const context = useMemo(() => {
    if (!span) return null;

    const pool = sessionSpans && sessionSpans.length > 0 ? sessionSpans : [span];
    const poolByTrace = new Map<string, SpanDetail[]>();
    for (const item of pool) {
      const list = poolByTrace.get(item.trace_id) ?? [];
      list.push(toSpanDetail(item, details?.get(item.span_id)));
      poolByTrace.set(item.trace_id, list);
    }

    const coalescedAll: SpanDetail[] = [];
    for (const [tId, list] of poolByTrace.entries()) {
      const coalesced = coalesceHttpBodySpans(list, details);
      for (const s of coalesced.spans) {
        const merged = coalesced.details.get(s.span_id) ?? s;
        coalescedAll.push({ ...merged, trace_id: tId });
      }
    }

    const stitchedAll: SpanDetail[] = [];
    const stitchedDetailsById = new Map<string, SpanDetail>();
    const coalescedByTrace = new Map<string, SpanDetail[]>();
    for (const s of coalescedAll) {
      const list = coalescedByTrace.get(s.trace_id) ?? [];
      list.push(s);
      coalescedByTrace.set(s.trace_id, list);
    }

    const parentByKey = new Map<string, string | undefined>();
    for (const [tId, peers] of coalescedByTrace.entries()) {
      const resolved = resolveTraceEffectiveParents(peers, {
        getId: (s) => s.span_id,
        getParentId: (s) => s.parent_span_id,
        getAttributes: (s) => s.attributes,
        compareChronologically: (a, b) => {
          const dt = Date.parse(a.start_time) - Date.parse(b.start_time);
          if (Number.isFinite(dt) && dt !== 0) return dt;
          return a.span_id.localeCompare(b.span_id);
        },
      });
      for (const peer of peers) {
        const nextParent = resolved.get(peer.span_id)?.parentId ?? null;
        parentByKey.set(`${tId}:${peer.span_id}`, nextParent ?? undefined);
        const stitchedPeer =
          nextParent !== (peer.parent_span_id ?? null)
            ? { ...peer, parent_span_id: nextParent }
            : peer;
        stitchedAll.push(stitchedPeer);
        if (tId === span.trace_id || !stitchedDetailsById.has(peer.span_id)) {
          stitchedDetailsById.set(peer.span_id, stitchedPeer);
        }
      }
    }

    const detail =
      coalescedAll.find(
        (s) => s.trace_id === span.trace_id && s.span_id === span.span_id,
      ) ?? toSpanDetail(span, details?.get(span.span_id));

    const tracePeers = coalescedByTrace.get(detail.trace_id) ?? [];
    const traceIdentities = resolveSpanIdentities(tracePeers, undefined, parentByKey);
    const identity =
      traceIdentities.get(`${detail.trace_id}:${detail.span_id}`) ??
      resolveComponentIdentity(detail, detail);

    const effType = effectiveSpanType(detail, detail);
    const stitchedPeers = stitchedAll.filter((s) => s.trace_id === detail.trace_id);
    const traceMap = new Map(stitchedPeers.map((s) => [s.span_id, s]));
    const detailForLineage = traceMap.get(detail.span_id) ?? detail;
    const parentTurn = nearestAgentAncestor(detailForLineage, traceMap, traceMap);
    const parentTurnDetail = parentTurn ? traceMap.get(parentTurn.span_id) : undefined;

    let isFirstGenerationInTurn = false;
    if (effType === "generation" && parentTurn) {
      const siblingGens = stitchedPeers
        .filter((s) => {
          if (effectiveSpanType(s, s) !== "generation") return false;
          const owner = nearestAgentAncestor(s, traceMap, traceMap);
          return owner?.span_id === parentTurn.span_id;
        })
        .sort((a, b) => Date.parse(a.start_time) - Date.parse(b.start_time));
      isFirstGenerationInTurn = siblingGens[0]?.span_id === detail.span_id;
    }

    const norm = normalizeSpanPayload(detail, detail, {
      parentTurnSpan: parentTurn ?? undefined,
      parentTurnDetail,
      isFirstGenerationInTurn,
    });

    const sessionDeltas =
      stitchedAll.length > 1
        ? computeSessionPromptDeltas(stitchedAll, stitchedDetailsById)
        : null;
    const promptDelta = sessionDeltas?.get(detail.span_id) ?? norm.promptDelta;

    return {
      detail,
      identity,
      effType,
      norm,
      promptDelta,
    };
  }, [span, sessionSpans, details]);

  if (!span || !context) {
    return (
      <div className="step-evidence">
        <div className="evidence-title">
          {traceId ? `${t("e2e.trace")} ${traceId}` : t("e2e.session")}
        </div>
        <div className="step-meta-strip">
          {traceId ? t("e2e.trace") : t("e2e.userSession")}
        </div>
        <section className="e2e-children" aria-label={traceIds ? t("e2e.traces") : t("e2e.children", { n: children.length })}>
          <div className="caps">{traceIds ? t("e2e.traces") : t("e2e.children", { n: children.length })}</div>
          {traceIds ? (
            <ol>
              {traceIds.map((id) => (
                <li key={id}>
                  <button
                    type="button"
                    className="e2e-child"
                    onClick={() => onSelect(traceNodeId(id))}
                  >
                    {t("e2e.trace")} {id}
                  </button>
                </li>
              ))}
            </ol>
          ) : children.length === 0 ? (
            <p className="e2e-children__empty">{t("e2e.noChildren")}</p>
          ) : (
            <ol>
              {children.map((child) => (
                <li key={spanNodeId(child.trace_id, child.span_id)}>
                  <button
                    type="button"
                    className="e2e-child"
                    onClick={() => onSelect(spanNodeId(child.trace_id, child.span_id))}
                  >
                    <span className="e2e-child__name">{childDisplayTitle(child)}</span>
                    <span className="e2e-child__meta">{formatStart(child.start_time)}</span>
                  </button>
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>
    );
  }

  const { detail, identity, effType, norm, promptDelta } = context;
  const http = httpFields(detail);
  const payloads = http.payloads ?? normalizeSpanPayloads(detail);
  const isUiSpan = effType === "ui_action" || identity.domain === "ui";
  const isHttpSpan =
    !isUiSpan &&
    (identity.domain === "http" ||
      Boolean(
        http.method ||
          http.path ||
          http.statusCode != null ||
          http.requestBody !== undefined ||
          http.responseBody !== undefined ||
          http.requestHeaders !== undefined ||
          http.responseHeaders !== undefined,
      ));

  const hasError =
    http.error ||
    (detail.status_code ?? "").toUpperCase() === "ERROR" ||
    Boolean(norm.errorText);

  const modelName =
    detail.attributes["gen_ai.request.model"] ||
    detail.attributes["gen_ai.response.model"] ||
    detail.model_name ||
    detail.attributes["model_name"] ||
    "";

  const displayName =
    isHttpSpan || isUiSpan
      ? formatHttpSpanDisplayTitle(detail, detail)
      : effType === "tool"
        ? norm.toolName ||
          detail.attributes["gen_ai.tool.name"] ||
          detail.attributes["sp.tool.name"] ||
          detail.name.replace(/^execute_tool\s+/i, "") ||
          detail.name
        : effType === "generation"
          ? modelName
            ? `LLM call · ${modelName}`
            : detail.name === "opencode.generation" || detail.name === "pi.generation"
              ? "LLM call"
              : detail.name || "LLM call"
          : effType === "agent"
            ? detail.name === "opencode.turn" || detail.name === "pi.turn"
              ? "Agent Turn"
              : detail.name
            : detail.name || detail.span_id;

  const statusText = hasError
    ? [
        http.statusCode != null ? `HTTP ${http.statusCode}` : "ERROR",
        detail.status_message || "",
      ]
        .filter(Boolean)
        .join(" · ")
    : http.statusCode != null
      ? `OK · HTTP ${http.statusCode}`
      : detail.status_code && detail.status_code !== "UNSET"
        ? detail.status_code
        : "OK";

  const uiStartPath = detail.attributes["sp.ui.action.start_path"]?.trim();
  const uiEndPath = detail.attributes["sp.ui.action.end_path"]?.trim();
  const uiActionPath =
    uiStartPath && uiEndPath && uiStartPath !== uiEndPath
      ? `${uiStartPath} -> ${uiEndPath}`
      : uiEndPath || uiStartPath || "";

  const primaryTarget =
    http.url ||
    modelName ||
    identity.peerTarget ||
    http.path ||
    uiActionPath ||
    "—";
  const nameRouteMatch = detail.name.match(
    /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+)$/i,
  );
  const nameRouteCandidate =
    nameRouteMatch?.[1] && /[*:{]/.test(nameRouteMatch[1])
      ? nameRouteMatch[1]
      : undefined;
  const maskedRoute =
    detail.attributes["http.route"]?.trim() || nameRouteCandidate;
  const displayPathPart = displayName.replace(
    /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+/i,
    "",
  );
  const showMaskedRoute =
    Boolean(maskedRoute) &&
    maskedRoute !== primaryTarget &&
    maskedRoute !== displayPathPart;

  const requestHeaders =
    payloads.http.requestHeaders.status === "present"
      ? formatNormalizedHeadersMap(payloads.http.requestHeadersMap)
      : "";
  const responseHeaders =
    payloads.http.responseHeaders.status === "present"
      ? formatNormalizedHeadersMap(payloads.http.responseHeadersMap)
      : "";

  const requestFallbackSummary = [
    [http.method, http.url || http.path].filter(Boolean).join(" "),
    requestHeaders,
  ]
    .filter(Boolean)
    .join("\n");

  const responseFallbackSummary = [
    http.statusCode != null ? `HTTP ${http.statusCode}` : "",
    responseHeaders,
  ]
    .filter(Boolean)
    .join("\n");

  const addedMessages =
    promptDelta.added.length > 0 ? promptDelta.added : norm.inputMessages;
  const priorCount = promptDelta.priorHistoryCount;
  const priorMessages =
    priorCount > 0 && norm.inputMessages.length > addedMessages.length
      ? norm.inputMessages.slice(0, norm.inputMessages.length - addedMessages.length)
      : [];

  let normalizedInputText = "";
  if (effType === "generation" || effType === "agent") {
    if (addedMessages.length > 0) {
      normalizedInputText = formatCanonicalMessages(addedMessages);
    } else if (norm.rawInput !== null && norm.rawInput !== undefined) {
      normalizedInputText = formatStructuredValue(norm.rawInput);
    }
  } else if (effType === "tool" || effType === "retriever") {
    if (norm.toolInput !== null && norm.toolInput !== undefined) {
      normalizedInputText = formatStructuredValue(norm.toolInput);
    } else if (norm.rawInput !== null && norm.rawInput !== undefined) {
      normalizedInputText = formatStructuredValue(norm.rawInput);
    }
  } else if (effType === "ui_action" && norm.rawInput !== null && norm.rawInput !== undefined) {
    normalizedInputText = formatStructuredValue(norm.rawInput);
  } else if (norm.inputMessages.length > 0) {
    normalizedInputText = formatCanonicalMessages(norm.inputMessages);
  } else if (norm.rawInput !== null && norm.rawInput !== undefined) {
    normalizedInputText = formatStructuredValue(norm.rawInput);
  }

  let normalizedOutputText = "";
  if (effType === "generation" || effType === "agent") {
    if (norm.outputMessages.length > 0) {
      normalizedOutputText = formatCanonicalMessages(norm.outputMessages);
    } else if (norm.toolCalls.length > 0) {
      normalizedOutputText = norm.toolCalls
        .map((tc) =>
          formatCanonicalPart({
            type: "tool_call",
            id: tc.id,
            name: tc.name,
            arguments: tc.arguments,
          }),
        )
        .join("\n\n");
    } else if (norm.rawOutput !== null && norm.rawOutput !== undefined) {
      normalizedOutputText = formatStructuredValue(norm.rawOutput);
    }
  } else if (effType === "tool") {
    if (norm.toolOutput !== null && norm.toolOutput !== undefined) {
      normalizedOutputText = formatStructuredValue(norm.toolOutput);
    } else if (norm.rawOutput !== null && norm.rawOutput !== undefined) {
      normalizedOutputText = formatStructuredValue(norm.rawOutput);
    }
  } else if (effType === "retriever") {
    if (norm.retrievedDocuments.length > 0) {
      normalizedOutputText = norm.retrievedDocuments
        .map((doc, idx) => {
          const head = [
            doc.id ? `#${doc.id}` : `Document ${idx + 1}`,
            doc.score !== undefined ? `score=${doc.score}` : "",
          ]
            .filter(Boolean)
            .join(" ");
          return `[${head}]\n${doc.content}`;
        })
        .join("\n\n");
    } else if (norm.rawOutput !== null && norm.rawOutput !== undefined) {
      normalizedOutputText = formatStructuredValue(norm.rawOutput);
    }
  } else if (norm.outputMessages.length > 0) {
    normalizedOutputText = formatCanonicalMessages(norm.outputMessages);
  } else if (norm.rawOutput !== null && norm.rawOutput !== undefined) {
    normalizedOutputText = formatStructuredValue(norm.rawOutput);
  }

  const errorDisplay =
    norm.errorText || (hasError ? detail.status_message || "" : "");

  const systemInstructionsText =
    norm.systemInstructions.length > 0
      ? norm.systemInstructions.map(formatCanonicalPart).join("\n\n")
      : "";

  const sanitizedDetail = sanitizeObservationSpanDetail(detail);
  const cleanedAttrs = cleanAttributesForRawDisplay(sanitizedDetail.attributes);
  const cleanedResAttrs = sanitizedDetail.resource_attributes
    ? cleanAttributesForRawDisplay(sanitizedDetail.resource_attributes)
    : null;
  const uiSemantics =
    effType === "ui_action" ? extractUiActionSemantics(detail, detail) : null;
  const uiPlatformBadge = formatUiPlatformBadge(identity.uiPlatform);
  const uiCaptureSourceBadge = formatUiCaptureSourceBadge(
    identity.uiCaptureSource,
    identity.uiPlatform,
  );

  return (
    <div className="step-evidence">
      <div className="evidence-title">{displayName}</div>
      <div className="step-meta-strip">
        <span
          className="e2e-service-pill"
          data-service-tone={serviceTone(identity.serviceName)}
        >
          {identity.displayBadge}
        </span>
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
        <span>
          {identity.domain} · {identity.spanKind}
        </span>
        {hasError ? <span className="tag danger">{t("psd.failed")}</span> : null}
      </div>

      <div className="e2e-meta-grid" aria-label={t("e2e.spanMetaAria")}>
        <div className="e2e-meta-item">
          <span className="e2e-meta-label">{t("trc.service")}</span>
          <span className="e2e-meta-value">{identity.serviceName}</span>
        </div>
        <div className="e2e-meta-item">
          <span className="e2e-meta-label">{t("e2e.domainKind")}</span>
          <span className="e2e-meta-value">
            {identity.domain} · {identity.spanKind}
          </span>
        </div>
        <div className="e2e-meta-item">
          <span className="e2e-meta-label">{t("psd.duration")}</span>
          <span className="e2e-meta-value">{formatDurationMs(detail)}</span>
        </div>
        <div className="e2e-meta-item">
          <span className="e2e-meta-label">{t("trc.status")}</span>
          <span className="e2e-meta-value">{statusText}</span>
        </div>
        <div className="e2e-meta-item e2e-meta-item--wide">
          <span className="e2e-meta-label">{t("e2e.targetModel")}</span>
          <span className="e2e-meta-value">{primaryTarget}</span>
          {showMaskedRoute && maskedRoute ? (
            <span className="e2e-meta-sub">{t("e2e.routeTemplate", { route: maskedRoute })}</span>
          ) : null}
        </div>
      </div>

      {uiSemantics?.screenshotUrl ? (
        <UiActionScreenshotCard
          screenshotUrl={uiSemantics.screenshotUrl}
          alt={`Screenshot for ${displayName}`}
          platformBadge={uiPlatformBadge}
        />
      ) : null}

      {isHttpSpan ? (
        <div className="io-grid">
          <div className="code-card">
            <div className="code-head">
              {t("trc.request")}
              {http.method ? <span>{http.method}</span> : null}
            </div>
            <div className="code">
              <RichPayloadView
                content={
                  http.requestBody !== undefined
                    ? http.requestBody
                    : describePayloadFieldStatus(payloads.http.requestBody, "Request body") ??
                      (requestFallbackSummary || t("trc.noReqBody"))
                }
              />
            </div>
          </div>
          <div className="code-card">
            <div className="code-head">
              {t("trc.response")}
              {http.statusCode != null ? <span>{http.statusCode}</span> : null}
            </div>
            <div className="code">
              <RichPayloadView
                content={
                  http.responseBody !== undefined
                    ? http.responseBody
                    : describePayloadFieldStatus(payloads.http.responseBody, "Response body") ??
                      (responseFallbackSummary || t("trc.noRespBody"))
                }
              />
            </div>
          </div>
          {http.requestHeaders !== undefined ||
          describePayloadFieldStatus(payloads.http.requestHeaders, "Request headers") ? (
            <div className="code-card">
              <div className="code-head">
                Request Headers
                <span>http.request.headers</span>
              </div>
              <div className="code">
                <RichPayloadView
                  content={
                    http.requestHeaders !== undefined
                      ? http.requestHeaders
                      : describePayloadFieldStatus(
                          payloads.http.requestHeaders,
                          "Request headers",
                        ) ?? ""
                  }
                />
              </div>
            </div>
          ) : null}
          {http.responseHeaders !== undefined ||
          describePayloadFieldStatus(payloads.http.responseHeaders, "Response headers") ? (
            <div className="code-card">
              <div className="code-head">
                Response Headers
                <span>http.response.headers</span>
              </div>
              <div className="code">
                <RichPayloadView
                  content={
                    http.responseHeaders !== undefined
                      ? http.responseHeaders
                      : describePayloadFieldStatus(
                          payloads.http.responseHeaders,
                          "Response headers",
                        ) ?? ""
                  }
                />
              </div>
            </div>
          ) : null}
          {errorDisplay ? (
            <div className="code-card">
              <div className="code-head">
                {t("psd.error")}
                <span>{detail.status_code || "ERROR"}</span>
              </div>
              <div className="code">
                <RichPayloadView content={errorDisplay} />
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="io-grid">
          {normalizedInputText ? (
            <div className="code-card">
              <div className="code-head">
                {t("psd.input")}
                <span>
                  {priorCount > 0
                    ? t("e2e.priorContextShort", { n: priorCount })
                    : effType}
                </span>
              </div>
              <div className="code">
                <RichPayloadView content={normalizedInputText} />
              </div>
            </div>
          ) : null}
          {norm.reasoningText ? (
            <div className="code-card">
              <div className="code-head">
                {t("psd.reasoning")}
                <span>{t("e2e.thought")}</span>
              </div>
              <div className="code">
                <RichPayloadView content={norm.reasoningText} />
              </div>
            </div>
          ) : null}
          {normalizedOutputText ? (
            <div className="code-card">
              <div className="code-head">
                {t("psd.output")}
                <span>
                  {norm.toolCalls.length > 0
                    ? norm.toolCalls.length === 1
                      ? t("e2e.toolCallSingle", { n: 1 })
                      : t("e2e.toolCallPlural", { n: norm.toolCalls.length })
                    : statusText}
                </span>
              </div>
              <div className="code">
                <RichPayloadView content={normalizedOutputText} />
              </div>
            </div>
          ) : null}
          {errorDisplay ? (
            <div className="code-card">
              <div className="code-head">
                {t("psd.error")}
                <span>{detail.status_code || "ERROR"}</span>
              </div>
              <div className="code">
                <RichPayloadView content={errorDisplay} />
              </div>
            </div>
          ) : null}
          {!normalizedInputText &&
          !norm.reasoningText &&
          !normalizedOutputText &&
          !errorDisplay ? (
            <div className="code-card">
              <div className="code-head">
                {t("e2e.spanSummary")}
                <span>{effType}</span>
              </div>
              <div className="message-content">
                {t("e2e.selectChildHint")}
              </div>
            </div>
          ) : null}
        </div>
      )}

      {systemInstructionsText ? (
        <details className="e2e-context-drawer">
          <summary className="e2e-context-summary">{t("psd.systemInstructions")}</summary>
          <div className="e2e-context-body">
            <RichPayloadView content={systemInstructionsText} />
          </div>
        </details>
      ) : null}

      {priorMessages.length > 0 ? (
        <details className="e2e-context-drawer">
          <summary className="e2e-context-summary">
            {t("e2e.priorConv", { n: priorMessages.length })}
          </summary>
          <div className="e2e-context-body">
            <RichPayloadView content={formatCanonicalMessages(priorMessages)} />
          </div>
        </details>
      ) : null}

      <section className="e2e-children" aria-label={t("e2e.children", { n: children.length })}>
        <div className="caps">{t("e2e.children", { n: children.length })}</div>
        {children.length === 0 ? (
          <p className="e2e-children__empty">{t("e2e.noChildren")}</p>
        ) : (
          <ol>
            {children.map((child) => {
              const cHttp = httpFields(child);
              const meta = [
                effectiveSpanType(toSpanDetail(child), toSpanDetail(child)),
                cHttp.statusCode != null ? `HTTP ${cHttp.statusCode}` : "",
                formatStart(child.start_time),
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <li key={spanNodeId(child.trace_id, child.span_id)}>
                  <button
                    type="button"
                    className="e2e-child"
                    onClick={() => onSelect(spanNodeId(child.trace_id, child.span_id))}
                  >
                    <span className="e2e-child__name">{childDisplayTitle(child)}</span>
                    {meta ? <span className="e2e-child__meta">{meta}</span> : null}
                  </button>
                </li>
              );
            })}
          </ol>
        )}
      </section>

      <details className="e2e-raw-drawer">
        <summary className="e2e-raw-summary">{t("psd.rawSpan")}</summary>
        <div className="e2e-raw-body">
          <div className="e2e-raw-section">
            <div className="e2e-raw-heading">{t("e2e.identity")}</div>
            <pre className="e2e-raw-pre">
              {JSON.stringify(
                {
                  span_id: detail.span_id,
                  parent_span_id: detail.parent_span_id ?? null,
                  trace_id: detail.trace_id,
                  service_name: detail.service_name ?? identity.serviceName,
                  span_kind: detail.span_kind ?? identity.spanKind,
                },
                null,
                2,
              )}
            </pre>
          </div>
          {cleanedResAttrs && Object.keys(cleanedResAttrs).length > 0 ? (
            <div className="e2e-raw-section">
              <div className="e2e-raw-heading">{t("e2e.resourceAttrs")}</div>
              <pre className="e2e-raw-pre">
                {JSON.stringify(cleanedResAttrs, null, 2)}
              </pre>
            </div>
          ) : null}
          <div className="e2e-raw-section">
            <div className="e2e-raw-heading">
              {t("e2e.attributes", { n: Object.keys(cleanedAttrs).length })}
            </div>
            <pre className="e2e-raw-pre">
              {JSON.stringify(cleanedAttrs, null, 2)}
            </pre>
          </div>
          <div className="e2e-raw-section">
            <div className="e2e-raw-heading">
              {t("trc.events", { n: sanitizedDetail.events.length })}
            </div>
            <pre className="e2e-raw-pre">
              {JSON.stringify(
                sanitizedDetail.events.map((ev) => ({
                  name: ev.name,
                  timestamp: ev.timestamp ?? ev.time ?? null,
                  attributes: ev.attributes ?? {},
                })),
                null,
                2,
              )}
            </pre>
          </div>
        </div>
      </details>
    </div>
  );
}
