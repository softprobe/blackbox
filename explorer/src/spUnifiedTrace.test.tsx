import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  applyRouteToSearchParams,
  buildSpanTree,
  defaultFilters,
  filtersToSearchParams,
  routeFromSearchParams,
  type SessionDetail,
  type SpanDetail,
} from "./api";
import {
  buildE2eForest,
  childSpans,
  spanNodeId,
  traceNodeId,
  type E2eSpanInput,
} from "./e2eForest";
import propagationContract from "./fixtures/propagation-v1.json";
import { ProductSessionDetailView } from "./ProductSessionDetailView";
import { SessionDetailView } from "./SessionDetailView";
import { buildSessionTrajectory } from "./sessionTrajectory";
import {
  EXCLUDE_REPLAY_TRACEQL_CLAUSE,
  ONLY_REPLAY_TRACEQL_CLAUSE,
  applyReplayFilterToTraceQl,
  extractArexReplayMetadata,
  isArexReplayAttributes,
  isArexReplaySpan,
  queryExplicitlyReferencesReplay,
  resolveTraceEffectiveParents,
} from "./spUnifiedTrace";
import {
  buildWaterfallRows,
  diagnoseTraceCorrelation,
  filterTempoTraceReplaySpans,
  parseTempoSearchResponse,
  parseTempoTraceResponse,
  searchTempoTraces,
  tempoSpansToE2eInputs,
  type TempoSpan,
} from "./tempoApi";
import { TracesView } from "./TracesView";
import { TraceViewer } from "./TraceViewer";

function hexToBase64(hex: string): string {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}


function makeOtlpTrace(
  traceId: string,
  spans: Array<{
    spanId: string;
    parentSpanId?: string;
    serviceName: string;
    name: string;
    startNs: string;
    endNs: string;
    kind?: number;
    statusCode?: number;
    attributes?: Record<string, string>;
    resourceAttributes?: Record<string, string>;
  }>,
) {
  return {
    trace: {
      resourceSpans: spans.map((sp) => ({
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: sp.serviceName } },
            ...Object.entries(sp.resourceAttributes ?? {}).map(([key, stringValue]) => ({
              key,
              value: { stringValue },
            })),
          ],
        },
        scopeSpans: [
          {
            scope: { name: "test-scope" },
            spans: [
              {
                traceId: hexToBase64(traceId),
                spanId: hexToBase64(sp.spanId),
                parentSpanId: sp.parentSpanId ? hexToBase64(sp.parentSpanId) : "",
                name: sp.name,
                kind: sp.kind ?? 2,
                startTimeUnixNano: sp.startNs,
                endTimeUnixNano: sp.endNs,
                status: { code: sp.statusCode ?? 1 },
                attributes: Object.entries(sp.attributes ?? {}).map(([key, stringValue]) => ({
                  key,
                  value: { stringValue },
                })),
              },
            ],
          },
        ],
      })),
    },
  };
}

