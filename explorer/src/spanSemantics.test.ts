import { describe, expect, it } from "vitest";

import type { SessionDetail, SpanDetail, SpanSummary } from "./api";
import langchainFixture from "./fixtures/langchain-react-agent-spans.json";
import travelSessionFixture from "./fixtures/otel-travel-session-spans.json";
import {
  coalesceHttpBodySpans,
  computePromptDelta,
  computeSessionPromptDeltas,
  effectiveSpanType,
  extractUiActionSemantics,
  formatHttpSpanDisplayTitle,
  formatUiCaptureSourceBadge,
  formatUiPlatformBadge,
  normalizeSpanPayload,
  parseJsonAttr,
  resolveComponentIdentity,
  resolveSpanIdentities,
  stripSpJsonPrefix,
  type CanonicalMessage,
} from "./spanSemantics";

function makeSpan(
  partial: Partial<SpanDetail> & Pick<SpanSummary, "span_id" | "name">,
): SpanDetail {
  return {
    trace_id: "tr-default",
    span_type: "span",
    start_time: "2026-10-01T10:00:00.000Z",
    end_time: "2026-10-01T10:00:01.000Z",
    status_code: "UNSET",
    attributes: {},
    events: [],
    ...partial,
  };
}

describe("spanSemantics", () => {
  describe("stripSpJsonPrefix and parseJsonAttr", () => {
    it("strips leading sp.json: prefixes before parsing arrays and objects", () => {
      expect(stripSpJsonPrefix('sp.json:["stop"]')).toBe('["stop"]');
      expect(parseJsonAttr('sp.json:["stop"]')).toEqual(["stop"]);
      expect(parseJsonAttr('sp.json:{"origin":"CDG","destination":"AMS"}')).toEqual({
        origin: "CDG",
        destination: "AMS",
      });
      expect(parseJsonAttr("not-json")).toBeNull();
    });
  });

  describe("effectiveSpanType", () => {
    it("derives canonical observation types across OTel GenAI, OpenInference, OpenLLMetry, Vercel AI, and http_body", () => {
      expect(
        effectiveSpanType(
          makeSpan({ span_id: "b1", name: "softprobe.http.body.capture", span_type: "span" }),
        ),
      ).toBe("http_body");

      expect(
        effectiveSpanType(
          makeSpan({
            span_id: "o1",
            name: "chat gemini-2.5-pro",
            span_type: "span",
            attributes: { "gen_ai.operation.name": "chat" },
          }),
        ),
      ).toBe("generation");

      expect(
        effectiveSpanType(
          makeSpan({
            span_id: "o2",
            name: "execute_tool search",
            span_type: "span",
            attributes: { "gen_ai.operation.name": "execute_tool" },
          }),
        ),
      ).toBe("tool");

      expect(
        effectiveSpanType(
          makeSpan({
            span_id: "o3",
            name: "invoke_agent planner",
            span_type: "span",
            attributes: { "gen_ai.operation.name": "invoke_agent" },
          }),
        ),
      ).toBe("agent");

      expect(
        effectiveSpanType(
          makeSpan({
            span_id: "oi1",
            name: "VectorStoreRetriever",
            span_type: "span",
            attributes: { "openinference.span.kind": "RETRIEVER" },
          }),
        ),
      ).toBe("retriever");

      expect(
        effectiveSpanType(
          makeSpan({
            span_id: "oi2",
            name: "OpenAI",
            span_type: "span",
            attributes: { "openinference.span.kind": "LLM" },
          }),
        ),
      ).toBe("generation");

      expect(
        effectiveSpanType(
          makeSpan({
            span_id: "tl1",
            name: "workflow.booking",
            span_type: "span",
            attributes: { "traceloop.span.kind": "workflow" },
          }),
        ),
      ).toBe("chain");

      expect(
        effectiveSpanType(
          makeSpan({
            span_id: "va1",
            name: "ai.streamText.doStream",
            span_type: "span",
            attributes: { "ai.operationId": "ai.streamText.doStream" },
          }),
        ),
      ).toBe("generation");

      expect(
        effectiveSpanType(
          makeSpan({
            span_id: "va2",
            name: "ai.toolCall",
            span_type: "span",
            attributes: { "ai.operationId": "ai.toolCall" },
          }),
        ),
      ).toBe("tool");
    });
  });

  describe("normalizeSpanPayload across multi-framework dialects", () => {
    it("normalizes pure OTel GenAI v1.37+ inference details events with reasoning, text content, tool_call, and tool_call_response", () => {
      const gen = makeSpan({
        span_id: "otel-event-gen",
        name: "chat claude-4-sonnet",
        span_type: "span",
        attributes: {
          "gen_ai.operation.name": "chat",
        },
        events: [
          {
            name: "gen_ai.client.inference.operation.details",
            attributes: {
              "gen_ai.system_instructions": 'sp.json:[{"type":"text","content":"Always verify flight dates."}]',
              "gen_ai.input.messages": JSON.stringify([
                {
                  role: "user",
                  parts: [
                    { type: "text", content: "Book AF1240 for Alice" },
                    { type: "uri", modality: "image", mime_type: "image/png", uri: "https://example.com/passport.png" },
                  ],
                },
                {
                  role: "assistant",
                  parts: [
                    {
                      type: "tool_call",
                      id: "call_seat_1",
                      name: "travel_seat_map",
                      arguments: { flightId: "AF1240" },
                    },
                  ],
                },
                {
                  role: "tool",
                  parts: [
                    {
                      type: "tool_call_response",
                      id: "call_seat_1",
                      name: "travel_seat_map",
                      response: { seats: ["12A", "12B"] },
                    },
                  ],
                },
              ]),
              "gen_ai.output.messages": JSON.stringify([
                {
                  role: "assistant",
                  parts: [
                    { type: "reasoning", content: "Seat 12A is an available window seat." },
                    {
                      type: "tool_call",
                      id: "call_book_1",
                      name: "travel_book",
                      arguments: { flightId: "AF1240", seat: "12A" },
                    },
                    { type: "text", content: "Reserving seat 12A now." },
                  ],
                  finish_reason: "tool_calls",
                },
              ]),
            },
          },
        ],
      });

      const payload = normalizeSpanPayload(gen, gen);
      expect(payload.effectiveType).toBe("generation");
      expect(payload.systemInstructions).toEqual([
        { type: "text", text: "Always verify flight dates." },
      ]);
      expect(payload.inputMessages).toHaveLength(3);
      expect(payload.inputMessages[0]?.parts[0]).toEqual({
        type: "text",
        text: "Book AF1240 for Alice",
      });
      expect(payload.inputMessages[0]?.parts[1]).toEqual({
        type: "media",
        modality: "image",
        mimeType: "image/png",
        uriOrName: "https://example.com/passport.png",
      });
      expect(payload.inputMessages[2]?.parts[0]).toEqual({
        type: "tool_result",
        id: "call_seat_1",
        name: "travel_seat_map",
        result: { seats: ["12A", "12B"] },
      });
      expect(payload.reasoningText).toBe("Seat 12A is an available window seat.");
      expect(payload.toolCalls).toEqual([
        {
          id: "call_book_1",
          name: "travel_book",
          arguments: { flightId: "AF1240", seat: "12A" },
        },
      ]);
    });

    it("normalizes OTel GenAI v1.27 per-message and choice events", () => {
      const gen = makeSpan({
        span_id: "otel-v127",
        name: "chat gpt-4.1",
        span_type: "span",
        attributes: { "gen_ai.operation.name": "chat" },
        events: [
          { name: "gen_ai.system.message", attributes: { content: "Be concise." } },
          { name: "gen_ai.user.message", attributes: { content: "Check weather in AMS" } },
          {
            name: "gen_ai.choice",
            attributes: {
              message: JSON.stringify({
                content: "",
                tool_calls: [
                  {
                    id: "call_wx",
                    function: { name: "get_weather", arguments: '{"city":"AMS"}' },
                  },
                ],
              }),
              finish_reason: "tool_calls",
            },
          },
        ],
      });

      const payload = normalizeSpanPayload(gen, gen);
      expect(payload.systemInstructions).toEqual([{ type: "text", text: "Be concise." }]);
      expect(payload.inputMessages).toEqual([
        { role: "user", parts: [{ type: "text", text: "Check weather in AMS" }] },
      ]);
      expect(payload.toolCalls).toEqual([
        { id: "call_wx", name: "get_weather", arguments: { city: "AMS" } },
      ]);
    });

    it("normalizes Arize OpenInference LLM, RETRIEVER, and TOOL spans", () => {
      const llm = makeSpan({
        span_id: "oi-llm",
        name: "ChatOpenAI",
        span_type: "span",
        attributes: {
          "openinference.span.kind": "LLM",
          "llm.system": "openai",
          "llm.input_messages.0.message.role": "system",
          "llm.input_messages.0.message.content": "Answer using retrieved policy docs only.",
          "llm.input_messages.1.message.role": "user",
          "llm.input_messages.1.message.content": "What is the baggage allowance?",
          "llm.output_messages.0.message.role": "assistant",
          "llm.output_messages.0.message.tool_calls.0.tool_call.id": "call_oi_1",
          "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": "search_policy",
          "llm.output_messages.0.message.tool_calls.0.tool_call.function.arguments": '{"topic":"baggage"}',
        },
      });
      const llmNorm = normalizeSpanPayload(llm, llm);
      expect(llmNorm.effectiveType).toBe("generation");
      expect(llmNorm.systemInstructions).toContainEqual({
        type: "text",
        text: "Answer using retrieved policy docs only.",
      });
      expect(llmNorm.inputMessages).toEqual([
        { role: "user", parts: [{ type: "text", text: "What is the baggage allowance?" }] },
      ]);
      expect(llmNorm.toolCalls).toEqual([
        { id: "call_oi_1", name: "search_policy", arguments: { topic: "baggage" } },
      ]);

      const retriever = makeSpan({
        span_id: "oi-ret",
        name: "PolicyRetriever",
        span_type: "span",
        attributes: {
          "openinference.span.kind": "RETRIEVER",
          "input.value": "baggage allowance economy",
          "retrieval.documents.0.document.id": "doc-bag-1",
          "retrieval.documents.0.document.content": "Economy tickets include 1x23kg checked bag.",
          "retrieval.documents.0.document.score": "0.94",
          "retrieval.documents.0.document.metadata": '{"section":"3.1"}',
        },
      });
      const retNorm = normalizeSpanPayload(retriever, retriever);
      expect(retNorm.effectiveType).toBe("retriever");
      expect(retNorm.toolInput).toBe("baggage allowance economy");
      expect(retNorm.retrievedDocuments).toEqual([
        {
          id: "doc-bag-1",
          content: "Economy tickets include 1x23kg checked bag.",
          score: 0.94,
          metadata: { section: "3.1" },
        },
      ]);

      const tool = makeSpan({
        span_id: "oi-tool",
        name: "fare_lookup",
        span_type: "span",
        attributes: {
          "openinference.span.kind": "TOOL",
          "tool.name": "fare_lookup",
          "tool.parameters": '{"cabin":"ECONOMY"}',
          "output.value": '{"baggage":"23kg"}',
        },
      });
      const toolNorm = normalizeSpanPayload(tool, tool);
      expect(toolNorm.effectiveType).toBe("tool");
      expect(toolNorm.toolName).toBe("fare_lookup");
      expect(toolNorm.toolInput).toEqual({ cabin: "ECONOMY" });
      expect(toolNorm.toolOutput).toEqual({ baggage: "23kg" });
    });

    it("normalizes Traceloop OpenLLMetry indexed prompts, completions, and tool entities", () => {
      const gen = makeSpan({
        span_id: "tl-gen",
        name: "openai.chat",
        span_type: "span",
        attributes: {
          "gen_ai.prompt.0.role": "system",
          "gen_ai.prompt.0.content": "Helpful travel concierge.",
          "gen_ai.prompt.1.role": "user",
          "gen_ai.prompt.1.content": "Find flights LHR to JFK",
          "gen_ai.completion.0.role": "assistant",
          "gen_ai.completion.0.reasoning_content": "Checking transatlantic morning departures.",
          "gen_ai.completion.0.tool_calls.0.id": "tl_call_1",
          "gen_ai.completion.0.tool_calls.0.name": "search_flights",
          "gen_ai.completion.0.tool_calls.0.arguments": '{"from":"LHR","to":"JFK"}',
        },
      });
      const norm = normalizeSpanPayload(gen, gen);
      expect(norm.effectiveType).toBe("generation");
      expect(norm.systemInstructions).toEqual([{ type: "text", text: "Helpful travel concierge." }]);
      expect(norm.inputMessages[0]?.parts[0]).toEqual({
        type: "text",
        text: "Find flights LHR to JFK",
      });
      expect(norm.reasoningText).toBe("Checking transatlantic morning departures.");
      expect(norm.toolCalls).toEqual([
        { id: "tl_call_1", name: "search_flights", arguments: { from: "LHR", to: "JFK" } },
      ]);

      const tlTool = makeSpan({
        span_id: "tl-tool",
        name: "search_flights.tool",
        span_type: "span",
        attributes: {
          "traceloop.span.kind": "tool",
          "traceloop.entity.name": "search_flights",
          "traceloop.entity.input": '{"from":"LHR","to":"JFK"}',
          "traceloop.entity.output": '{"count":2}',
        },
      });
      const toolNorm = normalizeSpanPayload(tlTool, tlTool);
      expect(toolNorm.effectiveType).toBe("tool");
      expect(toolNorm.toolName).toBe("search_flights");
      expect(toolNorm.toolInput).toEqual({ from: "LHR", to: "JFK" });
      expect(toolNorm.toolOutput).toEqual({ count: 2 });
    });

    it("normalizes OpenCode tool-only generations, turn prompt inheritance, and {title, output} tools", () => {
      const turn = makeSpan({
        span_id: "oc-turn",
        name: "opencode.turn",
        span_type: "agent",
        attributes: {
          "sp.input": JSON.stringify([
            { role: "user", parts: [{ type: "text", text: "Inspect replay mismatch in sp-storage" }] },
          ]),
        },
      });
      const gen = makeSpan({
        span_id: "oc-gen-1",
        parent_span_id: "oc-turn",
        name: "opencode.generation",
        span_type: "generation",
        attributes: {
          "sp.tool.call_names": 'sp.json:["sp_grep","read"]',
          "sp.tool.call_ids": 'sp.json:["call_oc_1","call_oc_2"]',
        },
      });
      const genNorm = normalizeSpanPayload(gen, gen, {
        parentTurnSpan: turn,
        parentTurnDetail: turn,
        isFirstGenerationInTurn: true,
      });
      expect(genNorm.inputMessages).toEqual([
        {
          role: "user",
          parts: [{ type: "text", text: "Inspect replay mismatch in sp-storage" }],
        },
      ]);
      expect(genNorm.toolCalls).toEqual([
        { id: "call_oc_1", name: "sp_grep", arguments: {} },
        { id: "call_oc_2", name: "read", arguments: {} },
      ]);

      const ocTool = makeSpan({
        span_id: "oc-tool-1",
        parent_span_id: "oc-gen-1",
        name: "sp_grep",
        span_type: "tool",
        attributes: {
          "gen_ai.tool.name": "sp_grep",
          "gen_ai.tool.call.id": "call_oc_1",
          "sp.input": '{"pattern":"DynamicClass"}',
          "sp.output": JSON.stringify({
            title: "sp_grep",
            output: "Found 3 matches in DynamicClassMocker.java",
            metadata: { count: 3 },
          }),
        },
      });
      const ocToolNorm = normalizeSpanPayload(ocTool, ocTool);
      expect(ocToolNorm.toolOutput).toBe("Found 3 matches in DynamicClassMocker.java");
    });

    it("normalizes raw Vercel AI SDK spans and LangChain ToolMessage constructors", () => {
      const vercelGen = makeSpan({
        span_id: "va-gen",
        name: "ai.generateText.doGenerate",
        span_type: "span",
        attributes: {
          "ai.operationId": "ai.generateText.doGenerate",
          "ai.prompt.messages": JSON.stringify([
            { role: "user", content: [{ type: "text", text: "Summarize order ORD-9" }] },
          ]),
          "ai.response.reasoning": "Order ORD-9 is confirmed.",
          "ai.response.text": "Your order ORD-9 is confirmed.",
        },
      });
      const vaNorm = normalizeSpanPayload(vercelGen, vercelGen);
      expect(vaNorm.effectiveType).toBe("generation");
      expect(vaNorm.reasoningText).toBe("Order ORD-9 is confirmed.");
      expect(vaNorm.outputMessages[0]?.parts).toContainEqual({
        type: "text",
        text: "Your order ORD-9 is confirmed.",
      });

      const lcTool = makeSpan({
        span_id: "lc-tool",
        name: "multiply",
        span_type: "tool",
        attributes: {
          "gen_ai.tool.name": "multiply",
          "sp.input": '{"a":6,"b":7}',
          "sp.output": JSON.stringify({
            lc: 1,
            type: "constructor",
            id: ["langchain", "schema", "messages", "ToolMessage"],
            kwargs: {
              content: "42",
              tool_call_id: "call_lc_42",
              name: "multiply",
            },
          }),
        },
      });
      expect(normalizeSpanPayload(lcTool, lcTool).toolOutput).toBe("42");
    });
  });

  describe("computePromptDelta and computeSessionPromptDeltas", () => {
    it("does not duplicate chat history when dynamic timestamps mutate messages[0] in langchain-react-agent-spans.json", () => {
      const spans = langchainFixture.spans as unknown as SpanDetail[];
      const details = new Map(spans.map((s) => [s.span_id, s]));
      const deltas = computeSessionPromptDeltas(spans, details);

      const step1 = deltas.get("2000000000000007")!;
      const step2 = deltas.get("2000000000000002")!;

      expect(step1.priorHistoryCount).toBe(0);
      expect(step1.added).toHaveLength(1);
      expect(step1.added[0]?.role).toBe("user");

      expect(step2.systemChanged).toBe(true);
      expect(step2.priorHistoryCount).toBe(2);
      expect(step2.added).toHaveLength(1);
      expect(step2.added[0]?.role).toBe("tool");
      expect(step2.added[0]?.parts[0]).toEqual({
        type: "tool_result",
        id: "fixture-tool-call-01",
        name: "multiply",
        result: "32.0",
      });
    });

    it("handles sliding-window history truncation via tail-anchor overlap without erasing new user messages", () => {
      const msg = (role: string, text: string): CanonicalMessage => ({
        role,
        parts: [{ type: "text", text }],
      });
      const prior = [
        msg("user", "Turn 1 user"),
        msg("assistant", "Turn 1 reply"),
        msg("user", "Turn 2 user"),
        msg("assistant", "Turn 2 reply"),
      ];
      const currentAfterSlidingWindow = [
        msg("user", "Turn 2 user"),
        msg("assistant", "Turn 2 reply"),
        msg("user", "Turn 3 new question"),
      ];

      const delta = computePromptDelta(currentAfterSlidingWindow, [], prior, []);
      expect(delta.truncated).toBe(true);
      expect(delta.priorHistoryCount).toBe(2);
      expect(delta.added).toEqual([msg("user", "Turn 3 new question")]);

      const unrelatedWithInteriorYes = [
        msg("user", "Unrelated first question"),
        msg("user", "yes"),
        msg("user", "Follow-up detail"),
      ];
      const priorEndingInYes = [
        msg("assistant", "Completely different conversation"),
        msg("user", "yes"),
      ];
      const unrelatedDelta = computePromptDelta(
        unrelatedWithInteriorYes,
        [],
        priorEndingInYes,
        [],
      );
      expect(unrelatedDelta.priorHistoryCount).toBe(0);
      expect(unrelatedDelta.added).toEqual(unrelatedWithInteriorYes);
    });

    it("isolates parallel sub-agent opencode.turn lineages so concurrent sub-agents never cross-contaminate", () => {
      const rootTurn = makeSpan({
        span_id: "root-turn",
        name: "opencode.turn",
        span_type: "agent",
        start_time: "2026-10-01T10:00:00.000Z",
        end_time: "2026-10-01T10:00:10.000Z",
      });
      const rootGen = makeSpan({
        span_id: "root-gen",
        parent_span_id: "root-turn",
        name: "opencode.generation",
        span_type: "generation",
        start_time: "2026-10-01T10:00:01.000Z",
        end_time: "2026-10-01T10:00:02.000Z",
        attributes: {
          "gen_ai.input.messages": JSON.stringify([
            { role: "user", parts: [{ type: "text", content: "Audit frontend and backend" }] },
          ]),
        },
      });
      const subTaskA = makeSpan({
        span_id: "task-a",
        parent_span_id: "root-gen",
        name: "task",
        span_type: "tool",
        start_time: "2026-10-01T10:00:02.100Z",
        end_time: "2026-10-01T10:00:08.000Z",
      });
      const subTaskB = makeSpan({
        span_id: "task-b",
        parent_span_id: "root-gen",
        name: "task",
        span_type: "tool",
        start_time: "2026-10-01T10:00:02.200Z",
        end_time: "2026-10-01T10:00:08.000Z",
      });
      const subTurnA = makeSpan({
        span_id: "sub-turn-a",
        parent_span_id: "task-a",
        name: "opencode.turn",
        span_type: "agent",
        start_time: "2026-10-01T10:00:02.150Z",
        end_time: "2026-10-01T10:00:07.900Z",
      });
      const subTurnB = makeSpan({
        span_id: "sub-turn-b",
        parent_span_id: "task-b",
        name: "opencode.turn",
        span_type: "agent",
        start_time: "2026-10-01T10:00:02.250Z",
        end_time: "2026-10-01T10:00:07.900Z",
      });
      const subGenA1 = makeSpan({
        span_id: "sub-gen-a1",
        parent_span_id: "sub-turn-a",
        name: "opencode.generation",
        span_type: "generation",
        start_time: "2026-10-01T10:00:03.000Z",
        end_time: "2026-10-01T10:00:04.000Z",
        attributes: {
          "gen_ai.input.messages": JSON.stringify([
            { role: "user", parts: [{ type: "text", content: "Inspect frontend components" }] },
          ]),
          "gen_ai.output.messages": JSON.stringify([
            { role: "assistant", parts: [{ type: "text", content: "Checking React tree" }] },
          ]),
        },
      });
      const subGenB1 = makeSpan({
        span_id: "sub-gen-b1",
        parent_span_id: "sub-turn-b",
        name: "opencode.generation",
        span_type: "generation",
        start_time: "2026-10-01T10:00:03.500Z",
        end_time: "2026-10-01T10:00:04.500Z",
        attributes: {
          "gen_ai.input.messages": JSON.stringify([
            { role: "user", parts: [{ type: "text", content: "Inspect SQL queries" }] },
          ]),
          "gen_ai.output.messages": JSON.stringify([
            { role: "assistant", parts: [{ type: "text", content: "Checking DuckDB SQL" }] },
          ]),
        },
      });
      const subGenA2 = makeSpan({
        span_id: "sub-gen-a2",
        parent_span_id: "sub-turn-a",
        name: "opencode.generation",
        span_type: "generation",
        start_time: "2026-10-01T10:00:05.000Z",
        end_time: "2026-10-01T10:00:06.000Z",
        attributes: {
          "gen_ai.input.messages": JSON.stringify([
            { role: "user", parts: [{ type: "text", content: "Inspect frontend components" }] },
            { role: "assistant", parts: [{ type: "text", content: "Checking React tree" }] },
            { role: "user", parts: [{ type: "text", content: "Verify Trajectory pane" }] },
          ]),
        },
      });

      const all = [
        rootTurn,
        rootGen,
        subTaskA,
        subTaskB,
        subTurnA,
        subTurnB,
        subGenA1,
        subGenB1,
        subGenA2,
      ];
      const details = new Map(all.map((s) => [s.span_id, s]));
      const deltas = computeSessionPromptDeltas(all, details);

      expect(deltas.get("sub-gen-b1")?.priorHistoryCount).toBe(0);
      expect(deltas.get("sub-gen-a2")?.priorHistoryCount).toBe(2);
      expect(deltas.get("sub-gen-a2")?.added).toEqual([
        { role: "user", parts: [{ type: "text", text: "Verify Trajectory pane" }] },
      ]);
    });
  });

  describe("coalesceHttpBodySpans, resolveComponentIdentity, and formatHttpSpanDisplayTitle", () => {
    it("coalesces all 8 http_body spans onto parent POST spans in ses_fixture_travel_01 without mutating inputs", () => {
      const session = travelSessionFixture as unknown as SessionDetail;
      const originalLength = session.spans.length;
      expect(originalLength).toBe(54);

      const { spans, details } = coalesceHttpBodySpans(session.spans);
      expect(session.spans).toHaveLength(54);
      expect(spans).toHaveLength(46);
      expect(spans.some((s) => effectiveSpanType(s, details.get(s.span_id)) === "http_body")).toBe(
        false,
      );

      const turn2Http = spans.find((s) => s.attributes?.["url.full"]?.includes("/messages") && s.trace_id === "10000000000000000000000000000006");
      expect(turn2Http).toBeDefined();
      const turn2Detail = details.get(turn2Http!.span_id)!;
      expect(turn2Detail.attributes["http.request.body.content"]).toContain("SFO to SEA");
      expect(turn2Detail.attributes["http.response.body.content"]).toBeDefined();
      expect(formatHttpSpanDisplayTitle(turn2Http!, turn2Detail)).toMatch(
        /^POST \/agent\/api\/sessions\/ses_fixture_travel_01\/messages$/,
      );

      const obiSpan = spans.find((s) => s.name.includes("/*/*/airshopping"));
      expect(obiSpan).toBeDefined();
      expect(formatHttpSpanDisplayTitle(obiSpan!, details.get(obiSpan!.span_id))).toBe(
        "POST /ndc/v21.3/airshopping",
      );

      const obiIdentity = resolveComponentIdentity(obiSpan!, details.get(obiSpan!.span_id));
      expect(obiIdentity.domain).toBe("http");
      expect(obiIdentity.spanKind).toBe("CLIENT");
      expect(obiIdentity.peerTarget).toBe("ndc.example.test");

      const inherited = resolveSpanIdentities(spans, details);
      const obiInherited = inherited.get(`${obiSpan!.trace_id}:${obiSpan!.span_id}`);
      expect(obiInherited?.serviceName).toBe("travel-ota");
      expect(obiInherited?.displayBadge).toBe("travel-ota -> ndc.example.test");

      const explicitSpan = makeSpan({
        span_id: "explicit-svc",
        name: "POST /checkout",
        service_name: "checkout-api",
        span_kind: "CLIENT",
        attributes: {
          "http.request.method": "POST",
          "url.full": "https://payments.internal/charge",
          "peer.service": "stripe-gateway",
        },
      });
      expect(resolveComponentIdentity(explicitSpan).displayBadge).toBe(
        "checkout-api -> stripe-gateway",
      );
    });

    it("preserves orphan http_body spans when parent_span_id is absent from the span set", () => {
      const orphan = makeSpan({
        span_id: "orphan-body",
        parent_span_id: "missing-parent",
        name: "softprobe.http.body.capture",
        span_type: "http_body",
        attributes: {
          "sp.observation.type": "http_body",
          "http.request.body.content": '{"hello":"world"}',
        },
      });
      const res = coalesceHttpBodySpans([orphan]);
      expect(res.spans).toHaveLength(1);
      expect(res.spans[0]?.span_id).toBe("orphan-body");
    });
  });

  describe("softprobe.ui.action (sp-ui-action-1) semantics", () => {
    it("classifies softprobe.ui.action as ui_action with domain ui and displayBadge UI even when span_type is span and attributes are absent", () => {
      const bareUiSpan = makeSpan({
        span_id: "ui-bare",
        name: "softprobe.ui.action",
        span_type: "span",
        span_kind: "INTERNAL",
        attributes: {},
      });

      expect(effectiveSpanType(bareUiSpan)).toBe("ui_action");

      const bareIdentity = resolveComponentIdentity(bareUiSpan);
      expect(bareIdentity.domain).toBe("ui");
      expect(bareIdentity.spanKind).toBe("INTERNAL");
      expect(bareIdentity.displayBadge).toBe("UI");

      const explicitUiSpan = makeSpan({
        trace_id: "tr-ui-1",
        span_id: "ui-1",
        name: "softprobe.ui.action",
        span_type: "ui_action",
        service_name: "travel-ota-web",
        span_kind: "INTERNAL",
        attributes: {
          "sp.observation.type": "ui_action",
          "sp.ui.action.schema": "sp-ui-action-1",
          "sp.ui.action.index": "0",
          "sp.ui.action.verb": "click",
          "sp.ui.action.summary": 'tap button "Send message"',
          "sp.ui.action.start_path": "/chat",
          "sp.ui.action.end_path": "/chat",
        },
      });
      const childHttpSpan = makeSpan({
        trace_id: "tr-ui-1",
        span_id: "http-child-1",
        parent_span_id: "ui-1",
        name: "POST",
        span_type: "span",
        span_kind: "CLIENT",
        attributes: {
          "http.request.method": "POST",
          "url.full": "http://127.0.0.1:4310/agent/api/messages",
          "server.port": "4310",
        },
      });

      const resolved = resolveSpanIdentities([explicitUiSpan, childHttpSpan]);
      expect(resolved.get("tr-ui-1:ui-1")).toMatchObject({
        serviceName: "travel-ota-web",
        domain: "ui",
        spanKind: "INTERNAL",
        displayBadge: "UI",
      });
      expect(resolved.get("tr-ui-1:http-child-1")).toMatchObject({
        serviceName: "travel-ota-web",
        domain: "http",
        spanKind: "CLIENT",
        displayBadge: "travel-ota-web -> 127.0.0.1:4310",
      });
    });

    it("formats display title from sp.ui.action.summary, falls back to UI verb, and finally span.name", () => {
      const withSummary = makeSpan({
        span_id: "ui-sum",
        name: "softprobe.ui.action",
        span_type: "span",
        attributes: {
          "sp.observation.type": "ui_action",
          "sp.ui.action.verb": "fill",
          "sp.ui.action.summary": 'fill secret "PASSWORD" into textbox "Password"',
        },
      });
      expect(formatHttpSpanDisplayTitle(withSummary)).toBe(
        'fill secret "PASSWORD" into textbox "Password"',
      );

      const withVerbOnly = makeSpan({
        span_id: "ui-verb",
        name: "softprobe.ui.action",
        span_type: "span",
        attributes: {
          "sp.observation.type": "ui_action",
          "sp.ui.action.verb": "navigate",
        },
      });
      expect(formatHttpSpanDisplayTitle(withVerbOnly)).toBe("UI navigate");

      const withoutSummaryOrVerb = makeSpan({
        span_id: "ui-empty",
        name: "softprobe.ui.action",
        span_type: "span",
        attributes: {},
      });
      expect(formatHttpSpanDisplayTitle(withoutSummaryOrVerb)).toBe("softprobe.ui.action");
    });

    it("strips sp.json: on sp.ui.action.payload and surfaces summary and structured payload in normalizeSpanPayload", () => {
      const actionPayload = {
        schema: "sp-ui-action-1",
        index: 2,
        verb: "click",
        summary: 'tap button "Send message"',
        startPath: "/chat",
        endPath: "/chat",
        rrwebNodeId: 42,
        target: {
          role: "button",
          name: "Send message",
        },
      };
      const uiSpan = makeSpan({
        span_id: "ui-norm",
        name: "softprobe.ui.action",
        span_type: "span",
        attributes: {
          "sp.observation.type": "ui_action",
          "sp.ui.action.schema": "sp-ui-action-1",
          "sp.ui.action.index": "2",
          "sp.ui.action.verb": "click",
          "sp.ui.action.summary": 'tap button "Send message"',
          "sp.ui.action.rrweb_node_id": "42",
          "sp.ui.action.payload": `sp.json:${JSON.stringify(actionPayload)}`,
        },
      });

      const normalized = normalizeSpanPayload(uiSpan, uiSpan);
      expect(normalized.effectiveType).toBe("ui_action");
      expect(normalized.inputMessages).toEqual([
        {
          role: "user",
          parts: [{ type: "text", text: 'tap button "Send message"' }],
        },
      ]);
      expect(normalized.rawInput).toEqual(actionPayload);
    });

    it("extracts mobile platform and captureSource across Path 1 (host_agent) and Path 2 (otel_sdk) without regressing web UI identity", () => {
      const androidHostSpan = makeSpan({
        span_id: "ui-android-host",
        name: "softprobe.ui.action",
        span_type: "ui_action",
        resource_attributes: {
          "sp.platform": "android",
        },
        attributes: {
          "sp.observation.type": "ui_action",
          "sp.ui.action.capture_source": "host_agent",
        },
      });
      const androidIdentity = resolveComponentIdentity(androidHostSpan, androidHostSpan);
      expect(androidIdentity).toMatchObject({
        serviceName: "softprobe-android",
        domain: "ui",
        displayBadge: "UI",
        uiPlatform: "android",
        uiCaptureSource: "host_agent",
      });
      expect(formatUiPlatformBadge(androidIdentity.uiPlatform)).toBe("Android");
      expect(
        formatUiCaptureSourceBadge(androidIdentity.uiCaptureSource, androidIdentity.uiPlatform),
      ).toBe("Host Agent");

      const iosOtelSpan = makeSpan({
        span_id: "ui-ios-otel",
        name: "softprobe.ui.action",
        span_type: "span",
        service_name: "com.acme.travel",
        attributes: {
          "sp.observation.type": "ui_action",
          "sp.ui.action.payload": `sp.json:${JSON.stringify({
            schemaVersion: "sp-ui-action-1",
            platform: "ios",
            captureSource: "otel_sdk",
          })}`,
        },
      });
      const iosSem = extractUiActionSemantics(iosOtelSpan, iosOtelSpan);
      expect(iosSem).toEqual({
        platform: "ios",
        captureSource: "otel_sdk",
      });
      const iosIdentity = resolveComponentIdentity(iosOtelSpan, iosOtelSpan);
      expect(iosIdentity).toMatchObject({
        serviceName: "com.acme.travel",
        displayBadge: "UI",
        uiPlatform: "ios",
        uiCaptureSource: "otel_sdk",
      });
      expect(formatUiPlatformBadge(iosIdentity.uiPlatform)).toBe("iOS");
      expect(
        formatUiCaptureSourceBadge(iosIdentity.uiCaptureSource, iosIdentity.uiPlatform),
      ).toBe("OTel SDK");

      const webSpan = makeSpan({
        span_id: "ui-web-default",
        name: "softprobe.ui.action",
        span_type: "ui_action",
        attributes: {
          "sp.observation.type": "ui_action",
          "sp.ui.action.source": "web_sdk",
        },
      });
      const webIdentity = resolveComponentIdentity(webSpan, webSpan);
      expect(webIdentity).toMatchObject({
        serviceName: "softprobe-web",
        displayBadge: "UI",
        uiPlatform: "web",
        uiCaptureSource: "web_sdk",
      });
      expect(formatUiPlatformBadge(webIdentity.uiPlatform)).toBeNull();
      expect(
        formatUiCaptureSourceBadge(webIdentity.uiCaptureSource, webIdentity.uiPlatform),
      ).toBeNull();
    });

    it("extracts safe ui_action screenshotUrl values and rejects unsafe schemes", () => {
      const httpsSpan = makeSpan({
        span_id: "ui-shot-https",
        name: "softprobe.ui.action",
        span_type: "ui_action",
        attributes: {
          "sp.observation.type": "ui_action",
          "sp.ui.action.screenshot": "https://cdn.example.com/shots/step-1.png",
        },
      });
      expect(extractUiActionSemantics(httpsSpan, httpsSpan)?.screenshotUrl).toBe(
        "https://cdn.example.com/shots/step-1.png",
      );

      const httpSpan = makeSpan({
        span_id: "ui-shot-http",
        name: "softprobe.ui.action",
        span_type: "ui_action",
        attributes: {
          "sp.observation.type": "ui_action",
          "sp.ui.action.screenshot_url": "http://localhost:8080/shot.jpg",
        },
      });
      expect(extractUiActionSemantics(httpSpan, httpSpan)?.screenshotUrl).toBe(
        "http://localhost:8080/shot.jpg",
      );

      const dataImageSpan = makeSpan({
        span_id: "ui-shot-data",
        name: "softprobe.ui.action",
        span_type: "ui_action",
        attributes: {
          "sp.observation.type": "ui_action",
          "sp.ui.action.payload": `sp.json:${JSON.stringify({
            schemaVersion: "sp-ui-action-1",
            screenshot: "data:image/png;base64,iVBORw0KGgo=",
          })}`,
        },
      });
      expect(extractUiActionSemantics(dataImageSpan, dataImageSpan)?.screenshotUrl).toBe(
        "data:image/png;base64,iVBORw0KGgo=",
      );

      for (const unsafe of [
        "javascript:alert(1)",
        "  JAVASCRIPT:alert(1)  ",
        "data:text/html,<script>alert(1)</script>",
        "file:///etc/passwd",
        "/relative/path.png",
        "",
      ]) {
        const unsafeSpan = makeSpan({
          span_id: "ui-shot-unsafe",
          name: "softprobe.ui.action",
          span_type: "ui_action",
          attributes: {
            "sp.observation.type": "ui_action",
            "sp.ui.action.screenshot": unsafe,
          },
        });
        expect(extractUiActionSemantics(unsafeSpan, unsafeSpan)?.screenshotUrl).toBeUndefined();
      }
    });
  });
});
