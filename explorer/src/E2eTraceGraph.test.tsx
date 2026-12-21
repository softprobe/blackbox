import { Position, ReactFlowProvider } from "@xyflow/react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  E2eEdge,
  E2eNodeCard,
  E2eSpanDetails,
  E2eTraceGraph,
  USER_ID,
  layoutE2eGraph,
} from "./E2eTraceGraph";
import {
  buildE2eForest,
  childSpans,
  resolveSpanSelection,
  shownChildCounts,
  spanNodeId,
  visibleSpanIds,
  type E2eSpanInput,
} from "./e2eForest";
import langchainFixture from "./fixtures/langchain-react-agent-spans.json";
import travelSessionFixture from "./fixtures/otel-travel-session-spans.json";
import { TraceViewer } from "./TraceViewer";
import { parseTempoTraceResponse } from "./tempoApi";

const TURN2_TRACE = "10000000000000000000000000000006";
const TURN5_TRACE = "10000000000000000000000000000003";
const TURN7_TRACE = "10000000000000000000000000000001";

describe("E2eTraceGraph layout and toolbar", () => {
  it("lays out sibling spans in chronological top-to-bottom y order regardless of input array order", () => {
    const forwardSpans: E2eSpanInput[] = travelSessionFixture.spans;
    const reversedSpans: E2eSpanInput[] = [...forwardSpans].reverse();

    for (const input of [forwardSpans, reversedSpans]) {
      const forest = buildE2eForest(input);
      const collapsed = new Set<string>();
      const visible = visibleSpanIds(forest, collapsed, USER_ID);
      const counts = shownChildCounts(forest, USER_ID);
      const { nodes } = layoutE2eGraph(
        forest,
        visible,
        counts,
        collapsed,
        undefined,
        undefined,
        undefined,
        () => {},
      );

      const byId = new Map(nodes.map((node) => [node.id, node]));
      const llm1 = byId.get(spanNodeId(TURN2_TRACE, "100000000000002c"));
      const travelSearch = byId.get(spanNodeId(TURN2_TRACE, "100000000000002a"));
      const llm2 = byId.get(spanNodeId(TURN2_TRACE, "1000000000000024"));

      expect(llm1).toBeDefined();
      expect(travelSearch).toBeDefined();
      expect(llm2).toBeDefined();
      expect(llm1!.position.y).toBeLessThan(travelSearch!.position.y);
      expect(travelSearch!.position.y).toBeLessThan(llm2!.position.y);

      const tracePositions = forest.roots.map((rootId) => byId.get(rootId)!.position.y);
      for (let i = 1; i < tracePositions.length; i += 1) {
        expect(tracePositions[i - 1]!).toBeLessThan(tracePositions[i]!);
      }
    }
  });

  it("renders toolbar toggle, service/peer pills, and Blackbox E2E data-node-kind selectors", () => {
    const rawSpans: E2eSpanInput[] = travelSessionFixture.spans;
    const airshoppingId = spanNodeId(TURN2_TRACE, "1000000000000026");

    const foldedToolbar = renderToStaticMarkup(
      <ReactFlowProvider>
        <E2eTraceGraph
          spans={rawSpans}
          selectedId={airshoppingId}
          showInternalSpans={false}
          onSelect={() => {}}
          onOpenFullscreen={() => {}}
        />
      </ReactFlowProvider>,
    );

    expect(foldedToolbar).toContain('aria-label="Show internal spans"');
    expect(foldedToolbar).toContain('aria-pressed="false"');
    expect(foldedToolbar).toContain(">13<");
    expect(foldedToolbar).toContain('aria-label="Open graph in full screen"');

    const foldedForest = buildE2eForest(rawSpans, { showInternalSpans: false });
    const foldedVisible = visibleSpanIds(foldedForest, new Set(), USER_ID);
    const foldedLayout = layoutE2eGraph(
      foldedForest,
      foldedVisible,
      shownChildCounts(foldedForest, USER_ID),
      new Set(),
      airshoppingId,
      undefined,
      undefined,
      () => {},
    );
    const foldedCards = renderToStaticMarkup(
      <div>
        {foldedLayout.nodes.map((node) => (
          <E2eNodeCard key={node.id} data={node.data} />
        ))}
      </div>,
    );

    expect(foldedCards).toContain('data-node-kind="session"');
    expect(foldedCards).toContain(`data-node-kind="trace" data-trace-id="${TURN2_TRACE}"`);
    expect(foldedCards).toContain('data-node-kind="turn"');
    expect(foldedCards).toContain(
      `data-node-kind="span" data-trace-id="${TURN2_TRACE}" data-span-id="1000000000000026"`,
    );
    expect(foldedCards).toContain("softprobe-web -&gt; localhost:8431");
    expect(foldedCards).toContain("softprobe-app -&gt; gcp.gemini");
    expect(foldedCards).toContain("travel-ota -&gt; ndc.example.test");
    expect(foldedCards).toContain("-&gt; travel_search");
    expect(foldedCards).not.toContain("softprobe.http.body.capture");
    expect(foldedCards).not.toContain(">step 1<");

    const expandedToolbar = renderToStaticMarkup(
      <ReactFlowProvider>
        <E2eTraceGraph
          spans={rawSpans}
          selectedId={airshoppingId}
          showInternalSpans={true}
          onSelect={() => {}}
        />
      </ReactFlowProvider>,
    );
    expect(expandedToolbar).toContain('aria-pressed="true"');

    const rawForest = buildE2eForest(rawSpans, { showInternalSpans: true });
    const rawVisible = visibleSpanIds(rawForest, new Set(), USER_ID);
    const rawLayout = layoutE2eGraph(
      rawForest,
      rawVisible,
      shownChildCounts(rawForest, USER_ID),
      new Set(),
      airshoppingId,
      undefined,
      undefined,
      () => {},
    );
    const rawCards = renderToStaticMarkup(
      <div>
        {rawLayout.nodes.map((node) => (
          <E2eNodeCard key={node.id} data={node.data} />
        ))}
      </div>,
    );
    expect(rawCards).toContain(">step 1<");
    expect(rawCards).toContain(">in queue<");
    expect(rawCards).toContain(">processing<");
  });

  it("renders non-degenerate horizontal edges with the e2e edge type", () => {
    const forest = buildE2eForest(travelSessionFixture.spans);
    const visible = visibleSpanIds(forest, new Set(), USER_ID);
    const { edges } = layoutE2eGraph(
      forest,
      visible,
      shownChildCounts(forest, USER_ID),
      new Set(),
      undefined,
      undefined,
      undefined,
      () => {},
    );
    expect(edges.length).toBeGreaterThan(0);
    expect(edges.every((e) => e.type === "e2e")).toBe(true);

    const svg = renderToStaticMarkup(
      <svg>
        <E2eEdge
          id="a->b"
          source="a"
          target="b"
          sourceX={100}
          sourceY={200}
          targetX={200}
          targetY={200}
          sourcePosition={Position.Right}
          targetPosition={Position.Left}
        />
      </svg>,
    );
    expect(svg).toContain("200.05");
  });
});

