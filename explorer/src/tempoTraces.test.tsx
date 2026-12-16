import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { applyRouteToSearchParams, defaultFilters, filtersToSearchParams, routeFromSearchParams } from "./api";
import { auditBlackboxSetupRepo, buildBlackboxSetupPrompt } from "./blackboxAgentSetup";
import { FIXTURE_BEARER_TOKEN } from "./devFixture";
import { preferredSessionViewMode } from "./sessionTrajectory";
import { Sidebar } from "./Sidebar";
import {
  appendAttributeToTraceQl,
  buildWaterfallRows,
  composeTraceQlQuery,
  computeRelativeTempoWindow,
  createTempoTagDiscovery,
  decodeOtlpIdToHex,
  decomposeTraceQlQuery,
  diagnoseTraceCorrelation,
  evaluateAgentTelemetryFallback,
  listTempoTags,
  listTempoTagValues,
  parseTempoSearchResponse,
  parseTempoTraceResponse,
  searchTempoTraces,
  tempoSpansToE2eInputs,
  validateTraceQl,
} from "./tempoApi";
import { TracesView } from "./TracesView";
import { ProductSessionListView } from "./ProductSessionListView";
import { TraceViewer } from "./TraceViewer";

describe("OBI setup template defense-in-depth headers", () => {
  it("includes W3C baggage and traceparent request header extraction in generated obi.yaml without breaking existing repo audits", () => {
    const prompt = buildBlackboxSetupPrompt({
      agentName: "checkout-web",
      framework: "web",
      environment: "production",
      ingestionKey: "spk_test_key",
    });
    expect(prompt).toContain("type: headers");
    expect(prompt).toContain("baggage");
    expect(prompt).toContain("traceparent");
    expect(prompt).not.toContain("session.id on OBI");

    const preExistingAudit = auditBlackboxSetupRepo(
      {
        "frontend/package.json": JSON.stringify({ dependencies: { "@softprobe/web-record": "^0.1.16" } }),
        "frontend/src/main.tsx": `import { RecordSdk } from "@softprobe/web-record"; RecordSdk.init({ ingestionKey: "spk_test_key", httpBodyCapture: { routes: [{ method: "POST", path: "/api/pay", redactJsonPaths: ["$.taxId"] }] } });`,
        "backend/app.ts": `const allow = "Content-Type, traceparent";`,
        "obi.yaml": `file_format: "1.0"\nextensions:\n  obi:\n    version: "2.0"\n    capture:\n      rules:\n        - match:\n            process:\n              open_ports: "8080"\n    instrumentation:\n      http:\n        payload_extraction:\n          enabled: [enrichment]\n          enrichment:\n            rules:\n              - action: obfuscate\n              - action: include\n      sql:\n        postgres:\n          buffer_size: 0\n    engine:\n      propagation:\n        context_propagation: headers\ntracer_provider:\n  processors:\n    - batch:\n        exporter:\n          otlp_http:\n            endpoint: "https://explorer.softprobe.ai/api/thelake/v1/traces"`,
      },
      {
        ingestionKey: "spk_test_key",
        backendPort: "8080",
        routes: ["/api/pay"],
        customRedactField: "taxId",
      },
    );
    expect(preExistingAudit.passed).toBe(true);
  });
});

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function hexToBase64(hex: string): string {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytesToBase64(bytes);
}