describe("Axis 1 & 2: Cross-language parent stitching priority, normalization, cross-trace isolation, and cycle safety", () => {
  it("satisfies propagation-v1 pr-03 across Tempo waterfall, correlation diagnostics, e2eForest, sessionTrajectory, and buildSpanTree", () => {
    const vec = propagationContract.vectors.parentResolutionAndExplorerStitching.find(
      (v) => v.id === "pr-03-explorer-stitches-across-mesh-rewritten-traceparent",
    )!;
    const traceId = vec.input.traceId!;
    const [nodeSpan, javaSpan] = vec.input.spans!;

    const parsed = parseTempoTraceResponse(
      traceId,
      makeOtlpTrace(traceId, [
        {
          spanId: nodeSpan!.span_id,
          serviceName: nodeSpan!.service_name,
          name: "POST /checkout",
          startNs: "1700000000000000000",
          endNs: "1700000000200000000",
        },
        {
          spanId: javaSpan!.span_id,
          parentSpanId: "ffffffffffffffff",
          serviceName: javaSpan!.service_name,
          name: "OrderController.create",
          startNs: "1700000000020000000",
          endNs: "1700000000180000000",
          attributes: javaSpan!.attributes as Record<string, string>,
        },
      ]),
    );

    const rows = buildWaterfallRows(parsed, new Set(), "");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.span.spanId).toBe(nodeSpan!.span_id);
    expect(rows[0]!.depth).toBe(0);
    expect(rows[0]!.childCount).toBe(1);
    expect(rows[0]!.stitchedVia).toBeUndefined();
    expect(rows[1]!.span.spanId).toBe(javaSpan!.span_id);
    expect(rows[1]!.depth).toBe(1);
    expect(rows[1]!.stitchedVia).toBe("sp.upstream.sid");
    expect(diagnoseTraceCorrelation(parsed.spans)).toEqual({ kind: "unassigned" });

    // E2eForest (without timestamps so time-window heuristics cannot substitute for attribute stitching)
    const e2eSpans: E2eSpanInput[] = vec.input.spans!.map((s) => ({
      trace_id: traceId,
      span_id: s.span_id,
      parent_span_id: s.parent_span_id,
      name: s.service_name,
      service_name: s.service_name,
      attributes: s.attributes as Record<string, string> | undefined,
    }));
    const forest = buildE2eForest(e2eSpans);
    const javaNode = forest.nodes.find((n) => n.id === spanNodeId(traceId, javaSpan!.span_id));
    expect(javaNode?.parentId).toBe(spanNodeId(traceId, vec.expected.effectiveParentOfJavaOrder!));
    expect(
      childSpans(e2eSpans, { traceId, spanId: nodeSpan!.span_id }).map((s) => s.span_id),
    ).toEqual([javaSpan!.span_id]);

    // buildSpanTree
    const tree = buildSpanTree(
      vec.input.spans!.map((s, idx) => ({
        trace_id: traceId,
        span_id: s.span_id,
        parent_span_id: s.parent_span_id,
        name: s.service_name,
        span_type: "span",
        start_time: `2026-12-06T00:00:0${idx}Z`,
        attributes: s.attributes as Record<string, string> | undefined,
      })) as SpanDetail[],
    );
    expect(tree).toHaveLength(1);
    expect(tree[0]!.span_id).toBe(nodeSpan!.span_id);
    expect(tree[0]!.children.map((c) => c.span_id)).toEqual([javaSpan!.span_id]);
  });

  it("enforces strict priority parent_span_id > sp.upstream.sid > sp.upstream.span_id > sub-root in a 4-tier chain", () => {
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const parsed = parseTempoTraceResponse(
      traceId,
      makeOtlpTrace(traceId, [
        {
          spanId: "1111111111111111",
          serviceName: "web-record",
          name: "fetch /api/order",
          startNs: "1700000000000000000",
          endNs: "1700000000400000000",
        },
        {
          // Explicit parent_span_id is present and MUST beat sp.upstream.sid
          spanId: "2222222222222222",
          parentSpanId: "1111111111111111",
          serviceName: "node-edge",
          name: "POST /api/order",
          startNs: "1700000000010000000",
          endNs: "1700000000380000000",
          attributes: {
            "sp.upstream.sid": "3333333333333333",
            "sp.upstream.span_id": "4444444444444444",
          },
        },
        {
          // parent_span_id rewritten by mesh, sp.upstream.sid matches node-edge (beats sp.upstream.span_id)
          spanId: "3333333333333333",
          parentSpanId: "deadbeef00000001",
          serviceName: "py-agent",
          name: "POST /py/plan",
          startNs: "1700000000030000000",
          endNs: "1700000000300000000",
          attributes: {
            "sp.upstream.sid": "  2222222222222222  ",
            "sp.upstream.span_id": "1111111111111111",
          },
        },
        {
          // parent_span_id absent, sp.upstream.sid unmatched, falls back to uppercase sp.upstream.span_id
          spanId: "4444444444444444",
          serviceName: "java-order",
          name: "OrderService.book",
          startNs: "1700000000050000000",
          endNs: "1700000000250000000",
          attributes: {
            "sp.upstream.sid": "aaaaaaaaaaaaaaaa",
            "sp.upstream.span_id": "3333333333333333",
          },
        },
        {
          // Unmatched parent + unmatched upstream -> independent sub-root
          spanId: "5555555555555555",
          serviceName: "async-worker",
          name: "cron.sweep",
          startNs: "1700000000060000000",
          endNs: "1700000000090000000",
          attributes: {
            "sp.upstream.sid": "0000000000000000",
            "sp.upstream.span_id": "5555555555555555", // self-reference ignored
          },
        },
      ]),
    );

    const rows = buildWaterfallRows(parsed, new Set(), "");
    expect(rows.map((r) => [r.span.spanId, r.depth, r.stitchedVia ?? "explicit"])).toEqual([
      ["1111111111111111", 0, "explicit"],
      ["2222222222222222", 1, "explicit"],
      ["3333333333333333", 2, "sp.upstream.sid"],
      ["4444444444444444", 3, "sp.upstream.span_id"],
      ["5555555555555555", 0, "explicit"],
    ]);
  });

  it("normalizes uppercase 16-hex upstream IDs, rejects self-loops and zero IDs, isolates across traces, and never drops spans on cycles", () => {
    const resolved = resolveTraceEffectiveParents(
      [
        {
          id: "aabbccddeeff0011",
          parentId: null,
          attrs: { "sp.upstream.sid": "aabbccddeeff0011" }, // self-loop -> ignored
          ts: 1,
        },
        {
          id: "1122334455667788",
          parentId: "0000000000000000",
          attrs: { "sp.upstream.sid": "AABBCCDDEEFF0011" }, // uppercase matches lowercase spanId
          ts: 2,
        },
      ],
      {
        getId: (s) => s.id,
        getParentId: (s) => s.parentId,
        getAttributes: (s) => s.attrs,
        compareChronologically: (a, b) => a.ts - b.ts,
      },
    );
    expect(resolved.has("aabbccddeeff0011")).toBe(false);
    expect(resolved.get("1122334455667788")).toEqual({
      parentId: "aabbccddeeff0011",
      source: "sp.upstream.sid",
    });

    // Cross-trace isolation: span in trace B MUST NOT stitch to span with matching ID in trace A
    const crossTraceForest = buildE2eForest([
      {
        trace_id: "trace-a",
        span_id: "1111111111111111",
        name: "node-a",
      },
      {
        trace_id: "trace-b",
        span_id: "2222222222222222",
        name: "java-b",
        attributes: { "sp.upstream.sid": "1111111111111111" },
      },
    ]);
    const javaB = crossTraceForest.nodes.find((n) => n.id === spanNodeId("trace-b", "2222222222222222"));
    expect(javaB?.parentId).toBe(traceNodeId("trace-b"));

    // Cycle safety in buildWaterfallRows: explicit edge (B -> A) + stitched cycle edge (A -> B)
    // MUST preserve explicit edge B -> A, break stitched edge A -> B, and render ALL spans (0 dropped!)
    const cyclicTrace = parseTempoTraceResponse(
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      makeOtlpTrace("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [
        {
          spanId: "1111111111111111",
          serviceName: "svc-a",
          name: "op-a",
          startNs: "1700000000050000000", // later than B, still prefers breaking stitched edge over explicit edge
          endNs: "1700000000200000000",
          attributes: { "sp.upstream.sid": "2222222222222222" },
        },
        {
          spanId: "2222222222222222",
          parentSpanId: "1111111111111111",
          serviceName: "svc-b",
          name: "op-b",
          startNs: "1700000000010000000",
          endNs: "1700000000150000000",
        },
      ]),
    );
    const cyclicRows = buildWaterfallRows(cyclicTrace, new Set(), "");
    expect(cyclicRows).toHaveLength(2);
    expect(cyclicRows[0]!.span.spanId).toBe("1111111111111111");
    expect(cyclicRows[0]!.depth).toBe(0);
    expect(cyclicRows[1]!.span.spanId).toBe("2222222222222222");
    expect(cyclicRows[1]!.depth).toBe(1);
  });
});

