import { describe, expect, it } from "vitest";
import {
  EXCLUDE_REPLAY_TRACEQL_CLAUSE,
  OBS_MODE_ISOLATION_TRACEQL_CLAUSE,
  ONLY_REPLAY_TRACEQL_CLAUSE,
  applyReplayFilterToTraceQl,
  extractArexReplayMetadata,
  extractSpObsMode,
  filterSessionSpansForObservation,
  isArexReplayEnvironment,
  isArexReplayMode,
  isArexReplaySpan,
  isObservationVisibleAttributes,
  isObservationVisibleSpan,
  queryExplicitlyReferencesReplay,
} from "./spUnifiedTrace";
import {
  filterRawTempoSearchReplayTraces,
  filterTempoTraceReplaySpans,
  parseTempoSearchResponse,
  parseTempoTraceResponse,
} from "./tempoApi";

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
