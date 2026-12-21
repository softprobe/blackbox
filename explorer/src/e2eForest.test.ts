import { describe, expect, it } from "vitest";

import langchainFixture from "./fixtures/langchain-react-agent-spans.json";
import travelSessionFixture from "./fixtures/otel-travel-session-spans.json";
import {
  COLLAPSE_WHEN_SUBTREE_LARGER_THAN,
  allCollapsedIds,
  buildE2eForest,
  childSpans,
  httpFields,
  inferOrphanParentSpanId,
  initialCollapsedIds,
  isFoldableInternalSpan,
  parseSpanNodeId,
  parseTraceNodeId,
  resolveSpanSelection,
  shownChildCounts,
  spanNodeId,
  traceNodeId,
  uniqueSpans,
  visibleSpanIds,
  type E2eForest,
  type E2eSpanInput,
} from "./e2eForest";

function span(
  partial: Partial<E2eSpanInput> & Pick<E2eSpanInput, "span_id" | "name">,
): E2eSpanInput {
  return { trace_id: "trace", ...partial };
}

describe("session graph", () => {
  it("groups three operations under distinct traces and keeps each HTTP chain", () => {
    const spans = ["search", "book", "pay"].flatMap((traceId, index) => [
      span({
        trace_id: traceId,
        span_id: "browser",
        name: `POST ${traceId}`,
        start_time: `2026-01-01T00:00:0${index}Z`,
      }),
      span({ trace_id: traceId, span_id: "server", parent_span_id: "browser", name: "Java" }),
      span({ trace_id: traceId, span_id: "airline", parent_span_id: "server", name: "Airline" }),
    ]);
    const forest = buildE2eForest(spans);
    expect(forest.roots).toEqual(["search", "book", "pay"].map(traceNodeId));
    for (const traceId of ["search", "book", "pay"]) {
      expect(
        forest.nodes.find((node) => node.id === spanNodeId(traceId, "browser"))?.parentId,
      ).toBe(traceNodeId(traceId));
      expect(
        forest.nodes.find((node) => node.id === spanNodeId(traceId, "server"))?.parentId,
      ).toBe(spanNodeId(traceId, "browser"));
      expect(
        forest.nodes.find((node) => node.id === spanNodeId(traceId, "airline"))?.parentId,
      ).toBe(spanNodeId(traceId, "server"));
    }
  });

  it("deduplicates within a trace and never attaches a parent from another trace", () => {
    const rows = [
      span({ trace_id: "one", span_id: "parent", name: "first" }),
      span({ trace_id: "one", span_id: "parent", name: "duplicate" }),
      span({ trace_id: "two", span_id: "parent", name: "second" }),
      span({ trace_id: "three", span_id: "orphan", parent_span_id: "parent", name: "orphan" }),
    ];
    expect(uniqueSpans(rows)).toHaveLength(3);
    const orphan = buildE2eForest(rows).nodes.find(
      (node) => node.id === spanNodeId("three", "orphan"),
    );
    expect(orphan?.parentId).toBe(traceNodeId("three"));
  });

  it("resolves a selected span by trace and supports existing raw span links", () => {
    const first = span({ trace_id: "one", span_id: "same", name: "first" });
    const second = span({ trace_id: "two", span_id: "same", name: "second" });
    const id = spanNodeId("two", "same");
    expect(resolveSpanSelection([first, second], id)).toBe(second);
    expect(resolveSpanSelection([first, second], "same")).toBe(first);
    expect(parseSpanNodeId(id)).toEqual({ traceId: "two", spanId: "same" });
    expect(parseSpanNodeId("span:%FF:x")).toBeUndefined();
    expect(parseTraceNodeId(traceNodeId("one"))).toBe("one");
  });

  it("shows only the selected trace's direct children", () => {
    const spans = [
      span({ trace_id: "one", span_id: "p", name: "parent" }),
      span({ trace_id: "two", span_id: "p", name: "other parent" }),
      span({ trace_id: "one", span_id: "c", parent_span_id: "p", name: "child" }),
      span({ trace_id: "two", span_id: "c", parent_span_id: "p", name: "other child" }),
    ];
    expect(childSpans(spans, { traceId: "two", spanId: "p" }).map((item) => item.name)).toEqual([
      "other child",
    ]);
    expect(childSpans(spans, undefined, "one").map((item) => item.name)).toEqual(["parent"]);
  });

  it("renders request and response bodies from attributes and events", () => {
    const fields = httpFields(
      span({
        span_id: "one",
        name: "POST /search",
        attributes: {
          "http.request.method": "POST",
          "url.path": "/search",
          "http.request.body.content": '{"fromCity":"LHR"}',
        },
        events: [
          {
            name: "http.response",
            attributes: { "http.response.body.content": '{"flights":[]}' },
          },
        ],
      }),
    );
    expect(fields.requestBody).toBe('{"fromCity":"LHR"}');
    expect(fields.responseBody).toBe('{"flights":[]}');
    expect(fields.path).toBe("/search");
  });

  it("collapses and expands a large session without losing trace groups", () => {
    const spans = Array.from({ length: COLLAPSE_WHEN_SUBTREE_LARGER_THAN }, (_, index) =>
      span({
        span_id: `s${index}`,
        name: `span ${index}`,
        parent_span_id: index ? `s${index - 1}` : undefined,
      }),
    );
    const forest = buildE2eForest(spans);
    const collapsed = initialCollapsedIds(forest, "user_0");
    expect(collapsed).toEqual(allCollapsedIds(forest, "user_0"));
    expect(shownChildCounts(forest, "user_0").get("user_0")).toBe(1);
    expect(visibleSpanIds(forest, collapsed, "user_0").size).toBe(0);
    expect(visibleSpanIds(forest, new Set(), "user_0").size).toBe(spans.length + 1);
  });
});