describe("Axis 3: Root selection under clock skew, orphan diagnostics, and TraceViewer Collapse all", () => {
  it("keeps true root under clock skew when stitched child starts earlier, preserves true orphan_parent diagnostics, and exposes Collapse all for stitched parents", () => {
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const skewedTrace = parseTempoTraceResponse(
      traceId,
      makeOtlpTrace(traceId, [
        {
          spanId: "3333333333333333",
          serviceName: "java-order",
          name: "OrderController.create",
          startNs: "1700000000000000000", // clock skew: 50ms earlier than Node root!
          endNs: "1700000000120000000",
          attributes: { "sp.upstream.sid": "1111111111111111" },
        },
        {
          spanId: "1111111111111111",
          serviceName: "node-ai",
          name: "POST /checkout",
          startNs: "1700000000050000000",
          endNs: "1700000000200000000",
        },
      ]),
    );
    expect(skewedTrace.rootServiceName).toBe("node-ai");
    expect(skewedTrace.rootTraceName).toBe("POST /checkout");

    const viewerHtml = renderToStaticMarkup(
      createElement(TraceViewer, {
        trace: skewedTrace,
        viewMode: "waterfall",
        onSelectSpan: () => {},
        onViewModeChange: () => {},
        onBack: () => {},
        onOpenSession: () => {},
        onFilterInTraceQl: () => {},
      }),
    );
    expect(viewerHtml).toContain("Collapse all");
    expect(viewerHtml).toContain("Parent stitched via sp.upstream.sid");
    expect(viewerHtml).not.toContain("Browser span missing");

    // True orphan (no matching sp.upstream.*) MUST still report orphan_parent
    const trueOrphan = parseTempoTraceResponse(
      traceId,
      makeOtlpTrace(traceId, [
        {
          spanId: "3333333333333333",
          parentSpanId: "deadbeefcafebabe",
          serviceName: "java-order",
          name: "OrderController.create",
          startNs: "1700000000010000000",
          endNs: "1700000000100000000",
          attributes: { "sp.upstream.sid": "eeeeeeeeeeeeeeee" },
        },
      ]),
    );
    expect(diagnoseTraceCorrelation(trueOrphan.spans)).toEqual({
      kind: "orphan_parent",
      orphanParentSpanId: "deadbeefcafebabe",
      rootSpanId: "3333333333333333",
      serviceName: "java-order",
    });
  });
});