describe("Tempo OTLP decoding, HTTP body coalescing, TraceQL composition, and diagnostics", () => {
  it("decodes Base64 and hex OTLP trace/span IDs and treats all-zero parentSpanId as empty", () => {
    const rawTrace = Uint8Array.from([
      0x4b, 0xf9, 0x2f, 0x35, 0x77, 0xb3, 0x4d, 0xa6,
      0xa3, 0xce, 0x92, 0x9d, 0x0e, 0x0e, 0x47, 0x36,
    ]);
    const b64Trace = bytesToBase64(rawTrace);
    expect(decodeOtlpIdToHex(b64Trace, 16)).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(decodeOtlpIdToHex("4BF92F3577B34DA6A3CE929D0E0E4736", 16)).toBe(
      "4bf92f3577b34da6a3ce929d0e0e4736",
    );

    const rawSpan = Uint8Array.from([0x00, 0xf0, 0x67, 0xaa, 0x0b, 0xa9, 0x02, 0xb7]);
    expect(decodeOtlpIdToHex(bytesToBase64(rawSpan), 8)).toBe("00f067aa0ba902b7");
    expect(decodeOtlpIdToHex(bytesToBase64(new Uint8Array(8)), 8)).toBe("");
  });

  it("retains the IDs of spans matched by a TraceQL search", () => {
    const [summary] = parseTempoSearchResponse({
      traces: [
        {
          traceID: "4bf92f3577b34da6a3ce929d0e0e4736",
          spanSet: {
            matched: 1,
            spans: [{ spanID: "B1E5D8160829A35B" }],
          },
        },
      ],
    });

    expect(summary?.spanCount).toBe(1);
    expect(summary?.matchedSpanIds).toEqual(["b1e5d8160829a35b"]);
  });

  it("folds softprobe.http.body.capture onto parent HTTP spans, computes critical path, and classifies correlation health", () => {
    const traceHex = "4bf92f3577b34da6a3ce929d0e0e4736";
    const traceB64 = hexToBase64(traceHex);
    const rootB64 = hexToBase64("1111111111111111");
    const bodyHelperB64 = hexToBase64("2222222222222222");
    const serverB64 = hexToBase64("3333333333333333");

    const parsed = parseTempoTraceResponse(traceHex, {
      trace: {
        resourceSpans: [
          {
            resource: {
              attributes: [
                { key: "service.name", value: { stringValue: "travel-web" } },
              ],
            },
            scopeSpans: [
              {
                scope: { name: "@softprobe/web-record", version: "0.1.17" },
                spans: [
                  {
                    traceId: traceB64,
                    spanId: rootB64,
                    parentSpanId: "",
                    name: "POST /api/checkout",
                    kind: 3,
                    startTimeUnixNano: "1700000000000000000",
                    endTimeUnixNano: "1700000000120000000",
                    status: { code: 1 },
                    attributes: [
                      { key: "http.request.method", value: { stringValue: "POST" } },
                      { key: "url.path", value: { stringValue: "/api/checkout" } },
                      { key: "http.response.status_code", value: { intValue: "200" } },
                      { key: "sp.session.id", value: { stringValue: "ses_checkout_42" } },
                    ],
                  },
                  {
                    traceId: traceB64,
                    spanId: bodyHelperB64,
                    parentSpanId: rootB64,
                    name: "softprobe.http.body.capture",
                    kind: 1,
                    startTimeUnixNano: "1700000000001000000",
                    endTimeUnixNano: "1700000000119000000",
                    status: { code: 0 },
                    attributes: [
                      { key: "http.request.body.content", value: { stringValue: '{"flight":"SP101"}' } },
                      { key: "http.response.body.content", value: { stringValue: '{"bookingId":"BK9"}' } },
                    ],
                  },
                ],
              },
            ],
          },
          {
            resource: {
              attributes: [
                { key: "service.name", value: { stringValue: "checkout-api" } },
              ],
            },
            scopeSpans: [
              {
                scope: { name: "obi", version: "1.0.0" },
                spans: [
                  {
                    traceId: traceB64,
                    spanId: serverB64,
                    parentSpanId: rootB64,
                    name: "POST /api/checkout",
                    kind: 2,
                    startTimeUnixNano: "1700000000010000000",
                    endTimeUnixNano: "1700000000105000000",
                    status: { code: 2, message: "upstream timeout" },
                    attributes: [
                      { key: "http.request.method", value: { stringValue: "POST" } },
                      { key: "url.path", value: { stringValue: "/api/checkout" } },
                      { key: "http.response.status_code", value: { intValue: "504" } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    });

    expect(parsed.spans).toHaveLength(2);
    const clientSpan = parsed.spans.find((s) => s.spanId === "1111111111111111")!;
    expect(clientSpan.httpRequestBody).toBe('{"flight":"SP101"}');
    expect(clientSpan.httpResponseBody).toBe('{"bookingId":"BK9"}');
    expect(clientSpan.hasHttpBody).toBe(true);
    expect(diagnoseTraceCorrelation(parsed.spans)).toEqual({
      kind: "correlated",
      sessionId: "ses_checkout_42",
      source: "explicit_or_inferred",
    });

    const rows = buildWaterfallRows(parsed, new Set(), "");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.span.spanId).toBe("1111111111111111");
    expect(rows[0]!.depth).toBe(0);
    expect(rows[0]!.isCriticalPath).toBe(true);
    expect(rows[1]!.span.spanId).toBe("3333333333333333");
    expect(rows[1]!.depth).toBe(1);

    const e2eInputs = tempoSpansToE2eInputs(parsed.spans);
    expect(e2eInputs).toHaveLength(2);
    expect(e2eInputs[0]!.attributes?.["http.request.body.content"]).toBe('{"flight":"SP101"}');

    const orphanDiag = diagnoseTraceCorrelation([
      {
        ...parsed.spans[1]!,
        parentSpanId: "deadbeefcafebabe",
        spanAttributes: { "http.request.method": "POST" },
        resourceAttributes: { "service.name": "checkout-api" },
      },
    ]);
    expect(orphanDiag).toEqual({
      kind: "orphan_parent",
      orphanParentSpanId: "deadbeefcafebabe",
      rootSpanId: "3333333333333333",
      serviceName: "checkout-api",
    });

    const unassignedDiag = diagnoseTraceCorrelation([
      {
        ...parsed.spans[1]!,
        parentSpanId: null,
        spanAttributes: { "http.request.method": "GET" },
        resourceAttributes: { "service.name": "cron-worker" },
      },
    ]);
    expect(unassignedDiag).toEqual({ kind: "unassigned" });

    const attrHelperFolded = parseTempoTraceResponse("4bf92f3577b34da6a3ce929d0e0e4736", {
      trace: {
        resourceSpans: [
          {
            resource: {
              attributes: [{ key: "service.name", value: { stringValue: "travel-web" } }],
            },
            scopeSpans: [
              {
                scope: { name: "@softprobe/web-record" },
                spans: [
                  {
                    traceId: traceB64,
                    spanId: rootB64,
                    name: "POST /api/orders",
                    kind: 3,
                    startTimeUnixNano: "1700000000000000000",
                    endTimeUnixNano: "1700000000100000000",
                    status: { code: 1 },
                    attributes: [],
                  },
                  {
                    traceId: traceB64,
                    spanId: hexToBase64("2222222222222222"),
                    parentSpanId: rootB64,
                    name: "custom.body.helper",
                    kind: 1,
                    startTimeUnixNano: "1700000000001000000",
                    endTimeUnixNano: "1700000000099000000",
                    status: { code: 0 },
                    attributes: [
                      { key: "sp.observation.type", value: { stringValue: "http_body" } },
                      { key: "http.request.body.content", value: { stringValue: '{"sku":"A1"}' } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    expect(attrHelperFolded.spans).toHaveLength(1);
    expect(attrHelperFolded.spans[0]!.httpRequestBody).toBe('{"sku":"A1"}');
    expect(attrHelperFolded.spans[0]!.hasHttpBody).toBe(true);
  });

  it("validates TraceQL syntax and composes filter chips plus attribute pivots", () => {
    expect(validateTraceQl("")).toEqual({ ok: true, normalized: "{}" });
    expect(validateTraceQl("{ status = error }")).toEqual({ ok: true, normalized: "{ status = error }" });
    expect(validateTraceQl("{ status = error").ok).toBe(false);
    expect(validateTraceQl('{ resource.service.name = "unclosed }').ok).toBe(false);

    const composed = composeTraceQlQuery(
      {
        status: "errors",
        sessionState: "unassigned",
        serviceName: "checkout-api",
        agentName: "Travel OTA",
      },
      '{ .http.request.method = "POST" }',
    );
    expect(composed).toBe(
      '{ .http.request.method = "POST" && status = error && .sp.session.id !~ ".+" && resource.service.name = "checkout-api" && .agent.name = "Travel OTA" }',
    );
    expect(decomposeTraceQlQuery(composed)).toEqual({
      chips: {
        status: "errors",
        sessionState: "unassigned",
        serviceName: "checkout-api",
        agentName: "Travel OTA",
      },
      customQuery: '{ .http.request.method = "POST" }',
    });
    expect(decomposeTraceQlQuery('{ .sp.agent.name = "Legacy OTA" }')).toEqual({
      chips: {
        status: "all",
        sessionState: "all",
        serviceName: "",
        agentName: "Legacy OTA",
      },
      customQuery: "{}",
    });
    expect(decomposeTraceQlQuery('{ .sp.session.id !~ ".+" }')).toEqual({
      chips: {
        status: "all",
        sessionState: "unassigned",
        serviceName: "",
        agentName: "",
      },
      customQuery: "{}",
    });

    expect(appendAttributeToTraceQl("{}", "http.response.status_code", "504", "span")).toBe(
      "{ .http.response.status_code = 504 }",
    );
    expect(appendAttributeToTraceQl('{ status = error }', "service.name", "checkout-api", "resource")).toBe(
      '{ status = error && resource.service.name = "checkout-api" }',
    );
  });
});

describe("Explorer routing, Sidebar Traces item, smart Graph default, and Traces UI", () => {
  it("round-trips ?tab=traces and ?trace=<id>&span=<sid>&traceView=graph URLs", () => {
    const tabRoute = routeFromSearchParams(new URLSearchParams("tab=traces&tq=%7B+status+%3D+error+%7D"));
    expect(tabRoute).toEqual({
      kind: "tab",
      tab: "traces",
      tq: "{ status = error }",
    });
    const tabParams = applyRouteToSearchParams(filtersToSearchParams(defaultFilters()), tabRoute);
    expect(tabParams.get("tab")).toBe("traces");
    expect(tabParams.get("tq")).toBe("{ status = error }");

    const traceRoute = routeFromSearchParams(
      new URLSearchParams(
        "trace=4bf92f3577b34da6a3ce929d0e0e4736&span=1111111111111111&traceView=graph&tq=%7B%7D",
      ),
    );
    expect(traceRoute).toEqual({
      kind: "trace",
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "1111111111111111",
      traceView: "graph",
      tq: "{}",
    });
    const traceParams = applyRouteToSearchParams(filtersToSearchParams(defaultFilters()), traceRoute);
    expect(traceParams.get("trace")).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(traceParams.get("span")).toBe("1111111111111111");
    expect(traceParams.get("traceView")).toBe("graph");
  });

  it("defaults pure HTTP/OBI sessions to Graph (e2e) while keeping AI generation sessions on Trajectory", () => {
    expect(
      preferredSessionViewMode([
        { span_type: "http.client", attributes: { "http.request.method": "POST" } },
        { span_type: "http.server", attributes: { "http.request.method": "POST" } },
      ]),
    ).toBe("e2e");

    expect(
      preferredSessionViewMode([
        { span_type: "http.server", attributes: { "http.request.method": "POST" } },
        { span_type: "generation", attributes: { "sp.observation.type": "generation" } },
      ]),
    ).toBe("trajectory");

    expect(
      preferredSessionViewMode(
        [{ span_type: "http.server", attributes: { "http.request.method": "POST" } }],
        "trace",
      ),
    ).toBe("trace");
  });

  it("renders Sidebar Inspect -> Traces and accessible TracesView + TraceViewer markup", () => {
    const sidebarHtml = renderToStaticMarkup(
      createElement(Sidebar, {
        activeScreen: "traces",
        onNavigate: () => {},
      }),
    );
    expect(sidebarHtml).toContain('aria-label="Traces"');
    expect(sidebarHtml).toContain('aria-current="page"');

    const tracesHtml = renderToStaticMarkup(
      createElement(TracesView, {
        items: [
          {
            traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
            rootServiceName: "checkout-api",
            rootTraceName: "POST /api/checkout",
            startTimeUnixNano: "1700000000000000000",
            startTimeMs: 1700000000000,
            durationMs: 142,
            spanCount: 4,
            matchedSpanIds: [],
            errorCount: 1,
            services: [
              { name: "travel-web", spanCount: 1, errorCount: 0 },
              { name: "checkout-api", spanCount: 3, errorCount: 1 },
            ],
            sessionId: null,
            agentName: "Travel OTA",
            agentId: "travel-ota",
            orphanParentSpanId: "deadbeefcafebabe",
          },
        ],
        agents: [{ id: "travel-ota", name: "Travel OTA", framework: "web", environment: "production", capture: "receiving", lastCapture: null, slack: null }],
        knownTags: ["service.name", "sp.session.id", "http.response.status_code"],
        initialQuery: "{}",
        loading: false,
        error: null,
        onRunSearch: () => {},
        onOpenTrace: () => {},
        onOpenSession: () => {},
      }),
    );
    expect(tracesHtml).toContain("<search");
    expect(tracesHtml.toLowerCase()).toContain('autocorrect="off"');
    expect(tracesHtml.toLowerCase()).toContain('autocapitalize="none"');
    expect(tracesHtml).toContain('spellcheck="false"');
    expect(tracesHtml).toContain('role="region"');
    expect(tracesHtml).toContain('aria-sort="descending"');
    expect(tracesHtml.toLowerCase()).toContain("<time datetime=");
    expect(tracesHtml).toContain("POST /api/checkout");
    expect(tracesHtml).toContain("Orphan parent");

    const orphanDetail = parseTempoTraceResponse("4bf92f3577b34da6a3ce929d0e0e4736", {
      trace: {
        resourceSpans: [
          {
            resource: {
              attributes: [{ key: "service.name", value: { stringValue: "checkout-api" } }],
            },
            scopeSpans: [
              {
                scope: { name: "obi" },
                spans: [
                  {
                    traceId: hexToBase64("4bf92f3577b34da6a3ce929d0e0e4736"),
                    spanId: hexToBase64("3333333333333333"),
                    parentSpanId: hexToBase64("deadbeefcafebabe"),
                    name: "POST /api/checkout",
                    kind: 2,
                    startTimeUnixNano: "1700000000010000000",
                    endTimeUnixNano: "1700000000105000000",
                    status: { code: 2, message: "504 timeout" },
                    attributes: [
                      { key: "http.request.method", value: { stringValue: "POST" } },
                      { key: "url.path", value: { stringValue: "/api/checkout" } },
                      { key: "http.request.body.content", value: { stringValue: '{"cart":"c1"}' } },
                      { key: "http.response.body.content", value: { stringValue: '{"error":"timeout"}' } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    });

    const viewerHtml = renderToStaticMarkup(
      createElement(TraceViewer, {
        trace: orphanDetail,
        selectedSpanId: "3333333333333333",
        viewMode: "waterfall",
        onSelectSpan: () => {},
        onViewModeChange: () => {},
        onBack: () => {},
        onOpenSession: () => {},
        onFilterInTraceQl: () => {},
      }),
    );
    expect(viewerHtml).toContain('role="tablist"');
    expect(viewerHtml).toContain("Waterfall");
    expect(viewerHtml).toContain("Graph");
    expect(viewerHtml).toContain("Browser span missing");
    expect(viewerHtml).toContain("deadbeefcafebabe");
    expect(viewerHtml).toContain("Request");
    expect(viewerHtml).toContain("Response");
    expect(viewerHtml).toContain("Filter in TraceQL");
  });
});

describe("Onboarding trace fallback and Tempo queries", () => {
  it("reports actionable partial-telemetry guidance when OBI traces arrived without a Session ID", () => {
    const fallback = evaluateAgentTelemetryFallback("Travel OTA", [
      {
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        rootServiceName: "checkout-api",
        rootTraceName: "POST /api/checkout",
        startTimeUnixNano: "1700000000000000000",
        startTimeMs: 1700000000000,
        durationMs: 95,
        spanCount: 2,
        matchedSpanIds: [],
        errorCount: 0,
        services: [{ name: "checkout-api", spanCount: 2, errorCount: 0 }],
        sessionId: null,
        agentName: "Travel OTA",
        agentId: "travel-ota",
        orphanParentSpanId: "deadbeefcafebabe",
      },
    ]);
    expect(fallback).toContain("Backend traces are arriving");
    expect(fallback).toContain("Inspect -> Traces");
  });

  it("computes 15-second ceiling-bucketed relative Tempo windows strictly ahead of nowMs", () => {
    const click1 = computeRelativeTempoWindow(604_800, 1_700_000_001_200, 15);
    const click2 = computeRelativeTempoWindow(604_800, 1_700_000_004_900, 15);
    expect(click1).toEqual({
      startSec: 1_700_000_010 - 604_800,
      endSec: 1_700_000_010,
    });
    expect(click2).toEqual(click1);
    expect(click1.endSec * 1000).toBeGreaterThan(1_700_000_004_900);

    const exactBoundary = computeRelativeTempoWindow(3600, 1_700_000_010_000, 15);
    expect(exactBoundary.endSec).toBe(1_700_000_025);
    expect(exactBoundary.endSec * 1000).toBeGreaterThan(1_700_000_010_000);
    expect(exactBoundary.startSec).toBe(1_700_000_025 - 3600);

    const fallback = computeRelativeTempoWindow(0, 1_700_000_001_000, 0);
    expect(fallback.endSec).toBe(1_700_000_010);
    expect(fallback.endSec - fallback.startSec).toBe(3600);
  });

  it("passes start and end bounds on listTempoTags and listTempoTagValues while preserving AbortSignal overload", async () => {
    const seenUrls: string[] = [];
    const seenSignals: Array<AbortSignal | null | undefined> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        seenUrls.push(url);
        seenSignals.push(init?.signal);
        if (url.includes("/tag/")) {
          return new Response(
            JSON.stringify({ tagValues: ["checkout-api", { value: 200 }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            tagNames: ["sp.session.id", "service.name"],
            scopes: [{ tags: ["http.request.method", "service.name"] }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    try {
      const cfg = { baseUrl: "https://explorer.test", softprobeApiKey: FIXTURE_BEARER_TOKEN };
      const ac = new AbortController();
      const boundedTags = await listTempoTags(cfg, {
        startSec: 1_794_174_120,
        endSec: 1_794_778_920,
        signal: ac.signal,
      });
      expect(boundedTags).toEqual(["http.request.method", "service.name", "sp.session.id"]);
      expect(seenUrls[0]).toBe(
        "/api/search/tags?start=1794174120&end=1794778920",
      );
      expect(seenUrls[0]).not.toContain("/api/thelake");
      expect(seenSignals[0]).toBe(ac.signal);

      const legacyAc = new AbortController();
      await listTempoTags(cfg, legacyAc.signal);
      expect(seenUrls[1]).toBe("/api/search/tags");
      expect(seenSignals[1]).toBe(legacyAc.signal);

      const values = await listTempoTagValues(cfg, "service.name", {
        startSec: 1_794_174_120,
        endSec: 1_794_778_920,
      });
      expect(values).toEqual(["checkout-api", "200"]);
      expect(seenUrls[2]).toBe(
        "/api/search/tag/service.name/values?start=1794174120&end=1794778920",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("decouples Tempo tag discovery from rapid search aborts via createTempoTagDiscovery", async () => {
    let tagCalls = 0;
    let resolveSlowTags: ((value: Response) => void) | null = null;
    const searchAborts: boolean[] = [];
    let tagSignalAborted = false;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/search/tags")) {
          tagCalls += 1;
          init?.signal?.addEventListener("abort", () => {
            tagSignalAborted = true;
          });
          return new Promise<Response>((resolve) => {
            resolveSlowTags = resolve;
          });
        }
        return new Promise<Response>((resolve, reject) => {
          const sig = init?.signal;
          if (sig?.aborted) {
            searchAborts.push(true);
            reject(new DOMException("Aborted", "AbortError"));
            return;
          }
          const onAbort = () => {
            searchAborts.push(true);
            reject(new DOMException("Aborted", "AbortError"));
          };
          sig?.addEventListener("abort", onAbort, { once: true });
          setTimeout(() => {
            if (sig?.aborted) return;
            sig?.removeEventListener("abort", onAbort);
            searchAborts.push(false);
            resolve(
              new Response(
                JSON.stringify({
                  traces: [
                    {
                      traceID: "4bf92f3577b34da6a3ce929d0e0e4736",
                      rootServiceName: "checkout-api",
                      rootTraceName: "POST /api/checkout",
                      startTimeUnixNano: "1700000000000000000",
                      durationMs: 140,
                    },
                  ],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }, 15);
        });
      }),
    );

    try {
      const cfg = { baseUrl: "https://explorer.test", softprobeApiKey: FIXTURE_BEARER_TOKEN };
      const discovery = createTempoTagDiscovery();
      const windowBounds = computeRelativeTempoWindow(604_800, 1_794_778_923_000, 15);
      let activeSearchAbort: AbortController | null = null;
      const deliveredTags: string[][] = [];

      const clickPromises: Array<Promise<unknown>> = [];
      for (let i = 0; i < 6; i++) {
        activeSearchAbort?.abort();
        const ac = new AbortController();
        activeSearchAbort = ac;
        void discovery.ensureLoaded(cfg, "ws-staging", windowBounds, (tags) => {
          deliveredTags.push(tags);
        });
        const searchPromise = searchTempoTraces(
          cfg,
          {
            query: `{ status = error && .click = "${i}" }`,
            startSec: windowBounds.startSec,
            endSec: windowBounds.endSec,
            limit: 60,
          },
          ac.signal,
        ).catch(() => null);
        clickPromises.push(searchPromise);
      }

      const settledSearches = await Promise.all(clickPromises);
      expect(settledSearches.slice(0, 5)).toEqual([null, null, null, null, null]);
      expect(settledSearches[5]).toHaveLength(1);
      expect(searchAborts).toEqual([true, true, true, true, true, false]);
      expect(tagCalls).toBe(1);
      expect(tagSignalAborted).toBe(false);
      expect(deliveredTags).toHaveLength(0);

      expect(resolveSlowTags).not.toBeNull();
      resolveSlowTags!(
        new Response(
          JSON.stringify({ tagNames: ["status_code", "service.name"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

      await vi.waitFor(() => {
        expect(deliveredTags.length).toBeGreaterThanOrEqual(1);
      });
      expect(deliveredTags[0]).toEqual(["service.name", "status_code"]);

      const cached = await discovery.ensureLoaded(cfg, "ws-staging", windowBounds);
      expect(cached).toEqual(["service.name", "status_code"]);
      expect(tagCalls).toBe(1);

      discovery.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("retries Tempo tag discovery after failure or empty results and aborts on scope change or dispose", async () => {
    let callIdx = 0;
    let abortedSignals = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        callIdx += 1;
        const currentCall = callIdx;
        init?.signal?.addEventListener("abort", () => {
          abortedSignals += 1;
        });
        if (currentCall === 1) {
          return Promise.reject(new Error("transient network glitch"));
        }
        if (currentCall === 2) {
          return Promise.resolve(
            new Response(JSON.stringify({ tagNames: [] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        if (currentCall === 3) {
          return Promise.resolve(
            new Response(JSON.stringify({ tagNames: ["service.name"] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        return new Promise<Response>(() => {});
      }),
    );

    try {
      const cfg = { baseUrl: "https://explorer.test", softprobeApiKey: FIXTURE_BEARER_TOKEN };
      const discovery = createTempoTagDiscovery();
      const bounds = { startSec: 100, endSec: 200 };

      expect(await discovery.ensureLoaded(cfg, "ws-a", bounds)).toEqual([]);
      expect(await discovery.ensureLoaded(cfg, "ws-a", bounds)).toEqual([]);
      expect(await discovery.ensureLoaded(cfg, "ws-a", bounds)).toEqual(["service.name"]);
      expect(callIdx).toBe(3);

      void discovery.ensureLoaded(cfg, "ws-b", bounds);
      await vi.waitFor(() => {
        expect(callIdx).toBe(4);
      });
      discovery.dispose();
      expect(abortedSignals).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refreshes Tempo tags when activeRange widens from 24h to 7d while caching within the same workspace and range", async () => {
    const seenUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        seenUrls.push(url);
        const parsed = new URL(url, "https://explorer.test");
        const isWide =
          Number(parsed.searchParams.get("end")) - Number(parsed.searchParams.get("start")) ===
          604_800;
        return new Response(
          JSON.stringify({
            tagNames: isWide ? ["legacy.only.attr", "service.name"] : ["service.name"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    try {
      const cfg = { baseUrl: "https://explorer.test", softprobeApiKey: FIXTURE_BEARER_TOKEN };
      const discovery = createTempoTagDiscovery();
      const resolved: string[][] = [];

      const b24h = computeRelativeTempoWindow(86_400, 1_794_778_923_000, 15);
      await discovery.ensureLoaded(cfg, "ws-a:24h", b24h, (tags) => resolved.push(tags));
      await discovery.ensureLoaded(cfg, "ws-a:24h", b24h, (tags) => resolved.push(tags));
      expect(seenUrls).toHaveLength(1);
      expect(resolved.at(-1)).toEqual(["service.name"]);

      const b7d = computeRelativeTempoWindow(604_800, 1_794_778_923_000, 15);
      await discovery.ensureLoaded(cfg, "ws-a:7d", b7d, (tags) => resolved.push(tags));
      expect(seenUrls).toHaveLength(2);
      expect(resolved.at(-1)).toEqual(["legacy.only.attr", "service.name"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders shared TimeRangePicker in both ProductSessionListView and TracesView with consistent page-head", () => {
    const sessionsHtml = renderToStaticMarkup(
      createElement(ProductSessionListView, {
        items: [],
        findings: {},
        agents: [],
        range: "",
        from: "2026-11-10T01:00:00Z",
        to: "2026-11-10T03:00:00Z",
        agent: "",
        loading: false,
        truncated: false,
        onOpen: () => {},
        onRefresh: () => {},
        onRangeChange: () => {},
        onCustomRange: () => {},
        onAgentChange: () => {},
        onFindingStatesChange: () => {},
      }),
    );
    expect(sessionsHtml).toContain('class="trp"');
    expect(sessionsHtml).toContain('aria-haspopup="dialog"');
    expect(sessionsHtml).toContain("Custom");
    expect(sessionsHtml).toContain('aria-label="Session ID"');
    expect(sessionsHtml).toContain('placeholder="Session ID"');

    const tracesHtml = renderToStaticMarkup(
      createElement(TracesView, {
        items: [],
        agents: [],
        knownTags: [],
        timeRange: {
          kind: "custom",
          from: "2026-11-10T01:00:00Z",
          to: "2026-11-10T03:00:00Z",
        },
        loading: false,
        error: null,
        onRunSearch: () => {},
        onOpenTrace: () => {},
        onOpenSession: () => {},
      }),
    );
    expect(tracesHtml).toContain('class="page-head"');
    expect(tracesHtml).toContain('class="trp"');
    expect(tracesHtml).toContain('aria-haspopup="dialog"');
    expect(tracesHtml).toContain("Custom");
    expect(tracesHtml).not.toContain('class="traces-header"');
  });
});
