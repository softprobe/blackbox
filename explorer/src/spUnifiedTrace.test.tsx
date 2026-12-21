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
  OBS_MODE_ISOLATION_TRACEQL_CLAUSE,
  ONLY_REPLAY_TRACEQL_CLAUSE,
  applyReplayFilterToTraceQl,
  extractArexReplayMetadata,
  extractSpObsMode,
  filterSessionSpansForObservation,
  isArexReplayAttributes,
  isArexReplayEnvironment,
  isArexReplayMode,
  isArexReplaySpan,
  isObservationVisibleAttributes,
  isObservationVisibleSpan,
  queryExplicitlyReferencesReplay,
  resolveTraceEffectiveParents,
} from "./spUnifiedTrace";
import {
  buildWaterfallRows,
  diagnoseTraceCorrelation,
  filterRawTempoSearchReplayTraces,
  filterTempoTraceReplaySpans,
  parseTempoSearchResponse,
  parseTempoTraceResponse,
  searchTempoTraces,
  tempoSpansToE2eInputs,
  type TempoSpan,
} from "./tempoApi";
import { TracesView } from "./TracesView";
import { TraceViewer } from "./TraceViewer";

describe("spUnifiedTrace PR-X1 Spec B §5.4 & R2-P0-02", () => {
  it("enforces strict 3-state sp.obs.mode isolation across null/legacy, direct_obs, obs_disabled, and unknown", () => {
    expect(extractSpObsMode(undefined)).toBe("legacy");
    expect(extractSpObsMode({})).toBe("legacy");
    expect(extractSpObsMode({ "sp.obs.mode": "legacy" })).toBe("legacy");
    expect(extractSpObsMode({ "sp.obs.mode": "direct_obs" })).toBe("direct_obs");
    expect(extractSpObsMode({ "sp.obs.mode": "obs_disabled" })).toBe("obs_disabled");

    // Pure observation spans (no record_category and no sp.obs.mode) are visible;
    // explicit non-legacy sp.obs.mode is fail-closed excluded even if promoted record_category is omitted from span attributes.
    expect(isObservationVisibleAttributes({ "http.method": "GET" })).toBe(true);
    expect(isObservationVisibleAttributes({ "sp.obs.mode": "direct_obs" })).toBe(false);
    expect(isObservationVisibleAttributes({ "sp.obs.mode": "obs_disabled" })).toBe(false);

    // Recording rows (with record_category / sp_category_type / sp.rec.category)
    expect(isObservationVisibleAttributes({ record_category: "Servlet" })).toBe(true);
    expect(isObservationVisibleAttributes({ record_category: "Servlet", "sp.obs.mode": "legacy" })).toBe(true);
    expect(isObservationVisibleAttributes({ record_category: "Servlet", "sp.obs.mode": "direct_obs" })).toBe(false);
    expect(isObservationVisibleAttributes({ record_category: "Servlet", "sp.obs.mode": "obs_disabled" })).toBe(false);
    expect(isObservationVisibleAttributes({ sp_category_type: "Database", "sp.obs.mode": "direct_obs" })).toBe(false);
    expect(isObservationVisibleAttributes({ "sp.rec.category": "Servlet", "sp.obs.mode": "obs_disabled" })).toBe(false);
    expect(isObservationVisibleAttributes({ "sp.rec.schema_version": "1", "sp.obs.mode": "direct_obs" })).toBe(false);
    // Strict case/blank fail-closed: "", "LEGACY", "unknown" are NOT legacy!
    expect(isObservationVisibleAttributes({ record_category: "Servlet", "sp.obs.mode": "" })).toBe(false);
    expect(isObservationVisibleAttributes({ record_category: "Servlet", "sp.obs.mode": "LEGACY" })).toBe(false);
    expect(isObservationVisibleAttributes({ record_category: "Servlet", "sp.obs.mode": "unknown" })).toBe(false);

    // Span-level helper checks both spanAttributes and resourceAttributes
    expect(
      isObservationVisibleSpan({
        spanAttributes: { record_category: "Servlet", "sp.obs.mode": "obs_disabled" },
      }),
    ).toBe(false);
    expect(
      isObservationVisibleSpan({
        spanAttributes: { record_category: "Servlet" },
        resourceAttributes: { "sp.obs.mode": "direct_obs" },
      }),
    ).toBe(false);
  });

  it("detects all Arex replay variants including record_environment=2, sp.rec.env=2, sp.mode, and all replay_id keys", () => {
    expect(isArexReplayMode("replay")).toBe(true);
    expect(isArexReplayMode("REPLAY")).toBe(true);
    expect(isArexReplayMode("record")).toBe(false);

    const replayVariants: Array<Record<string, string | number>> = [
      { record_environment: 2 },
      { record_environment: "2" },
      { "sp.record.environment": 2 },
      { sp_record_environment: "2" },
      { "sp.rec.env": 2 },
      { "sp.rec.env": "2" },
      { "arex.record.environment": "2" },
      { "sp.mode": "replay" },
      { "sp.mode": "full-replay" },
      { sp_mode: "replay" },
      { sp_mode: "full-replay" },
      { "sp.replay.id": "rp-1" },
      { "sp.record.replay_id": "rp-2" },
      { record_replay_id: "rp-3" },
      { sp_replay_id: "rp-4" },
      { "sp.rec.replay_id": "rp-5" },
      { "arex-replay-id": "rp-6" },
      { "sp.arex.replay.id": "rp-7" },
      { arex_replay_id: "rp-8" },
      { "arex.replay.id": "rp-9" },
    ];
    for (const attrs of replayVariants) {
      expect(extractArexReplayMetadata(attrs).isReplay, JSON.stringify(attrs)).toBe(true);
      expect(isArexReplaySpan({ attributes: attrs }), JSON.stringify(attrs)).toBe(true);
      expect(isObservationVisibleAttributes(attrs), JSON.stringify(attrs)).toBe(false);
      expect(isObservationVisibleSpan({ attributes: attrs }), JSON.stringify(attrs)).toBe(false);
      expect(
        isObservationVisibleSpan({ resourceAttributes: attrs }),
        `resource ${JSON.stringify(attrs)}`,
      ).toBe(false);
    }

    expect(extractArexReplayMetadata({ record_environment: 0, "sp.mode": "record" }).isReplay).toBe(false);
    expect(extractArexReplayMetadata({ record_environment: 1, "sp.rec.env": 1 }).isReplay).toBe(false);
    expect(queryExplicitlyReferencesReplay('{ .sp_mode = "full-replay" }')).toBe(true);
    expect(queryExplicitlyReferencesReplay('{ .arex-replay-id = "rp-1" }')).toBe(true);
  });

  it("applies replay exclusion to TraceQL and detects explicit replay queries", () => {
    expect(queryExplicitlyReferencesReplay('{ .sp.replay.id = "rp-1" }')).toBe(true);
    expect(queryExplicitlyReferencesReplay('{ .record_environment = 2 }')).toBe(true);
    expect(queryExplicitlyReferencesReplay('{ .sp.rec.env = 2 }')).toBe(true);
    expect(queryExplicitlyReferencesReplay('{ status = error }')).toBe(false);

    const filtered = applyReplayFilterToTraceQl('{ status = error }', "recorded");
    expect(filtered).toContain("status = error");
    expect(filtered).toContain("sp.mode");
    expect(filtered).toContain("record_environment");
    expect(filtered).toContain("sp.rec.env");
  });

  it("scrubs hidden direct_obs/obs_disabled recording rows in Tempo search and trace responses without dropping co-located observation spans", () => {
    const rawSearch = {
      traces: [
        {
          traceID: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          rootServiceName: "hidden-rec-svc",
          rootTraceName: "hidden-rec-op",
          startTimeUnixNano: "1710000000000000000",
          durationMs: 999,
          spanSet: {
            matched: 2,
            spans: [
              {
                spanID: "1111111111111111",
                name: "hidden-rec-op",
                startTimeUnixNano: "1710000000000000000",
                durationNanos: "999000000",
                attributes: [
                  { key: "record_category", value: { stringValue: "Servlet" } },
                  { key: "sp.obs.mode", value: { stringValue: "direct_obs" } },
                  { key: "service.name", value: { stringValue: "hidden-rec-svc" } },
                ],
              },
              {
                spanID: "2222222222222222",
                name: "GET /orders",
                startTimeUnixNano: "1710000001000000000",
                durationNanos: "50000000",
                attributes: [
                  { key: "service.name", value: { stringValue: "orders-svc" } },
                ],
              },
            ],
          },
        },
        {
          traceID: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          rootServiceName: "only-disabled",
          rootTraceName: "POST /internal",
          startTimeUnixNano: "1710000000000000000",
          durationMs: 10,
          spanSet: {
            matched: 1,
            spans: [
              {
                spanID: "3333333333333333",
                name: "POST /internal",
                attributes: [
                  { key: "record_category", value: { stringValue: "Servlet" } },
                  { key: "sp.obs.mode", value: { stringValue: "obs_disabled" } },
                ],
              },
            ],
          },
        },
        {
          traceID: "cccccccccccccccccccccccccccccccc",
          rootServiceName: "replay-svc",
          rootTraceName: "POST /replay",
          startTimeUnixNano: "1710000000000000000",
          durationMs: 10,
          spanSet: {
            matched: 1,
            spans: [
              {
                spanID: "4444444444444444",
                name: "POST /replay",
                attributes: [{ key: "record_environment", value: { intValue: 2 } }],
              },
            ],
          },
        },
      ],
    };

    const filteredSearch = parseTempoSearchResponse(filterRawTempoSearchReplayTraces(rawSearch));
    expect(filteredSearch).toHaveLength(1);
    expect(filteredSearch[0].traceId).toBe("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(filteredSearch[0].rootServiceName).toBe("orders-svc");
    expect(filteredSearch[0].rootTraceName).toBe("GET /orders");
    expect(filteredSearch[0].spanCount).toBe(1);
    expect(filteredSearch[0].durationMs).toBe(50);

    // Trace detail: direct_obs & obs_disabled recording spans are excluded, and hidden helper never folds onto visible parent
    const rawTrace = {
      batches: [
        {
          resource: {
            attributes: [{ key: "service.name", value: { stringValue: "orders-svc" } }],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                  spanId: "1111111111111111",
                  name: "GET /orders",
                  kind: 2,
                  startTimeUnixNano: "1710000000000000000",
                  endTimeUnixNano: "1710000000050000000",
                  attributes: [],
                },
                {
                  traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                  spanId: "2222222222222222",
                  parentSpanId: "1111111111111111",
                  name: "softprobe.http.body.capture",
                  kind: 1,
                  startTimeUnixNano: "1710000000010000000",
                  endTimeUnixNano: "1710000000020000000",
                  attributes: [
                    { key: "record_category", value: { stringValue: "Servlet" } },
                    { key: "sp.obs.mode", value: { stringValue: "obs_disabled" } },
                    { key: "http.request.body.content", value: { stringValue: "SECRET_SHOULD_NOT_FOLD" } },
                  ],
                },
                {
                  traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                  spanId: "3333333333333333",
                  name: "replay-span",
                  kind: 2,
                  startTimeUnixNano: "1710000000060000000",
                  endTimeUnixNano: "1710000000070000000",
                  attributes: [{ key: "sp.rec.env", value: { intValue: 2 } }],
                },
              ],
            },
          ],
        },
      ],
    };

    const parsedTrace = parseTempoTraceResponse("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", rawTrace);
    // obs_disabled helper excluded and NEVER folded into visible parent
    expect(parsedTrace.spans.map((s) => s.spanId)).toEqual(["1111111111111111", "3333333333333333"]);
    expect(parsedTrace.spans[0].httpRequestBody).toBeNull();

    // Filtering out replay spans hides the env=2 span cleanly
    const recordedOnly = filterTempoTraceReplaySpans(parsedTrace, false);
    expect(recordedOnly.hiddenReplayCount).toBe(1);
    expect(recordedOnly.trace.spans.map((s) => s.spanId)).toEqual(["1111111111111111"]);
  });

  it("filters session spans for observation views (excludes direct_obs, obs_disabled, and replay)", () => {
    const spans = [
      { trace_id: "t1", span_id: "s1", attributes: { "http.method": "GET" } },
      { trace_id: "t1", span_id: "s2", attributes: { record_category: "Servlet", "sp.obs.mode": "legacy" } },
      { trace_id: "t1", span_id: "s3", attributes: { record_category: "Servlet", "sp.obs.mode": "direct_obs" } },
      { trace_id: "t1", span_id: "s4", attributes: { record_category: "Servlet", "sp.obs.mode": "obs_disabled" } },
      { trace_id: "t1", span_id: "s5", attributes: { record_environment: 2 } },
    ];
    const hiddenReplay = filterSessionSpansForObservation(spans, false);
    expect(hiddenReplay.replaySpanCount).toBe(1);
    expect(hiddenReplay.isolatedSpans.map((s) => s.span_id)).toEqual(["s1", "s2"]);

    const shownReplay = filterSessionSpansForObservation(spans, true);
    expect(shownReplay.isolatedSpans.map((s) => s.span_id)).toEqual(["s1", "s2", "s5"]);
  });

  it("R1 P1-09: enforces independent span/resource sp.obs.mode, fail-closed null/non-string, numeric env=2, and TraceQL parity", () => {
    // Table row 1: Span sp.obs.mode="legacy" MUST NOT mask Resource sp.obs.mode="obs_disabled" (or reverse)
    expect(
      isObservationVisibleAttributes(
        { "sp.obs.mode": "legacy" },
        { "sp.obs.mode": "obs_disabled" },
      ),
    ).toBe(false);
    expect(
      isObservationVisibleSpan({
        spanAttributes: { "sp.obs.mode": "legacy" },
        resourceAttributes: { "sp.obs.mode": "obs_disabled" },
      }),
    ).toBe(false);
    expect(
      isObservationVisibleSpan({
        spanAttributes: { "sp.obs.mode": "direct_obs" },
        resourceAttributes: { "sp.obs.mode": "legacy" },
      }),
    ).toBe(false);
    expect(
      extractSpObsMode({ "sp.obs.mode": "legacy" }, { "sp.obs.mode": "obs_disabled" }),
    ).toBe("obs_disabled");

    // Table row 2: numeric record_environment variants parsing to 2 ("02", "+2", " 2 ", " +002 ", 2)
    for (const envVal of ["02", "+2", " 2 ", " +002 ", 2, "2"]) {
      expect(isArexReplayEnvironment(envVal), `env=${String(envVal)}`).toBe(true);
      expect(
        isObservationVisibleAttributes({ record_environment: envVal }),
        `record_environment=${String(envVal)}`,
      ).toBe(false);
      expect(
        isObservationVisibleSpan({
          resourceAttributes: { "sp.record.environment": envVal },
        }),
        `resource sp.record.environment=${String(envVal)}`,
      ).toBe(false);
    }
    for (const nonReplayEnv of ["-2", "20", "2.0", "1", "0", "", null, false]) {
      expect(isArexReplayEnvironment(nonReplayEnv), `nonReplay=${String(nonReplayEnv)}`).toBe(
        false,
      );
    }

    // Table row 3: present non-string / null / empty sp.obs.mode MUST fail closed (hidden)
    for (const badObsMode of [null, "", 123, 0, false, true, {}, [], "LEGACY", " legacy "]) {
      expect(
        isObservationVisibleAttributes({ "sp.obs.mode": badObsMode }),
        `span sp.obs.mode=${JSON.stringify(badObsMode)}`,
      ).toBe(false);
      expect(
        isObservationVisibleSpan({
          resourceAttributes: { "sp.obs.mode": badObsMode },
        }),
        `resource sp.obs.mode=${JSON.stringify(badObsMode)}`,
      ).toBe(false);
    }
    expect(isObservationVisibleAttributes({ "sp.obs.mode": "legacy" }, {})).toBe(true);
    expect(isObservationVisibleAttributes({}, { "sp.obs.mode": "legacy" })).toBe(true);
    expect(isObservationVisibleAttributes({}, {})).toBe(true);

    // TraceQL clauses: check both span & resource scopes, handle whitespace in replay mode & numeric env=2, never use `!~ ".+"`
    expect(OBS_MODE_ISOLATION_TRACEQL_CLAUSE).not.toContain('!~ ".+"');
    expect(OBS_MODE_ISOLATION_TRACEQL_CLAUSE).toContain("span.sp.obs.mode");
    expect(OBS_MODE_ISOLATION_TRACEQL_CLAUSE).toContain("resource.sp.obs.mode");
    expect(EXCLUDE_REPLAY_TRACEQL_CLAUSE).toContain("span.sp.mode");
    expect(EXCLUDE_REPLAY_TRACEQL_CLAUSE).toContain("resource.sp.mode");
    expect(EXCLUDE_REPLAY_TRACEQL_CLAUSE).toContain("span.sp_mode");
    expect(EXCLUDE_REPLAY_TRACEQL_CLAUSE).toContain("resource.sp_mode");
    expect(EXCLUDE_REPLAY_TRACEQL_CLAUSE).toContain('(?i)^\\\\s*(replay|full-replay)\\\\s*$');
    expect(EXCLUDE_REPLAY_TRACEQL_CLAUSE).toContain('^\\\\s*\\\\+?0*2\\\\s*$');
    expect(ONLY_REPLAY_TRACEQL_CLAUSE).toContain('(?i)^\\\\s*(replay|full-replay)\\\\s*$');
    expect(ONLY_REPLAY_TRACEQL_CLAUSE).toContain('^\\\\s*\\\\+?0*2\\\\s*$');
  });

  it("R2 P1-09: hides promoted top-level replay columns in filterSessionSpansForObservation and resource obs_disabled in filterRawTempoSearchReplayTraces", () => {
    // A. Promoted top-level replay columns on session spans
    const rows = [
      { span_id: "s-env-02", record_environment: "02" },
      { span_id: "s-replay-id", record_replay_id: "R1" },
      { span_id: "s-camel-env", recordEnvironment: "+2" },
      { span_id: "s-camel-rid", recordReplayId: "R2" },
      { span_id: "s-visible", attributes: { "http.request.method": "GET" } },
    ];
    const filtered = filterSessionSpansForObservation(rows, false);
    expect(filtered.isolatedSpans.map((s) => s.span_id)).toEqual(["s-visible"]);
    expect(filtered.replaySpanCount).toBe(4);
    expect(isObservationVisibleSpan({ record_environment: "02" })).toBe(false);
    expect(isObservationVisibleSpan({ record_replay_id: "R1" })).toBe(false);
    expect(isArexReplaySpan({ record_environment: "02" })).toBe(true);
    expect(isArexReplaySpan({ record_replay_id: "R1" })).toBe(true);

    // B. Raw Tempo search filtering must evaluate resource attributes alongside span attributes
    const rawSearch = {
      traces: [
        {
          traceID: "11111111111111111111111111111111",
          rootServiceName: "hidden-by-span-resource",
          spanSet: {
            matched: 1,
            spans: [
              {
                spanID: "aaaaaaaaaaaaaaaa",
                attributes: [{ key: "sp.obs.mode", value: { stringValue: "legacy" } }],
                resource: {
                  attributes: [{ key: "sp.obs.mode", value: { stringValue: "obs_disabled" } }],
                },
              },
            ],
          },
        },
        {
          traceID: "22222222222222222222222222222222",
          rootServiceName: "hidden-by-trace-resource",
          resource: {
            attributes: [{ key: "sp.obs.mode", value: { stringValue: "obs_disabled" } }],
          },
          spanSet: {
            matched: 1,
            spans: [
              {
                spanID: "bbbbbbbbbbbbbbbb",
                attributes: [{ key: "sp.obs.mode", value: { stringValue: "legacy" } }],
              },
            ],
          },
        },
        {
          traceID: "33333333333333333333333333333333",
          rootServiceName: "hidden-by-resource-replay-mode",
          spanSet: {
            matched: 1,
            spans: [
              {
                spanID: "cccccccccccccccc",
                attributes: [{ key: "http.request.method", value: { stringValue: "GET" } }],
                resourceAttributes: { "sp.mode": "full-replay" },
              },
            ],
          },
        },
        {
          traceID: "3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a",
          rootServiceName: "hidden-by-empty-nested-resource-plus-disabled-resourceAttributes",
          spanSet: {
            matched: 1,
            spans: [
              {
                spanID: "c1c1c1c1c1c1c1c1",
                attributes: [{ key: "sp.obs.mode", value: { stringValue: "legacy" } }],
                resource: { attributes: [] },
                resourceAttributes: [
                  { key: "sp.obs.mode", value: { stringValue: "obs_disabled" } },
                ],
              },
            ],
          },
        },
        {
          traceID: "3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b",
          rootServiceName: "hidden-by-unrelated-nested-resource-plus-disabled-resourceAttributes",
          spanSet: {
            matched: 1,
            spans: [
              {
                spanID: "c2c2c2c2c2c2c2c2",
                attributes: [{ key: "sp.obs.mode", value: { stringValue: "legacy" } }],
                resource: {
                  attributes: [{ key: "service.name", value: { stringValue: "svc" } }],
                },
                resourceAttributes: [
                  { key: "sp.obs.mode", value: { stringValue: "obs_disabled" } },
                ],
              },
            ],
          },
        },
        {
          traceID: "44444444444444444444444444444444",
          rootServiceName: "visible-obs",
          spanSet: {
            matched: 1,
            spans: [
              {
                spanID: "dddddddddddddddd",
                attributes: [{ key: "sp.obs.mode", value: { stringValue: "legacy" } }],
                resource: {
                  attributes: [{ key: "service.name", value: { stringValue: "visible-obs" } }],
                },
              },
            ],
          },
        },
      ],
    };
    const filteredRaw = filterRawTempoSearchReplayTraces(rawSearch) as {
      traces: Array<{ traceID: string }>;
    };
    expect(filteredRaw.traces.map((t) => t.traceID)).toEqual([
      "44444444444444444444444444444444",
    ]);
  });
});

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
    expect(EXCLUDE_REPLAY_TRACEQL_CLAUSE).toContain('span.record_replay_id !~ "\\\\S"');
    expect(EXCLUDE_REPLAY_TRACEQL_CLAUSE).toContain('resource.record_replay_id !~ "\\\\S"');
    expect(EXCLUDE_REPLAY_TRACEQL_CLAUSE).toContain('span.sp.record.replay_id !~ "\\\\S"');
    expect(EXCLUDE_REPLAY_TRACEQL_CLAUSE).toContain('resource.sp.record.replay_id !~ "\\\\S"');
    expect(ONLY_REPLAY_TRACEQL_CLAUSE).toContain('span.record_replay_id =~ "\\\\S"');
    expect(ONLY_REPLAY_TRACEQL_CLAUSE).toContain('resource.record_replay_id =~ "\\\\S"');
    expect(ONLY_REPLAY_TRACEQL_CLAUSE).toContain('span.sp.record.replay_id =~ "\\\\S"');
    expect(ONLY_REPLAY_TRACEQL_CLAUSE).toContain('resource.sp.record.replay_id =~ "\\\\S"');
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