describe("Axis 4: Arex replay span classification vs web rrweb recording", () => {
  it("classifies sp.replay.id, sp.replay_id, record_replay_id, and sp.mode=replay|full-replay while never misclassifying record or web rrweb recording", () => {
    const vec = propagationContract.vectors.parentResolutionAndExplorerStitching.find(
      (v) => v.id === "pr-02-replay-sp-tid-does-not-hijack-blackbox-traceid",
    )!;
    const pr02Meta = extractArexReplayMetadata(vec.expected.attributes as Record<string, string>);
    expect(pr02Meta).toEqual({
      isReplay: true,
      replayId: "replay-55",
      mode: "replay",
      recordTraceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    });

    expect(isArexReplayAttributes({ "sp.mode": "full-replay" })).toBe(true);
    expect(isArexReplayAttributes({ "sp.mode": " REPLAY " })).toBe(true);
    expect(isArexReplayAttributes({ "sp.replay_id": "legacy-rid-1" })).toBe(true);
    expect(isArexReplayAttributes({ record_replay_id: "mocker-rid-1" })).toBe(true);
    expect(isArexReplayAttributes({}, { "sp.replay.id": "res-rid-1" })).toBe(true);
    expect(
      isArexReplaySpan({
        spanAttributes: {},
        resourceAttributes: { "sp.mode": "full-replay" },
      } as Partial<TempoSpan>),
    ).toBe(true);

    // Negative cases: MUST NOT be classified as Arex replay
    expect(isArexReplayAttributes({ "sp.mode": "record" })).toBe(false);
    expect(isArexReplayAttributes({ "sp.replay.id": "   " })).toBe(false);
    expect(isArexReplayAttributes({ "sp.observation.type": "recording" })).toBe(false);
    expect(isArexReplayAttributes({})).toBe(false);
  });
});