describe("HTTP graph details", () => {
  it("keeps short body keys and reports HTTP failures", () => {
    const fields = httpFields(
      span({
        span_id: "request",
        name: "POST /api",
        status_code: "ERROR",
        attributes: {
          "http.request.body": '{"in":1}',
          "http.response.body": '{"err":true}',
          "http.status_code": "500",
        },
      }),
    );
    expect(fields.requestBody).toBe('{"in":1}');
    expect(fields.responseBody).toBe('{"err":true}');
    expect(fields.statusCode).toBe(500);
    expect(fields.error).toBe(true);
  });

  it("orders direct children by time, with missing times last", () => {
    const rows = [
      span({ span_id: "parent", name: "parent" }),
      span({
        span_id: "late",
        name: "late",
        parent_span_id: "parent",
        start_time: "2026-10-28T07:46:02Z",
      }),
      span({ span_id: "undated", name: "undated", parent_span_id: "parent" }),
      span({
        span_id: "early",
        name: "early",
        parent_span_id: "parent",
        start_time: "2026-10-28T07:46:01Z",
      }),
    ];
    expect(
      childSpans(rows, { traceId: "trace", spanId: "parent" }).map((row) => row.span_id),
    ).toEqual(["early", "late", "undated"]);
  });
});

describe("OTel causality, internal folding, Turn numbering, and multi-framework forests", () => {
  it("coalesces http_body, numbers Turn 1..7 under HTTP parents, folds agent_step/in queue/processing by default, and orders Turn 2 siblings chronologically on ses_fixture_travel_01", () => {
    const rawSpans: E2eSpanInput[] = travelSessionFixture.spans;
    expect(rawSpans).toHaveLength(54);

    const foldedForest = buildE2eForest(rawSpans);
    const expandedForest = buildE2eForest(rawSpans, { showInternalSpans: true });

    const expandedSpanNodes = expandedForest.nodes.filter((n) => n.kind === "span");
    expect(expandedSpanNodes).toHaveLength(46);
    expect(
      expandedSpanNodes.some((n) => n.title.includes("softprobe.http.body.capture")),
    ).toBe(false);
    expect(foldedForest.foldedInternalCount).toBe(13);
    expect(foldedForest.nodes.filter((n) => n.kind === "span")).toHaveLength(33);

    const turns = foldedForest.nodes.filter((n) => n.isTurn);
    expect(turns.map((t) => t.title)).toEqual([
      "Turn 1",
      "Turn 2",
      "Turn 3",
      "Turn 4",
      "Turn 5",
      "Turn 6",
      "Turn 7",
    ]);
    for (const turn of turns) {
      expect(turn.subtitle).not.toContain("0 steps");
      expect(turn.subtitle).toMatch(/LLM call/);
    }
    expect(turns[4]?.error).toBe(true);
    expect(turns[6]?.error).toBe(true);
    expect(turns[1]?.error).toBe(false);

    const turn2Trace = "10000000000000000000000000000006";
    const turn2Id = spanNodeId(turn2Trace, "100000000000002e");
    const turn2DirectKids = foldedForest.nodes.filter((n) => n.parentId === turn2Id);
    expect(
      turn2DirectKids.map((n) => (n.kind === "span" ? n.spanId : n.id)),
    ).toEqual([
      "100000000000002c",
      "100000000000002a",
      "1000000000000024",
    ]);
    expect(turn2DirectKids[0]?.subtitle).toContain("-> travel_search");

    const reversedForest = buildE2eForest([...rawSpans].reverse());
    expect(
      reversedForest.nodes
        .filter((n) => n.parentId === turn2Id)
        .map((n) => (n.kind === "span" ? n.spanId : n.id)),
    ).toEqual([
      "100000000000002c",
      "100000000000002a",
      "1000000000000024",
    ]);

    const foldedNames = foldedForest.nodes.map((n) => n.title);
    expect(foldedNames).not.toContain("step 1");
    expect(foldedNames).not.toContain("in queue");
    expect(foldedNames).not.toContain("processing");

    const rawNames = expandedForest.nodes.map((n) => n.title);
    expect(rawNames).toContain("step 1");
    expect(rawNames).toContain("in queue");
    expect(rawNames).toContain("processing");

    const airshoppingNode = foldedForest.nodes.find(
      (n) => n.id === spanNodeId(turn2Trace, "1000000000000026"),
    );
    expect(airshoppingNode?.title).toBe("POST /ndc/v21.3/airshopping");
    expect(airshoppingNode?.parentId).toBe(spanNodeId(turn2Trace, "1000000000000029"));
    expect(airshoppingNode?.identity?.displayBadge).toBe(
      "travel-ota -> ndc.example.test",
    );

    const allBadges = new Set(
      foldedForest.nodes
        .map((n) => n.identity?.displayBadge)
        .filter((b): b is string => Boolean(b)),
    );
    expect(allBadges).toContain("softprobe-web -> localhost:8431");
    expect(allBadges).toContain("softprobe-app");
    expect(allBadges).toContain("softprobe-app -> gcp.gemini");
    expect(allBadges).toContain("travel-ota");
    expect(allBadges).toContain("travel-ota -> ndc.example.test");
  });

  it("keeps LangGraph state-graph chain nodes visible by default and preserves parent_span_id in langchain-react-agent-spans.json", () => {
    const rawSpans: E2eSpanInput[] = langchainFixture.spans;
    const forest = buildE2eForest(rawSpans);

    expect(forest.foldedInternalCount).toBe(0);
    const traceId = rawSpans[0]!.trace_id;
    const titles = forest.nodes.filter((n) => n.kind === "span").map((n) => n.title);
    expect(titles).toContain("Turn 1");
    expect(titles).toContain("call_model");
    expect(titles).toContain("tools");
    expect(titles).toContain("multiply");

    const multiplyNode = forest.nodes.find(
      (n) => n.id === spanNodeId(traceId, "2000000000000004"),
    );
    expect(multiplyNode?.parentId).toBe(spanNodeId(traceId, "2000000000000005"));
  });

  it("labels nested opencode.turn spans as Sub-agent rather than top-level Turn 2", () => {
    const spans: E2eSpanInput[] = [
      span({
        trace_id: "tr-oc",
        span_id: "root-turn",
        name: "opencode.turn",
        span_type: "agent",
        start_time: "2026-11-12T10:00:00.000Z",
        end_time: "2026-11-12T10:00:10.000Z",
      }),
      span({
        trace_id: "tr-oc",
        span_id: "root-gen",
        parent_span_id: "root-turn",
        name: "opencode.generation",
        span_type: "generation",
        start_time: "2026-11-12T10:00:01.000Z",
        end_time: "2026-11-12T10:00:02.000Z",
      }),
      span({
        trace_id: "tr-oc",
        span_id: "task-dispatch",
        parent_span_id: "root-gen",
        name: "task",
        span_type: "tool",
        start_time: "2026-11-12T10:00:02.100Z",
        end_time: "2026-11-12T10:00:08.000Z",
        attributes: {
          "gen_ai.tool.name": "task",
          "sp.input": JSON.stringify({ subagent_type: "researcher" }),
        },
      }),
      span({
        trace_id: "tr-oc",
        span_id: "nested-turn",
        parent_span_id: "task-dispatch",
        name: "opencode.turn",
        span_type: "agent",
        start_time: "2026-11-12T10:00:02.200Z",
        end_time: "2026-11-12T10:00:07.800Z",
      }),
      span({
        trace_id: "tr-oc",
        span_id: "nested-gen",
        parent_span_id: "nested-turn",
        name: "opencode.generation",
        span_type: "generation",
        start_time: "2026-11-12T10:00:02.500Z",
        end_time: "2026-11-12T10:00:04.000Z",
      }),
    ];

    const forest = buildE2eForest(spans);
    const rootNode = forest.nodes.find((n) => n.id === spanNodeId("tr-oc", "root-turn"));
    const nestedNode = forest.nodes.find((n) => n.id === spanNodeId("tr-oc", "nested-turn"));

    expect(rootNode?.title).toBe("Turn 1");
    expect(rootNode?.isTurn).toBe(true);
    expect(nestedNode?.title).toBe("Sub-agent · researcher");
    expect(nestedNode?.kindLabel).toBe("Sub-agent");
    expect(nestedNode?.isTurn).toBe(false);
    expect(forest.nodes.filter((n) => n.isTurn)).toHaveLength(1);
  });

  it("enforces isFoldableInternalSpan structural rules across roots, leaves, SERVER/CLIENT, errors, and state-graph metadata", () => {
    const passThrough = span({
      span_id: "step-1",
      name: "step 1",
      span_type: "span",
      span_kind: "INTERNAL",
      attributes: { "gen_ai.operation.name": "agent_step" },
    });
    expect(isFoldableInternalSpan(passThrough, null, true, true)).toBe(true);
    expect(isFoldableInternalSpan(passThrough, null, false, true)).toBe(false);
    expect(isFoldableInternalSpan(passThrough, null, true, false)).toBe(false);

    expect(
      isFoldableInternalSpan(
        span({ ...passThrough, status_code: "ERROR" }),
        null,
        true,
        true,
      ),
    ).toBe(false);

    expect(
      isFoldableInternalSpan(
        span({
          ...passThrough,
          events: [{ name: "exception", attributes: { "exception.message": "boom" } }],
        }),
        null,
        true,
        true,
      ),
    ).toBe(false);

    expect(
      isFoldableInternalSpan(
        span({ ...passThrough, span_kind: "SERVER" }),
        null,
        true,
        true,
      ),
    ).toBe(false);

    expect(
      isFoldableInternalSpan(
        span({
          span_id: "lg-node",
          name: "router",
          span_type: "span",
          span_kind: "INTERNAL",
          attributes: { langgraph_node: "router" },
        }),
        null,
        true,
        true,
      ),
    ).toBe(false);

    expect(
      isFoldableInternalSpan(
        span({
          span_id: "db-span",
          name: "SELECT flights",
          span_type: "span",
          span_kind: "INTERNAL",
          attributes: { "db.system.name": "postgresql" },
        }),
        null,
        true,
        true,
      ),
    ).toBe(false);
  });

  it("prefers narrowest enclosing tool span over outer SERVER HTTP route in inferOrphanParentSpanId and survives cyclic parent_span_id", () => {
    const outerServer = span({
      trace_id: "tr-orphan",
      span_id: "http-server",
      name: "POST /api/chat",
      span_kind: "SERVER",
      start_time: "2026-11-12T12:00:00.000Z",
      end_time: "2026-11-12T12:00:10.000Z",
      attributes: { "http.request.method": "POST", "http.route": "/api/chat" },
    });
    const bodyCapture = span({
      trace_id: "tr-orphan",
      span_id: "http-body",
      parent_span_id: "http-server",
      name: "softprobe.http.body.capture",
      span_type: "http_body",
      start_time: "2026-11-12T12:00:02.000Z",
      end_time: "2026-11-12T12:00:03.000Z",
      attributes: { "http.request.method": "POST" },
    });
    const agentSpan = span({
      trace_id: "tr-orphan",
      span_id: "agent-1",
      parent_span_id: "http-server",
      name: "invoke_agent",
      span_type: "agent",
      start_time: "2026-11-12T12:00:00.050Z",
      end_time: "2026-11-12T12:00:09.900Z",
    });
    const toolSpan = span({
      trace_id: "tr-orphan",
      span_id: "tool-search",
      parent_span_id: "agent-1",
      name: "execute_tool flight_lookup",
      span_type: "tool",
      start_time: "2026-11-12T12:00:02.000Z",
      end_time: "2026-11-12T12:00:03.000Z",
    });
    const orphanBackend = span({
      trace_id: "tr-orphan",
      span_id: "obi-inventory",
      parent_span_id: "unexported-fetch-span",
      name: "GET /inventory",
      span_kind: "SERVER",
      start_time: "2026-11-12T12:00:02.100Z",
      end_time: "2026-11-12T12:00:02.800Z",
      attributes: { "http.request.method": "GET", "http.route": "/inventory" },
    });

    const rows = [outerServer, bodyCapture, agentSpan, toolSpan, orphanBackend];
    expect(inferOrphanParentSpanId(orphanBackend, rows)).toBe("tool-search");

    const forest = buildE2eForest(rows);
    const orphanNode = forest.nodes.find(
      (n) => n.id === spanNodeId("tr-orphan", "obi-inventory"),
    );
    expect(orphanNode?.parentId).toBe(spanNodeId("tr-orphan", "tool-search"));

    const cyclicSpans = [
      span({
        trace_id: "tr-cycle",
        span_id: "c1",
        parent_span_id: "c2",
        name: "first",
        start_time: "2026-11-12T12:00:00.000Z",
      }),
      span({
        trace_id: "tr-cycle",
        span_id: "c2",
        parent_span_id: "c1",
        name: "second",
        start_time: "2026-11-12T12:00:01.000Z",
      }),
      span({
        trace_id: "tr-cycle",
        span_id: "self",
        parent_span_id: "self",
        name: "self-loop",
        start_time: "2026-11-12T12:00:02.000Z",
      }),
    ];
    const cyclicForest = buildE2eForest(cyclicSpans);
    expect(visibleSpanIds(cyclicForest, new Set(), "user_0").size).toBe(4);

    const syntheticCyclicForest: E2eForest = {
      roots: ["trace:manual"],
      foldedInternalCount: 0,
      nodes: [
        {
          id: "trace:manual",
          kind: "trace",
          traceId: "manual",
          title: "Trace manual",
          subtitle: "",
          error: false,
          parentId: "span:manual:b",
        },
        {
          id: "span:manual:a",
          kind: "span",
          traceId: "manual",
          spanId: "a",
          title: "A",
          subtitle: "",
          error: false,
          parentId: "trace:manual",
          http: { error: false },
        },
        {
          id: "span:manual:b",
          kind: "span",
          traceId: "manual",
          spanId: "b",
          title: "B",
          subtitle: "",
          error: false,
          parentId: "span:manual:a",
          http: { error: false },
        },
      ],
    };
    expect(visibleSpanIds(syntheticCyclicForest, new Set(), "user_0").size).toBe(3);
  });

  it("renders pi.generation as LLM call and nested pi.turn as generic sub-agent in session graph", () => {
    const spans: E2eSpanInput[] = [
      span({
        trace_id: "tr-pi-forest",
        span_id: "turn-1",
        name: "pi.turn",
        span_type: "agent",
        service_name: "pi",
        start_time: "2026-12-07T10:00:00.000Z",
        attributes: { "sp.observation.type": "agent" },
      }),
      span({
        trace_id: "tr-pi-forest",
        span_id: "gen-1",
        parent_span_id: "turn-1",
        name: "pi.generation",
        span_type: "generation",
        service_name: "pi",
        start_time: "2026-12-07T10:00:01.000Z",
        attributes: { "sp.observation.type": "generation", "gen_ai.request.model": "claude-sonnet" },
      }),
      span({
        trace_id: "tr-pi-forest",
        span_id: "sub-turn",
        parent_span_id: "gen-1",
        name: "pi.turn",
        span_type: "agent",
        service_name: "pi",
        start_time: "2026-12-07T10:00:02.000Z",
        attributes: { "sp.observation.type": "agent" },
      }),
    ];
    const forest = buildE2eForest(spans);
    const genNode = forest.nodes.find((n) => n.id === spanNodeId("tr-pi-forest", "gen-1"));
    const subTurnNode = forest.nodes.find((n) => n.id === spanNodeId("tr-pi-forest", "sub-turn"));
    expect(genNode?.title).toBe("LLM call");
    expect(subTurnNode?.title).not.toContain("pi.turn");
  });
});