describe("E2eSpanDetails drawer", () => {
  it("renders clean HTTP path title, peer target, route template, and Request/Response bodies on outbound NDC POST", () => {
    const spans: E2eSpanInput[] = travelSessionFixture.spans;
    const selected = resolveSpanSelection(
      spans,
      spanNodeId(TURN2_TRACE, "1000000000000026"),
    );
    const children = childSpans(spans, {
      traceId: TURN2_TRACE,
      spanId: "1000000000000026",
    });

    const html = renderToStaticMarkup(
      <E2eSpanDetails
        span={selected}
        children={children}
        sessionSpans={spans}
        onSelect={() => {}}
      />,
    );

    expect(html).toContain("POST /ndc/v21.3/airshopping");
    expect(html).toContain("travel-ota -&gt; ndc.example.test");
    expect(html).toContain("http · CLIENT");
    expect(html).toContain("Route template · /*/*/airshopping");
    expect(html).toContain("Request");
    expect(html).toContain("Response");
    expect(html).toContain("IATA_AirShoppingRQ");
    expect(html).toContain("IATA_AirShoppingRS");
    expect(html).toContain("Raw span");
  });

  it("renders coalesced Request and Response bodies on browser POST span without duplicate sidecar span", () => {
    const spans: E2eSpanInput[] = travelSessionFixture.spans;
    const selected = resolveSpanSelection(
      spans,
      spanNodeId(TURN2_TRACE, "100000000000002f"),
    );
    const children = childSpans(spans, {
      traceId: TURN2_TRACE,
      spanId: "100000000000002f",
    });

    const html = renderToStaticMarkup(
      <E2eSpanDetails
        span={selected}
        children={children}
        sessionSpans={spans}
        onSelect={() => {}}
      />,
    );

    expect(html).toContain(
      "POST /agent/api/sessions/ses_fixture_travel_01/messages",
    );
    expect(html).toContain("softprobe-web -&gt; localhost:8431");
    expect(html).toContain("SFO to SEA, Jan 14");
    expect(html).toContain("accepted");
    expect(children.some((c) => c.name === "softprobe.http.body.capture")).toBe(false);
  });

  it("renders prompt delta, tool_call output, system instructions, prior context, and cleaned Raw span on LLM generations", () => {
    const travelSpans: E2eSpanInput[] = travelSessionFixture.spans;
    const llm1 = resolveSpanSelection(
      travelSpans,
      spanNodeId(TURN2_TRACE, "100000000000002c"),
    );
    const llm2 = resolveSpanSelection(
      travelSpans,
      spanNodeId(TURN2_TRACE, "1000000000000024"),
    );

    const llm1Html = renderToStaticMarkup(
      <E2eSpanDetails
        span={llm1}
        children={[]}
        sessionSpans={travelSpans}
        onSelect={() => {}}
      />,
    );
    expect(llm1Html).toContain("LLM call · gemini-3.8-flash");
    expect(llm1Html).toContain("1 tool call");
    expect(llm1Html).toContain("travel_search");
    expect(llm1Html).toContain("System instructions");
    expect(llm1Html).not.toContain("sp.json:");

    const llm2Html = renderToStaticMarkup(
      <E2eSpanDetails
        span={llm2}
        children={[]}
        sessionSpans={travelSpans}
        onSelect={() => {}}
      />,
    );
    expect(llm2Html).toContain("prior context");
    expect(llm2Html).toContain("Prior conversation context");

    const lgSpans: E2eSpanInput[] = langchainFixture.spans;
    const lgTrace = lgSpans[0]!.trace_id;
    const lgGen = resolveSpanSelection(
      lgSpans,
      spanNodeId(lgTrace, "2000000000000002"),
    );
    const lgHtml = renderToStaticMarkup(
      <E2eSpanDetails
        span={lgGen}
        children={[]}
        sessionSpans={lgSpans}
        onSelect={() => {}}
      />,
    );
    expect(lgHtml).toContain("multiply");
    expect(lgHtml).toContain("What is 4 times 8? Use the multiply tool.");
    expect(lgHtml).toContain("4 times 8 is 32.");
  });

  it("renders Failed badge, Input, Error card, and Raw span exception event on failed tools", () => {
    const spans: E2eSpanInput[] = travelSessionFixture.spans;
    const failedBook = resolveSpanSelection(
      spans,
      spanNodeId(TURN5_TRACE, "1000000000000013"),
    );
    const bookHtml = renderToStaticMarkup(
      <E2eSpanDetails
        span={failedBook}
        children={[]}
        sessionSpans={spans}
        onSelect={() => {}}
      />,
    );
    expect(bookHtml).toContain("travel_book");
    expect(bookHtml).toContain("Failed");
    expect(bookHtml).toContain("Error");
    expect(bookHtml).toContain("exception");

    const failedOrder = resolveSpanSelection(
      spans,
      spanNodeId(TURN7_TRACE, "1000000000000003"),
    );
    const orderHtml = renderToStaticMarkup(
      <E2eSpanDetails
        span={failedOrder}
        children={[]}
        sessionSpans={spans}
        onSelect={() => {}}
      />,
    );
    expect(orderHtml).toContain("travel_order");
    expect(orderHtml).toContain("Failed");
    expect(orderHtml).toContain("Error");
    expect(orderHtml).toContain("exception");
  });

  it("renders Reasoning card and formatted retrievedDocuments on reasoning and retriever spans", () => {
    const reasoningSpan: E2eSpanInput = {
      trace_id: "tr-reason",
      span_id: "gen-reason",
      name: "chat claude-sonnet-4",
      span_type: "generation",
      service_name: "planner-agent",
      span_kind: "CLIENT",
      start_time: "2026-11-12T10:00:00.000Z",
      end_time: "2026-11-12T10:00:01.250Z",
      attributes: {
        "gen_ai.provider.name": "anthropic",
        "gen_ai.request.model": "claude-sonnet-4",
        "gen_ai.input.messages": JSON.stringify([
          { role: "user", parts: [{ type: "text", content: "Check baggage policy" }] },
        ]),
        "gen_ai.output.messages": JSON.stringify([
          {
            role: "assistant",
            parts: [
              { type: "reasoning", content: "Need to query airline baggage rules first." },
              { type: "text", content: "Carry-on baggage includes one cabin bag." },
            ],
          },
        ]),
      },
    };

    const reasoningHtml = renderToStaticMarkup(
      <E2eSpanDetails span={reasoningSpan} children={[]} onSelect={() => {}} />,
    );
    expect(reasoningHtml).toContain("Reasoning");
    expect(reasoningHtml).toContain("Need to query airline baggage rules first.");
    expect(reasoningHtml).toContain("planner-agent -&gt; anthropic");

    const retrieverSpan: E2eSpanInput = {
      trace_id: "tr-rag",
      span_id: "ret-1",
      name: "retrieve_baggage_docs",
      span_type: "span",
      service_name: "rag-worker",
      span_kind: "CLIENT",
      start_time: "2026-11-12T10:00:02.000Z",
      end_time: "2026-11-12T10:00:02.180Z",
      attributes: {
        "openinference.span.kind": "RETRIEVER",
        "db.system.name": "qdrant",
        "input.value": "AF cabin baggage allowance",
        "retrieval.documents.0.document.id": "doc-baggage",
        "retrieval.documents.0.document.score": "0.94",
        "retrieval.documents.0.document.content": "Air France allows 1 hand baggage up to 12 kg.",
      },
    };

    const retrieverHtml = renderToStaticMarkup(
      <E2eSpanDetails span={retrieverSpan} children={[]} onSelect={() => {}} />,
    );
    expect(retrieverHtml).toContain("rag-worker -&gt; qdrant");
    expect(retrieverHtml).toContain("#doc-baggage score=0.94");
    expect(retrieverHtml).toContain("Air France allows 1 hand baggage up to 12 kg.");
  });

  it("renders service color mode switcher and node service tone attributes", () => {
    const rawSpans: E2eSpanInput[] = travelSessionFixture.spans;
    const html = renderToStaticMarkup(
      <ReactFlowProvider>
        <E2eTraceGraph spans={rawSpans} onSelect={() => {}} />
      </ReactFlowProvider>,
    );

    expect(html).toContain('data-service-color-mode="tint"');
    expect(html).toContain('aria-label="Service color mode"');
    expect(html).toContain(">Off<");
    expect(html).toContain(">Soft tint<");
    expect(html).toContain(">Left stripe<");
    expect(html).toContain(">Tint + stripe<");

    const knownServiceHtml = renderToStaticMarkup(
      <E2eNodeCard
        data={{
          kind: "span",
          traceId: "t1",
          spanId: "s1",
          title: "GET /flights",
          subtitle: "12 ms",
          serviceName: "travel-ota-web",
          serviceBadge: "travel-ota-web",
          error: false,
          selected: false,
          user: false,
          childCount: 0,
          collapsed: false,
        }}
      />,
    );
    expect(knownServiceHtml).toContain('data-node-service-tone="indigo"');

    const unknownServiceHtml = renderToStaticMarkup(
      <E2eNodeCard
        data={{
          kind: "span",
          traceId: "t1",
          spanId: "s2",
          title: "Internal",
          subtitle: "2 ms",
          serviceName: "unknown-service",
          error: false,
          selected: false,
          user: false,
          childCount: 0,
          collapsed: false,
        }}
      />,
    );
    expect(unknownServiceHtml).not.toContain("data-node-service-tone=");
  });

  it("renders softprobe.ui.action spans with UI badge, human-readable action title, and structured sp-ui-action-1 payload in E2eSpanDetails", () => {
    const uiPayload = {
      schema: "sp-ui-action-1",
      index: 0,
      verb: "fill",
      summary: 'fill textbox "Email address"',
      startPath: "/login",
      endPath: "/login",
      target: { role: "textbox", name: "Email address" },
    };
    const uiSpan: E2eSpanInput = {
      trace_id: "tr-ui-drawer",
      span_id: "ui-act-0",
      name: "softprobe.ui.action",
      span_type: "span",
      span_kind: "INTERNAL",
      start_time: "2026-11-21T12:00:00.000Z",
      end_time: "2026-11-21T12:00:00.035Z",
      attributes: {
        "sp.observation.type": "ui_action",
        "sp.ui.action.schema": "sp-ui-action-1",
        "sp.ui.action.index": "0",
        "sp.ui.action.verb": "fill",
        "sp.ui.action.summary": 'fill textbox "Email address"',
        "sp.ui.action.start_path": "/login",
        "sp.ui.action.end_path": "/login",
        "sp.ui.action.payload": `sp.json:${JSON.stringify(uiPayload)}`,
      },
    };
    const postChild: E2eSpanInput = {
      trace_id: "tr-ui-drawer",
      span_id: "post-login",
      parent_span_id: "ui-act-0",
      name: "POST",
      span_type: "span",
      span_kind: "CLIENT",
      start_time: "2026-11-21T12:00:00.010Z",
      end_time: "2026-11-21T12:00:00.090Z",
      attributes: {
        "http.request.method": "POST",
        "url.full": "http://127.0.0.1:4310/api/auth/login",
      },
    };

    const forest = buildE2eForest([uiSpan, postChild]);
    const uiNode = forest.nodes.find(
      (n) => n.id === spanNodeId("tr-ui-drawer", "ui-act-0"),
    );
    expect(uiNode).toMatchObject({
      kind: "span",
      kindLabel: "UI",
      title: 'fill textbox "Email address"',
    });
    expect(uiNode?.identity).toMatchObject({
      domain: "ui",
      displayBadge: "UI",
    });

    const drawerHtml = renderToStaticMarkup(
      <E2eSpanDetails
        span={uiSpan}
        children={[postChild]}
        sessionSpans={[uiSpan, postChild]}
        onSelect={() => {}}
      />,
    );
    expect(drawerHtml).toContain("fill textbox &quot;Email address&quot;");
    expect(drawerHtml).toContain(">UI<");
    expect(drawerHtml).toContain("ui · INTERNAL");
    expect(drawerHtml).toContain("sp-ui-action-1");
    expect(drawerHtml).toContain("POST /api/auth/login");
    expect(drawerHtml).not.toContain("Select a child span below to inspect its payload.");
  });

  it("renders iOS/Android platform and Host Agent/OTel SDK provenance badges on mobile ui_action spans without changing node dimensions", () => {
    const iosSpan: E2eSpanInput = {
      trace_id: "tr-mobile-graph",
      span_id: "mob-act-1",
      name: "softprobe.ui.action",
      span_type: "ui_action",
      service_name: "com.acme.ios",
      start_time: "2026-11-22T10:00:00.000Z",
      end_time: "2026-11-22T10:00:00.080Z",
      attributes: {
        "sp.observation.type": "ui_action",
        "sp.platform": "ios",
        "sp.ui.action.source": "otel_sdk",
        "sp.ui.action.summary": 'tap button "Book flight"',
      },
    };
    const androidSpan: E2eSpanInput = {
      trace_id: "tr-mobile-graph",
      span_id: "mob-act-2",
      parent_span_id: "mob-act-1",
      name: "softprobe.ui.action",
      span_type: "ui_action",
      service_name: "com.acme.android",
      start_time: "2026-11-22T10:00:01.000Z",
      end_time: "2026-11-22T10:00:01.090Z",
      attributes: {
        "sp.observation.type": "ui_action",
        "sp.ui.action.payload": `sp.json:${JSON.stringify({
          schemaVersion: "sp-ui-action-1",
          platform: "android",
          captureSource: "host_agent",
        })}`,
        "sp.ui.action.summary": 'fill secret "PASSWORD" into textbox "Password"',
      },
    };

    const forest = buildE2eForest([iosSpan, androidSpan]);
    const counts = shownChildCounts(forest, USER_ID);
    const visible = visibleSpanIds(forest, new Set(), USER_ID);
    const laidOut = layoutE2eGraph(
      forest,
      visible,
      counts,
      new Set(),
      undefined,
      undefined,
      undefined,
      () => {},
    );

    const iosNode = laidOut.nodes.find((n) => n.id === spanNodeId("tr-mobile-graph", "mob-act-1"));
    const androidNode = laidOut.nodes.find(
      (n) => n.id === spanNodeId("tr-mobile-graph", "mob-act-2"),
    );
    expect(iosNode?.width).toBe(252);
    expect(iosNode?.height).toBe(86);
    expect(iosNode?.data.uiPlatformBadge).toBe("iOS");
    expect(iosNode?.data.uiCaptureSourceBadge).toBe("OTel SDK");
    expect(androidNode?.data.uiPlatformBadge).toBe("Android");
    expect(androidNode?.data.uiCaptureSourceBadge).toBe("Host Agent");

    const cardHtml = renderToStaticMarkup(<E2eNodeCard data={iosNode!.data} />);
    expect(cardHtml).toContain(">UI<");
    expect(cardHtml).toContain(">iOS<");
    expect(cardHtml).toContain(">OTel SDK<");

    const detailsHtml = renderToStaticMarkup(
      <E2eSpanDetails
        span={androidSpan}
        children={[]}
        sessionSpans={[iosSpan, androidSpan]}
        onSelect={() => {}}
      />,
    );
    expect(detailsHtml).toContain(">UI<");
    expect(detailsHtml).toContain(">Android<");
    expect(detailsHtml).toContain(">Host Agent<");
  });

  it("R1 P1-10A/B: never renders suppressed payloads or disabled/omitted legacy headers in E2eSpanDetails or TraceViewer", () => {
    // 1. Suppressed span with raw body in attributes, resource_attributes, and events
    const suppressedSpan: E2eSpanInput = {
      trace_id: "cccccccccccccccccccccccccccccccc",
      span_id: "1111111111111111",
      parent_span_id: null,
      name: "POST /secret",
      span_type: "http.server",
      service_name: "vault-api",
      start_time: "2026-12-20T00:00:00.000Z",
      end_time: "2026-12-20T00:00:00.050Z",
      status_code: "OK",
      http_request_body: "ENCRYPTED_PHYSICAL_LEAK",
      attributes: {
        "http.request.method": "POST",
        "url.path": "/secret",
        "payload.capture": "policy_suppressed",
        "sp.http.request.body": "ENCRYPTED_NEVER_SHOW",
        "http.request.header.authorization": "sp.json:BEARER_LEAK",
      },
      resource_attributes: {
        "service.name": "vault-api",
        "sp.http.request.body": "RES_SECRET_LEAK",
      },
      events: [
        {
          name: "http.request",
          attributes: {
            "http.request.body": "EVENT_SECRET_LEAK",
            "http.request.headers": '{"authorization":"EVENT_HDR_LEAK"}',
          },
        },
      ],
    };
    const suppressedHtml = renderToStaticMarkup(
      <E2eSpanDetails
        span={suppressedSpan}
        children={[]}
        sessionSpans={[suppressedSpan]}
        onSelect={() => {}}
      />,
    );
    for (const secret of [
      "ENCRYPTED_PHYSICAL_LEAK",
      "ENCRYPTED_NEVER_SHOW",
      "BEARER_LEAK",
      "RES_SECRET_LEAK",
      "EVENT_SECRET_LEAK",
      "EVENT_HDR_LEAK",
    ]) {
      expect(suppressedHtml).not.toContain(secret);
    }
    expect(suppressedHtml).toContain("Request body suppressed by capture policy.");

    // 2. Absent body + headers disabled/omitted must NOT fall back to legacy http.request.header.* attributes
    const disabledHeadersSpan: E2eSpanInput = {
      trace_id: "cccccccccccccccccccccccccccccccc",
      span_id: "2222222222222222",
      parent_span_id: null,
      name: "GET /headers-off",
      span_type: "http.server",
      service_name: "vault-api",
      start_time: "2026-12-20T00:00:00.000Z",
      end_time: "2026-12-20T00:00:00.050Z",
      status_code: "OK",
      attributes: {
        "http.request.method": "GET",
        "url.path": "/headers-off",
        "payload.headers.capture": "disabled",
        "http.request.header.x-secret": "sp.json:LEAKED_REQ_HEADER",
        "http.response.header.set-cookie": "LEAKED_RESP_HEADER",
      },
      events: [],
    };
    const disabledHeadersHtml = renderToStaticMarkup(
      <E2eSpanDetails
        span={disabledHeadersSpan}
        children={[]}
        sessionSpans={[disabledHeadersSpan]}
        onSelect={() => {}}
      />,
    );
    expect(disabledHeadersHtml).not.toContain("LEAKED_REQ_HEADER");
    expect(disabledHeadersHtml).not.toContain("LEAKED_RESP_HEADER");

    // 3. TraceViewer raw inspector also hides suppressed values even if passed directly
    const parsedTrace = parseTempoTraceResponse("cccccccccccccccccccccccccccccccc", {
      batches: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: "vault-api" } },
              { key: "sp.http.request.body", value: { stringValue: "RES_SECRET_LEAK" } },
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "cccccccccccccccccccccccccccccccc",
                  spanId: "1111111111111111",
                  name: "POST /secret",
                  kind: 2,
                  startTimeUnixNano: "1710000000000000000",
                  endTimeUnixNano: "1710000000050000000",
                  attributes: [
                    { key: "http.request.method", value: { stringValue: "POST" } },
                    { key: "payload.capture", value: { stringValue: "policy_suppressed" } },
                    { key: "sp.http.request.body", value: { stringValue: "ENCRYPTED_NEVER_SHOW" } },
                  ],
                  events: [
                    {
                      name: "http.request",
                      timeUnixNano: "1710000000010000000",
                      attributes: [
                        { key: "http.request.body", value: { stringValue: "EVENT_SECRET_LEAK" } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const viewerHtml = renderToStaticMarkup(
      <TraceViewer
        trace={parsedTrace}
        selectedSpanId="1111111111111111"
        viewMode="waterfall"
        onSelectSpan={() => {}}
        onViewModeChange={() => {}}
        onBack={() => {}}
        onOpenSession={() => {}}
        onFilterInTraceQl={() => {}}
      />,
    );
    expect(viewerHtml).not.toContain("ENCRYPTED_NEVER_SHOW");
    expect(viewerHtml).not.toContain("RES_SECRET_LEAK");
    expect(viewerHtml).not.toContain("EVENT_SECRET_LEAK");
    expect(viewerHtml).toContain("Request body suppressed by capture policy.");
  });

  it("renders pi.turn as Agent Turn and pi.generation as LLM call with plum service tone", () => {
    const turnSpan: E2eSpanInput = {
      trace_id: "tr-pi-graph",
      span_id: "pi-turn-1",
      name: "pi.turn",
      span_type: "agent",
      service_name: "pi",
      start_time: "2026-12-07T10:00:00.000Z",
      end_time: "2026-12-07T10:00:02.000Z",
      attributes: { "sp.observation.type": "agent" },
    };
    const genSpan: E2eSpanInput = {
      trace_id: "tr-pi-graph",
      span_id: "pi-gen-1",
      parent_span_id: "pi-turn-1",
      name: "pi.generation",
      span_type: "generation",
      service_name: "pi",
      start_time: "2026-12-07T10:00:00.200Z",
      end_time: "2026-12-07T10:00:01.800Z",
      attributes: { "sp.observation.type": "generation" },
    };
    const turnDetails = renderToStaticMarkup(
      <E2eSpanDetails
        span={turnSpan}
        children={[genSpan]}
        sessionSpans={[turnSpan, genSpan]}
        onSelect={() => {}}
      />,
    );
    expect(turnDetails).toContain("Agent Turn");
    expect(turnDetails).toContain("LLM call");
    expect(turnDetails).not.toContain(">pi.turn<");
    expect(turnDetails).not.toContain(">pi.generation<");

    const forest = buildE2eForest([turnSpan, genSpan]);
    const counts = shownChildCounts(forest, USER_ID);
    const visible = visibleSpanIds(forest, new Set(), USER_ID);
    const laidOut = layoutE2eGraph(
      forest,
      visible,
      counts,
      new Set(),
      undefined,
      undefined,
      undefined,
      () => {},
    );
    const genNode = laidOut.nodes.find((n) => n.id === spanNodeId("tr-pi-graph", "pi-gen-1"));
    expect(genNode?.data.title).toBe("LLM call");
    const cardHtml = renderToStaticMarkup(<E2eNodeCard data={genNode!.data} />);
    expect(cardHtml).toContain('data-service-tone="plum"');
  });
});