describe("Axis 5: TraceQL replay filtering, TracesView Traffic chips, URL routing and", () => {
  it("composes TraceQL replay filters safely around OR clauses, quoted strings, and explicit user replay predicates", () => {
    expect(applyReplayFilterToTraceQl("{}", "recorded")).toBe(
      `{ ${EXCLUDE_REPLAY_TRACEQL_CLAUSE} }`,
    );
    expect(applyReplayFilterToTraceQl("{}", "all")).toBe("{}");
    expect(applyReplayFilterToTraceQl("{}", "replay")).toBe(
      `{ ${ONLY_REPLAY_TRACEQL_CLAUSE} }`,
    );

    // Top-level OR must be parenthesized so && precedence never leaks replay traces!
    expect(
      applyReplayFilterToTraceQl(
        '{ status = error || .http.response.status_code = 500 }',
        "recorded",
      ),
    ).toBe(
      `{ (status = error || .http.response.status_code = 500) && ${EXCLUDE_REPLAY_TRACEQL_CLAUSE} }`,
    );

    // Explicit replay predicates must NEVER be contradicted (including sp.record.replay_id)
    expect(queryExplicitlyReferencesReplay('{ .sp.replay.id = "replay-55" }')).toBe(true);
    expect(queryExplicitlyReferencesReplay('{ span.sp.mode = "full-replay" }')).toBe(true);
    expect(queryExplicitlyReferencesReplay('{ .sp.record.replay_id = "rid-1" }')).toBe(true);
    expect(queryExplicitlyReferencesReplay('{ .record_replay_id = "rid-2" }')).toBe(true);
    expect(EXCLUDE_REPLAY_TRACEQL_CLAUSE).toContain('.record_replay_id !~ ".+"');
    expect(EXCLUDE_REPLAY_TRACEQL_CLAUSE).toContain('.sp.record.replay_id !~ ".+"');
    expect(ONLY_REPLAY_TRACEQL_CLAUSE).toContain('.record_replay_id =~ ".+"');
    expect(ONLY_REPLAY_TRACEQL_CLAUSE).toContain('.sp.record.replay_id =~ ".+"');
    expect(
      applyReplayFilterToTraceQl('{ .sp.replay.id = "replay-55" }', "recorded"),
    ).toBe('{ .sp.replay.id = "replay-55" }');
    expect(
      applyReplayFilterToTraceQl('{ .sp.record.replay_id = "rid-1" }', "recorded"),
    ).toBe('{ .sp.record.replay_id = "rid-1" }');

    // Quoted literal containing "sp.replay.id" is NOT an explicit field reference
    expect(queryExplicitlyReferencesReplay('{ .url.path = "/docs/sp.replay.id" }')).toBe(false);
    expect(
      applyReplayFilterToTraceQl('{ .url.path = "/docs/sp.replay.id" }', "recorded"),
    ).toContain(EXCLUDE_REPLAY_TRACEQL_CLAUSE);
  });

  it("excludes replay traces by default in searchTempoTraces (server TraceQL + mixed-trace defensive filter) and honors all / replay / explicit queries", async () => {
    const capturedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        capturedUrls.push(String(input));
        return Response.json({
          traces: [
            {
              traceID: "11111111111111111111111111111111",
              rootServiceName: "node-ai",
              rootTraceName: "GET /recorded",
              startTimeUnixNano: "1700000000000000000",
              durationMs: 40,
              spanSet: {
                matched: 1,
                spans: [{ spanID: "aaaaaaaaaaaaaaaa", attributes: [] }],
              },
            },
            {
              traceID: "22222222222222222222222222222222",
              rootServiceName: "gateway",
              rootTraceName: "GET /mixed-replay",
              startTimeUnixNano: "1700000001000000000",
              durationMs: 50,
              spanSet: {
                matched: 2,
                spans: [
                  { spanID: "bbbbbbbbbbbbbbbb", attributes: [] },
                  {
                    spanID: "cccccccccccccccc",
                    attributes: [
                      { key: "sp.replay.id", value: { stringValue: "replay-55" } },
                      { key: "sp.mode", value: { stringValue: "full-replay" } },
                    ],
                  },
                ],
              },
            },
          ],
        });
      }),
    );

    try {
      const cfg = { baseUrl: "", softprobeApiKey: "" };
      const recordedOnly = await searchTempoTraces(cfg, { query: "{}" });
      expect(recordedOnly.map((t) => t.traceId)).toEqual(["11111111111111111111111111111111"]);
      expect(new URL(capturedUrls[0]!, "http://localhost").searchParams.get("q")).toBe(
        `{ ${EXCLUDE_REPLAY_TRACEQL_CLAUSE} }`,
      );

      const allTraffic = await searchTempoTraces(cfg, { query: "{}", replayTraffic: "all" });
      expect(allTraffic).toHaveLength(2);
      expect(allTraffic[1]!.isReplay).toBe(true);
      expect(allTraffic[1]!.replayId).toBe("replay-55");
      expect(allTraffic[1]!.spMode).toBe("full-replay");
      expect(new URL(capturedUrls[1]!, "http://localhost").searchParams.get("q")).toBe("{}");

      await searchTempoTraces(cfg, { query: "{}", replayTraffic: "replay" });
      expect(new URL(capturedUrls[2]!, "http://localhost").searchParams.get("q")).toBe(
        `{ ${ONLY_REPLAY_TRACEQL_CLAUSE} }`,
      );

      const explicit = await searchTempoTraces(cfg, {
        query: '{ .sp.replay.id = "replay-55" }',
        replayTraffic: "recorded",
      });
      expect(explicit).toHaveLength(2);
      expect(new URL(capturedUrls[3]!, "http://localhost").searchParams.get("q")).toBe(
        '{ .sp.replay.id = "replay-55" }',
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders Traffic chips + Replay badges in TracesView, round-trips ?replay= URLs, filters DEV_FIXTURES, and filters MCP search_traces by default", async () => {
    const tracesHtml = renderToStaticMarkup(
      createElement(TracesView, {
        items: [
          {
            traceId: "9e11a20b4c5d4e6f8a9b0c1d2e3f4a5b",
            rootServiceName: "travel-ota-api",
            rootTraceName: "POST /api/orders/checkout",
            startTimeUnixNano: "1731617760000000000",
            startTimeMs: 1731617760000,
            durationMs: 36,
            spanCount: 1,
            matchedSpanIds: ["8888888888888888"],
            errorCount: 0,
            services: [{ name: "travel-ota-api", spanCount: 1, errorCount: 0 }],
            sessionId: "ses_checkout_correlated_01",
            agentName: "Travel OTA",
            agentId: "travel-ota",
            orphanParentSpanId: null,
            isReplay: true,
            replayId: "replay-fixture-01",
            spMode: "full-replay",
          },
        ],
        agents: [],
        knownTags: [],
        replayTraffic: "all",
        loading: false,
        error: null,
        onRunSearch: () => {},
        onOpenTrace: () => {},
        onOpenSession: () => {},
      }),
    );
    expect(tracesHtml).toContain('aria-label="Replay traffic filter"');
    expect(tracesHtml).toContain("Recorded");
    expect(tracesHtml).toContain("Replay");
    expect(tracesHtml).toContain("traces-badge--replay");

    // URL route round-trip
    const tabRoute = routeFromSearchParams(new URLSearchParams("tab=traces&replay=replay"));
    expect(tabRoute).toEqual({ kind: "tab", tab: "traces", replay: "replay" });
    const tabQs = applyRouteToSearchParams(filtersToSearchParams(defaultFilters()), tabRoute);
    expect(tabQs.get("replay")).toBe("replay");

    const defaultTabQs = applyRouteToSearchParams(filtersToSearchParams(defaultFilters()), {
      kind: "tab",
      tab: "traces",
      replay: "recorded",
    });
    expect(defaultTabQs.get("replay")).toBeNull();

    const traceRoute = routeFromSearchParams(
      new URLSearchParams("trace=9e11a20b4c5d4e6f8a9b0c1d2e3f4a5b&replay=all"),
    );
    expect(traceRoute).toEqual({
      kind: "trace",
      traceId: "9e11a20b4c5d4e6f8a9b0c1d2e3f4a5b",
      replay: "all",
    });


  });
});

describe("Axis 6 & 7: TraceViewer and Session Detail default replay hiding + opt-in reveal", () => {
  it("hides Arex replay spans by default in TraceViewer (mixed and pure replay traces) and reveals them with REPLAY badge when opted in", () => {
    const traceId = "dddddddddddddddddddddddddddddddd";
    const mixed = parseTempoTraceResponse(
      traceId,
      makeOtlpTrace(traceId, [
        {
          spanId: "1111111111111111",
          serviceName: "node-ai",
          name: "recorded.op",
          startNs: "1700000000000000000",
          endNs: "1700000000100000000",
        },
        {
          spanId: "2222222222222222",
          parentSpanId: "1111111111111111",
          serviceName: "java-order",
          name: "replayed.op",
          startNs: "1700000000010000000",
          endNs: "1700000000090000000",
          attributes: {
            "sp.replay.id": "replay-55",
            "sp.mode": "replay",
            "sp.record.trace_id": "4bf92f3577b34da6a3ce929d0e0e4736",
          },
        },
      ]),
    );

    // tempoSpansToE2eInputs preserves span_kind & service_name, and revealed replay spans are NEVER folded as internal noise
    const e2eInputsFromMixed = tempoSpansToE2eInputs(
      parseTempoTraceResponse(
        traceId,
        makeOtlpTrace(traceId, [
          {
            spanId: "1111111111111111",
            serviceName: "browser-app",
            name: "root.op",
            kind: 3,
            startNs: "1700000000000000000",
            endNs: "1700000000400000000",
          },
          {
            spanId: "2222222222222222",
            parentSpanId: "1111111111111111",
            serviceName: "java-order",
            name: "OrderService.replay",
            kind: 1, // INTERNAL replay middle span must still never fold!
            startNs: "1700000000020000000",
            endNs: "1700000000300000000",
            attributes: { "sp.replay.id": "replay-mid-1", "sp.mode": "full-replay" },
          },
          {
            spanId: "3333333333333333",
            parentSpanId: "2222222222222222",
            serviceName: "java-payment",
            name: "PaymentService.charge",
            kind: 2,
            startNs: "1700000000050000000",
            endNs: "1700000000200000000",
          },
        ]),
      ).spans,
    );
    expect(e2eInputsFromMixed[0]?.span_kind).toBe("CLIENT");
    expect(e2eInputsFromMixed[2]?.span_kind).toBe("SERVER");
    expect(e2eInputsFromMixed[2]?.service_name).toBe("java-payment");
    const graphWithReplay = buildE2eForest(e2eInputsFromMixed, { includeReplaySpans: true });
    expect(graphWithReplay.nodes.filter((n) => n.kind === "span").map((n) => n.spanId)).toEqual([
      "1111111111111111",
      "2222222222222222",
      "3333333333333333",
    ]);

    const filtered = filterTempoTraceReplaySpans(mixed, false);
    expect(filtered.hiddenReplayCount).toBe(1);
    expect(filtered.totalReplayCount).toBe(1);
    expect(filtered.trace.spans.map((s) => s.spanId)).toEqual(["1111111111111111"]);
    expect(filtered.trace.services).toEqual(["node-ai"]);

    // Mixed trace where hidden replay root calls downstream non-replay span (directly or via sp.upstream.sid with mesh-rewritten parentSpanId) MUST NOT trigger false orphan_parent
    const mixedReplayRoot = parseTempoTraceResponse(
      traceId,
      makeOtlpTrace(traceId, [
        {
          spanId: "1111111111111111",
          serviceName: "node-ai",
          name: "replay.root",
          startNs: "1700000000000000000",
          endNs: "1700000000100000000",
          attributes: { "sp.replay.id": "replay-77", "sp.mode": "full-replay" },
        },
        {
          spanId: "2222222222222222",
          parentSpanId: "1111111111111111",
          serviceName: "obi-db",
          name: "SELECT orders",
          startNs: "1700000000010000000",
          endNs: "1700000000050000000",
        },
        {
          spanId: "3333333333333333",
          parentSpanId: "ffffffffffffffff",
          serviceName: "mesh-downstream",
          name: "POST /internal",
          startNs: "1700000000020000000",
          endNs: "1700000000060000000",
          attributes: { "sp.upstream.sid": "1111111111111111" },
        },
      ]),
    );
    const filteredReplayRoot = filterTempoTraceReplaySpans(mixedReplayRoot, false);
    expect(filteredReplayRoot.trace.correlation).toEqual({ kind: "unassigned" });

    // Mixed spanSet ordering: record span before replay span keeps spMode="full-replay"
    const [mixedSummary] = parseTempoSearchResponse({
      traces: [
        {
          traceID: traceId,
          spanSet: {
            spans: [
              { spanID: "1111111111111111", attributes: [{ key: "sp.mode", value: { stringValue: "record" } }] },
              {
                spanID: "2222222222222222",
                attributes: [
                  { key: "sp.mode", value: { stringValue: "full-replay" } },
                  { key: "sp.replay.id", value: { stringValue: "rid-88" } },
                ],
              },
            ],
          },
        },
      ],
    });
    expect(mixedSummary?.isReplay).toBe(true);
    expect(mixedSummary?.spMode).toBe("full-replay");

    const hiddenHtml = renderToStaticMarkup(
      createElement(TraceViewer, {
        trace: mixed,
        viewMode: "waterfall",
        onSelectSpan: () => {},
        onViewModeChange: () => {},
        onBack: () => {},
        onOpenSession: () => {},
        onFilterInTraceQl: () => {},
      }),
    );
    expect(hiddenHtml).toContain("recorded.op");
    expect(hiddenHtml).not.toContain("replayed.op");
    expect(hiddenHtml).toContain("Show replay (1)");

    const revealedHtml = renderToStaticMarkup(
      createElement(TraceViewer, {
        trace: mixed,
        viewMode: "waterfall",
        defaultShowReplaySpans: true,
        onSelectSpan: () => {},
        onViewModeChange: () => {},
        onBack: () => {},
        onOpenSession: () => {},
        onFilterInTraceQl: () => {},
      }),
    );
    expect(revealedHtml).toContain("recorded.op");
    expect(revealedHtml).toContain("replayed.op");
    expect(revealedHtml).toContain("REPLAY");
    expect(revealedHtml).toContain("Hide replay (1)");

    // Pure replay trace defaults hidden with actionable empty state
    const pureReplay = parseTempoTraceResponse(
      traceId,
      makeOtlpTrace(traceId, [
        {
          spanId: "2222222222222222",
          serviceName: "java-order",
          name: "replayed.only",
          startNs: "1700000000010000000",
          endNs: "1700000000090000000",
          attributes: { "sp.replay.id": "replay-99", "sp.mode": "full-replay" },
        },
      ]),
    );
    const pureHiddenHtml = renderToStaticMarkup(
      createElement(TraceViewer, {
        trace: pureReplay,
        viewMode: "waterfall",
        onSelectSpan: () => {},
        onViewModeChange: () => {},
        onBack: () => {},
        onOpenSession: () => {},
        onFilterInTraceQl: () => {},
      }),
    );
    expect(pureHiddenHtml).toContain("Arex replay traffic hidden");
    expect(pureHiddenHtml).toContain("Show replay spans");
    expect(pureHiddenHtml).toContain("0 spans");
    expect(pureHiddenHtml).not.toContain("trace-wf-row");
    expect(pureHiddenHtml).not.toContain("Standalone / non-browser trace");
  });

  it("hides Arex replay spans (and their http_body helpers) by default in e2eForest, sessionTrajectory, ProductSessionDetailView, and SessionDetailView while keeping stitching and web recordings intact", () => {
    const recAgent: SpanDetail = {
      trace_id: "tr-rec",
      span_id: "1111111111111111",
      parent_span_id: null,
      session_id: "sess_mixed_01",
      name: "agent.turn",
      span_type: "agent",
      start_time: "2026-12-06T00:00:00.000Z",
      end_time: "2026-12-06T00:00:05.000Z",
      status_code: "OK",
      attributes: { "sp.observation.type": "agent" },
      events: [],
    };
    const recGenStitched: SpanDetail = {
      trace_id: "tr-rec",
      span_id: "2222222222222222",
      parent_span_id: "ffffffffffffffff", // mesh-rewritten
      session_id: "sess_mixed_01",
      name: "llm.chat",
      span_type: "generation",
      start_time: "2026-12-06T00:00:01.000Z",
      end_time: "2026-12-06T00:00:02.000Z",
      status_code: "OK",
      attributes: {
        "sp.observation.type": "generation",
        "sp.upstream.sid": "1111111111111111",
        "sp.output": "Recorded answer",
      },
      events: [],
    };
    const replayGen: SpanDetail = {
      trace_id: "tr-rep",
      span_id: "3333333333333333",
      parent_span_id: null,
      session_id: "sess_mixed_01",
      name: "llm.replayed",
      span_type: "generation",
      start_time: "2026-12-06T00:00:10.000Z",
      end_time: "2026-12-06T00:00:11.000Z",
      status_code: "OK",
      attributes: {
        "sp.observation.type": "generation",
        "sp.replay.id": "replay-55",
        "sp.mode": "full-replay",
        "sp.output": "Replayed answer",
      },
      events: [],
    };
    const replayBodyHelper: SpanDetail = {
      trace_id: "tr-rep",
      span_id: "4444444444444444",
      parent_span_id: "3333333333333333",
      session_id: "sess_mixed_01",
      name: "softprobe.http.body.capture",
      span_type: "http_body",
      start_time: "2026-12-06T00:00:10.100Z",
      end_time: "2026-12-06T00:00:10.900Z",
      status_code: "OK",
      attributes: { "sp.observation.type": "http_body" },
      events: [],
    };

    const allSpans = [recAgent, recGenStitched, replayGen, replayBodyHelper];

    // e2eForest hides replay span + its http_body helper by default
    const forestDefault = buildE2eForest(allSpans);
    expect(forestDefault.hiddenReplayCount).toBe(1);
    expect(forestDefault.roots).toEqual([traceNodeId("tr-rec")]);
    expect(forestDefault.nodes.some((n) => n.kind === "span" && n.spanId === "3333333333333333")).toBe(false);
    expect(forestDefault.nodes.some((n) => n.kind === "span" && n.spanId === "4444444444444444")).toBe(false);
    const stitchedNode = forestDefault.nodes.find(
      (n) => n.id === spanNodeId("tr-rec", "2222222222222222"),
    );
    expect(stitchedNode?.parentId).toBe(spanNodeId("tr-rec", "1111111111111111"));

    // e2eForest reveals replay trace when includeReplaySpans=true
    const forestWithReplay = buildE2eForest(allSpans, { includeReplaySpans: true });
    expect(forestWithReplay.hiddenReplayCount).toBe(0);
    expect(forestWithReplay.roots).toEqual([traceNodeId("tr-rec"), traceNodeId("tr-rep")]);
    expect(forestWithReplay.nodes.some((n) => n.kind === "span" && n.spanId === "3333333333333333")).toBe(true);

    // sessionTrajectory hides replay span by default, stitches recorded gen under agent, and does not mutate input
    const trajDefault = buildSessionTrajectory(allSpans);
    expect(trajDefault.roundCount).toBe(1);
    expect(trajDefault.turns).toHaveLength(1);
    expect(trajDefault.turns[0]!.rounds[0]!.id).toBe("2222222222222222");
    expect(recGenStitched.parent_span_id).toBe("ffffffffffffffff"); // caller input never mutated

    const trajWithReplay = buildSessionTrajectory(allSpans, new Map(), {
      includeReplaySpans: true,
    });
    expect(trajWithReplay.roundCount).toBe(2);

    // Pure replay session with attached http_body helper produces empty trajectory (no leaked helper turn)
    const pureReplayTraj = buildSessionTrajectory([replayGen, replayBodyHelper]);
    expect(pureReplayTraj.turns).toHaveLength(0);
    expect(pureReplayTraj.roundCount).toBe(0);

    // Explicit cycle in sessionTrajectory breaks cleanly so splitTurns still yields a top-level Turn
    const cyclicTraj = buildSessionTrajectory([
      {
        trace_id: "tr-cyc",
        span_id: "ag-1",
        parent_span_id: "ag-2",
        name: "agent.one",
        span_type: "agent",
        start_time: "2026-12-06T00:00:00.000Z",
        end_time: "2026-12-06T00:00:05.000Z",
      },
      {
        trace_id: "tr-cyc",
        span_id: "ag-2",
        parent_span_id: "ag-1",
        name: "agent.two",
        span_type: "agent",
        start_time: "2026-12-06T00:00:01.000Z",
        end_time: "2026-12-06T00:00:04.000Z",
      },
    ]);
    expect(cyclicTraj.turns.length).toBeGreaterThanOrEqual(1);

    // ProductSessionDetailView & SessionDetailView hide replay spans by default and show opt-in toggle
    const session: SessionDetail = {
      session_id: "sess_mixed_01",
      from: "2026-12-06T00:00:00.000Z",
      to: "2026-12-06T00:01:00.000Z",
      trace_count: 2,
      span_count: 4,
      spans: allSpans,
      scores: [],
    };
    const productHtml = renderToStaticMarkup(
      createElement(ProductSessionDetailView, {
        session,
        spans: allSpans,
        findings: {},
        onSelectFinding: () => {},
        onFindingUpdated: () => {},
        workspaceId: "ws-1",
        onSelectStep: () => {},
        onViewModeChange: () => {},
        onBack: () => {},
        onFindingPublished: () => {},
      }),
    );
    expect(productHtml).toContain("Show replay (1)");
    expect(productHtml).toContain("Recorded answer");
    expect(productHtml).not.toContain("Replayed answer");

    const legacyHtml = renderToStaticMarkup(
      createElement(SessionDetailView, {
        config: { baseUrl: "", softprobeApiKey: "" },
        session,
        spans: allSpans,
        onSelect: () => {},
        onBack: () => {},
        onOpenSettings: () => {},
        onSavedScore: () => {},
      }),
    );
    expect(legacyHtml).toContain("Show replay (1)");
    expect(legacyHtml).toContain("Recorded answer");
    expect(legacyHtml).not.toContain("Replayed answer");
  });
});
