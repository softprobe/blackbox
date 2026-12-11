import { describe, expect, it } from "vitest";

import type { SpanDetail, SpanSummary } from "./api";
import {
  buildSessionTrajectory,
  evidenceNodes,
  foldRoundActs,
  matchesSessionListFilter,
  nodeListTitle,
  parseSessionViewMode,
  traceTree,
  trajectoryForest,
  collectExpandableIds,
  flattenVisibleNodes,
  filterTrajectoryTree,
  treeRailKind,
  nodeDetailContent,
} from "./sessionTrajectory";

function obs(
  partial: Partial<SpanSummary> &
    Pick<SpanSummary, "span_id" | "name" | "span_type">,
): SpanSummary {
  return {
    trace_id: "tr_1",
    start_time: "2026-09-09T02:24:52.000Z",
    end_time: "2026-09-09T02:24:55.000Z",
    status_code: "OK",
    ...partial,
  };
}

describe("sessionTrajectory", () => {
  it.each([
    [
      "LangChain",
      "langchain.agent",
      "langchain.generation",
      { "sp.observation.type": "tool", "gen_ai.tool.name": "lookup", "sp.input": "{\"q\":\"status\"}", "sp.output": "healthy" },
    ],
    [
      "Vercel AI",
      "vercel.ai.agent",
      "vercel.ai.languageModel",
      { "sp.observation.type": "tool", "gen_ai.tool.name": "lookup", "sp.input": "{\"q\":\"status\"}", "sp.output": "healthy" },
    ],
    [
      "OpenCode",
      "opencode.turn",
      "opencode.generation",
      { "sp.observation.type": "tool", "gen_ai.tool.name": "lookup", "sp.input": "{\"q\":\"status\"}", "sp.output": "healthy" },
    ],
  ] as const)("renders real %s generation and tool spans in Trajectory", (_framework, agentName, generationName, toolAttributes) => {
    const agent = obs({ span_id: "agent", name: agentName, span_type: "agent" });
    const generation = obs({
      span_id: "generation",
      parent_span_id: "agent",
      name: generationName,
      span_type: "generation",
    });
    const tool = obs({
      span_id: "tool",
      parent_span_id: "generation",
      name: "lookup",
      span_type: "tool",
    });
    const details = new Map<string, SpanDetail>([
      [agent.span_id, { ...agent, attributes: { "sp.session.id": "app-session-1" } }],
      [generation.span_id, {
        ...generation,
        attributes: { "sp.input": "Find service status" },
        events: [{ name: "gen_ai.content.prompt", attributes: { content: "[{\"role\":\"user\",\"content\":\"Find service status\"}]" } }],
      }],
      [tool.span_id, { ...tool, attributes: { ...toolAttributes } }],
    ]);
    const trajectory = buildSessionTrajectory([agent, generation, tool], details);
    const flat = flattenVisibleNodes(
      trajectoryForest(trajectory.narrative),
      collectExpandableIds(trajectory.narrative),
    );
    expect(flat.some((node) => node.kind === "round")).toBe(true);
    expect(flat.some((node) => node.kind === "tool" && node.label === "lookup")).toBe(true);
    expect(trajectory.narrative.some((node) => node.kind === "user" && node.output?.includes("Find service status"))).toBe(true);
  });

  it("parses view mode with trajectory default", () => {
    expect(parseSessionViewMode("turns")).toBe("trajectory");
    expect(parseSessionViewMode("nope")).toBe("trajectory");
    expect(parseSessionViewMode(null)).toBe("trajectory");
    expect(parseSessionViewMode("e2e")).toBe("e2e");
    expect(parseSessionViewMode("replay")).toBe("replay");
  });

  it("folds child reasoning into Thought under Round for tool-call generations", () => {
    const gen = obs({
      span_id: "49a44b8cae7e5f58",
      name: "opencode.generation",
      span_type: "generation",
      model_name: "deepseek-v4-pro",
      total_tokens: 13694,
      start_time: "2026-09-09T02:24:52.170Z",
      end_time: "2026-09-09T02:24:54.978Z",
    });
    const reasoning = obs({
      span_id: "a7506d01acc3d4f5",
      parent_span_id: "49a44b8cae7e5f58",
      name: "opencode.generation.reasoning",
      span_type: "event",
      start_time: "2026-09-09T02:24:54.653Z",
      end_time: "2026-09-09T02:24:54.653Z",
    });
    const tool = obs({
      span_id: "tool1",
      parent_span_id: "49a44b8cae7e5f58",
      name: "skill",
      span_type: "tool",
      start_time: "2026-09-09T02:24:55.000Z",
      end_time: "2026-09-09T02:24:56.000Z",
    });
    const user = obs({
      span_id: "user1",
      name: "opencode.message.user",
      span_type: "event",
      start_time: "2026-09-09T02:24:50.000Z",
      end_time: "2026-09-09T02:24:50.000Z",
    });

    const details = new Map<string, SpanDetail>([
      [
        gen.span_id,
        {
          ...gen,
          attributes: {
            "sp.metadata.finish": "tool-calls",
            "sp.tool.call_count": "1",
          },
        },
      ],
      [
        reasoning.span_id,
        {
          ...reasoning,
          attributes: {
            "sp.output": JSON.stringify({
              text: "用户提供了 SoftProbe 回放差异，我应该加载 sp-diagnosis skill。",
            }),
          },
        },
      ],
      [
        tool.span_id,
        {
          ...tool,
          attributes: {
            "gen_ai.tool.name": "skill",
            "sp.input": JSON.stringify({ name: "sp-diagnosis" }),
            "sp.output": "<skill_content>…</skill_content>",
          },
        },
      ],
      [
        user.span_id,
        {
          ...user,
          attributes: {
            "sp.output": JSON.stringify({ text: "Diagnose this replay failure" }),
          },
        },
      ],
    ]);

    const traj = buildSessionTrajectory([user, gen, reasoning, tool], details);

    expect(traj.roundCount).toBe(1);
    expect(traj.narrative.map((n) => n.kind)).toEqual(["user", "round"]);

    const round = traj.narrative.find((n) => n.kind === "round")!;
    expect(round.id).toBe("49a44b8cae7e5f58");
    expect(round.output).toContain("sp-diagnosis");
    expect(round.children?.map((c) => c.kind)).toEqual(["thought", "skill"]);
    expect(round.children?.[0]?.output).toContain("sp-diagnosis skill");
    // Reasoning is not a top-level narrative node
    expect(traj.narrative.some((n) => n.id === "a7506d01acc3d4f5")).toBe(false);
  });

  it("dedupes identical reasoning texts in foldRoundActs", () => {
    const acts = [
      obs({
        span_id: "r1",
        name: "opencode.generation.reasoning",
        span_type: "event",
      }),
      obs({
        span_id: "r2",
        name: "session.next.reasoning",
        span_type: "event",
      }),
    ];
    const details = new Map<string, SpanDetail>([
      [
        "r1",
        {
          ...acts[0]!,
          attributes: { "sp.output": JSON.stringify({ text: "same thought" }) },
        },
      ],
      [
        "r2",
        {
          ...acts[1]!,
          attributes: { "sp.output": JSON.stringify({ text: "same thought" }) },
        },
      ],
    ]);
    const { thought, tools } = foldRoundActs(acts, details);
    expect(tools).toHaveLength(0);
    expect(thought?.output).toBe("same thought");
    expect(thought?.id).toBe("r1");
  });

  it("filters Evidence to finding pins and failures", () => {
    const gen = obs({
      span_id: "g1",
      name: "opencode.generation",
      span_type: "generation",
    });
    const toolOk = obs({
      span_id: "t_ok",
      parent_span_id: "g1",
      name: "read",
      span_type: "tool",
    });
    const toolFail = obs({
      span_id: "t_fail",
      parent_span_id: "g1",
      name: "write",
      span_type: "tool",
      status_code: "ERROR",
    });
    const details = new Map<string, SpanDetail>([
      [gen.span_id, { ...gen, attributes: {} }],
      [
        toolOk.span_id,
        {
          ...toolOk,
          attributes: { "gen_ai.tool.name": "read", "sp.output": "ok" },
        },
      ],
      [
        toolFail.span_id,
        {
          ...toolFail,
          attributes: { "gen_ai.tool.name": "write", "sp.output": "boom" },
        },
      ],
    ]);
    const traj = buildSessionTrajectory([gen, toolOk, toolFail], details);
    const evid = evidenceNodes(traj, new Set(["t_ok"]));
    const ids = evid.map((n) => n.id);
    expect(ids).toContain("t_ok");
    // Failed tool surfaces via round or itself
    expect(ids.some((id) => id === "t_fail" || id === "g1")).toBe(true);
  });

  it("keeps full Trajectory/Trace when Relevant filter is off (default after Finding)", () => {
    const gen = obs({
      span_id: "g1",
      name: "opencode.generation",
      span_type: "generation",
    });
    const toolOk = obs({
      span_id: "t_ok",
      parent_span_id: "g1",
      name: "read",
      span_type: "tool",
    });
    const toolFail = obs({
      span_id: "t_fail",
      parent_span_id: "g1",
      name: "write",
      span_type: "tool",
      status_code: "ERROR",
    });
    const details = new Map<string, SpanDetail>([
      [gen.span_id, { ...gen, attributes: {} }],
      [
        toolOk.span_id,
        {
          ...toolOk,
          attributes: { "gen_ai.tool.name": "read", "sp.output": "ok" },
        },
      ],
      [
        toolFail.span_id,
        {
          ...toolFail,
          attributes: { "gen_ai.tool.name": "write", "sp.output": "boom" },
        },
      ],
    ]);
    const traj = buildSessionTrajectory([gen, toolOk, toolFail], details);
    const forest = trajectoryForest(traj.narrative);
    const evidenceIds = new Set(["t_fail"]);

    // Default after creating a Finding: Relevant is off → all acts remain.
    const all = filterTrajectoryTree(forest, (n) =>
      matchesSessionListFilter(n, { relevantOnly: false, evidenceIds, search: "" }),
    );
    const allFlat = flattenVisibleNodes(all, collectExpandableIds(all));
    expect(allFlat.map((n) => n.id)).toEqual(
      expect.arrayContaining(["g1", "t_ok", "t_fail"]),
    );

    // Opt-in Relevant narrows to pins + failures (and ancestors that keep them).
    const relevant = filterTrajectoryTree(forest, (n) =>
      matchesSessionListFilter(n, { relevantOnly: true, evidenceIds, search: "" }),
    );
    const relevantFlat = flattenVisibleNodes(relevant, collectExpandableIds(relevant));
    const relevantIds = relevantFlat.map((n) => n.id);
    expect(relevantIds).toContain("t_fail");
    expect(relevantIds).not.toContain("t_ok");
  });

  it("uses tool name as label, not raw JSON output", () => {
    const acts = [
      obs({
        span_id: "t1",
        name: "sp_grep",
        span_type: "tool",
      }),
    ];
    const details = new Map<string, SpanDetail>([
      [
        "t1",
        {
          ...acts[0]!,
          attributes: {
            "gen_ai.tool.name": "sp_grep",
            "sp.input": JSON.stringify({ pattern: "RestTemplate" }),
            "sp.output": JSON.stringify({
              title: "sp_grep",
              output: "sp_grep: SoftProbe source resource is not provisioned",
            }),
          },
        },
      ],
    ]);
    const { tools } = foldRoundActs(acts, details);
    expect(tools[0]!.label).toBe("sp_grep");
    expect(tools[0]!.preview).toContain("not provisioned");
    expect(tools[0]!.preview).not.toContain('{"title"');
  });

  it("flattens Trajectory so tools are visible without expand", () => {
    const gen = obs({
      span_id: "g1",
      name: "opencode.generation",
      span_type: "generation",
    });
    const reasoning = obs({
      span_id: "r1",
      parent_span_id: "g1",
      name: "opencode.generation.reasoning",
      span_type: "event",
    });
    const tool = obs({
      span_id: "t1",
      parent_span_id: "g1",
      name: "sp_grep",
      span_type: "tool",
    });
    const details = new Map<string, SpanDetail>([
      [gen.span_id, { ...gen, attributes: {} }],
      [
        reasoning.span_id,
        {
          ...reasoning,
          attributes: { "sp.output": JSON.stringify({ text: "thinking…" }) },
        },
      ],
      [
        tool.span_id,
        {
          ...tool,
          attributes: {
            "gen_ai.tool.name": "sp_grep",
            "sp.output": JSON.stringify({ title: "sp_grep", output: "ok" }),
          },
        },
      ],
    ]);
    const traj = buildSessionTrajectory([gen, reasoning, tool], details);
    const forest = trajectoryForest(traj.narrative);
    expect(forest.some((n) => n.kind === "round" && n.children?.some((c) => c.kind === "tool"))).toBe(
      true,
    );
    const flat = flattenVisibleNodes(forest, collectExpandableIds(forest));
    expect(flat.map((n) => n.kind)).toContain("thought");
    expect(flat.map((n) => n.kind)).toContain("tool");
    expect(flat.find((n) => n.kind === "tool")?.label).toBe("sp_grep");
    const llmCall = flat.find((n) => n.kind === "round");
    expect(llmCall?.preview).toBeUndefined();
    expect(llmCall?.childSummary).toBeUndefined();
    expect(nodeListTitle(llmCall!)).toBe("LLM call");
    expect(flat.find((n) => n.kind === "thought")?.depth).toBe(1);

    const tree = traceTree(traj.traceRoots);
    expect(tree[0]?.kind).toBe("turn");
    expect(tree[0]?.children?.[0]?.kind).toBe("round");
    expect(tree[0]?.children?.[0]?.children?.some((c) => c.kind === "tool")).toBe(true);
  });

  it("treeRailKind draws branch then end under a parent", () => {
    const nodes = [
      { depth: 0 },
      { depth: 1 },
      { depth: 1 },
      { depth: 1 },
    ];
    expect(treeRailKind(nodes, 1, 0)).toBe("branch");
    expect(treeRailKind(nodes, 2, 0)).toBe("branch");
    expect(treeRailKind(nodes, 3, 0)).toBe("end");
    expect(treeRailKind(nodes, 0, 0)).toBe("blank");
  });

  it("labels tools by gen_ai.tool.name, not output title path", () => {
    const gen = obs({
      span_id: "g1",
      name: "opencode.generation",
      span_type: "generation",
      model_name: "claude",
    });
    const tool = obs({
      span_id: "t1",
      name: "read",
      span_type: "tool",
      parent_span_id: "g1",
    });
    const details = new Map<string, SpanDetail>([
      [gen.span_id, { ...gen, attributes: {}, events: [] }],
      [
        tool.span_id,
        {
          ...tool,
          attributes: {
            "gen_ai.tool.name": "read",
            "sp.input": JSON.stringify({
              filePath: "C:\\Users\\Gao\\.spcode\\sessions\\5625045b2aeec\\file.ts",
            }),
            "sp.output": JSON.stringify({
              title: "C:\\Users\\Gao\\.spcode\\sessions\\5625045b2aeec\\file.ts",
              output: "file contents…",
            }),
          },
        },
      ],
    ]);
    const traj = buildSessionTrajectory([gen, tool], details);
    const read = traj.narrative
      .flatMap((n) => n.children ?? [])
      .find((n) => n.kind === "tool");
    expect(read?.label).toBe("read");
    expect(nodeListTitle(read!)).toBe("read");
  });

  it("nodeDetailContent prefers full span attributes over truncated previews", () => {
    const node = {
      id: "turn-1",
      kind: "turn" as const,
      label: "Turn",
      input: "short…",
      output: "short out…",
    };
    const detail = {
      span_id: "turn-1",
      trace_id: "t",
      name: "opencode.turn",
      span_type: "agent",
      start_time: "2026-01-01T00:00:00Z",
      status_code: "OK",
      attributes: {
        "sp.input": JSON.stringify({
          role: "user",
          parts: [{ type: "text", text: "Follow-up, same agent artifact. Full prompt body here." }],
        }),
        "sp.output": JSON.stringify({
          text: "I traced DynamicClass record/replay end-to-end. Full answer continues with details.",
        }),
      },
    };
    const { input, output } = nodeDetailContent(node, detail as SpanDetail);
    expect(input).toContain("Full prompt body here");
    expect(output).toContain("Full answer continues");
    expect(input.includes("…")).toBe(false);
  });

  it("loads Softprobe LangChain fixture with user prompt + tool under generation", async () => {
    const raw = await import("./fixtures/langchain-react-agent-spans.json");
    const payload = raw.default as {
      spans: SpanDetail[];
    };
    const spans = payload.spans as SpanSummary[];
    const details = new Map(
      payload.spans.map((o) => [o.span_id, o as SpanDetail]),
    );
    const traj = buildSessionTrajectory(spans, details);
    expect(traj.narrative.some((n) => n.kind === "user")).toBe(true);
    expect(
      traj.narrative.some((n) => n.kind === "round") ||
        traj.turns.some((t) => t.rounds.length > 0),
    ).toBe(true);
  });

  it("synthesizes User act from gen_ai.content.prompt when no *.user event", () => {
    const gen = obs({
      span_id: "gen-lc",
      name: "ChatOpenAI",
      span_type: "generation",
      parent_span_id: "agent-lc",
      start_time: "2026-09-09T02:24:52.170Z",
      end_time: "2026-09-09T02:24:54.978Z",
    });
    const agent = obs({
      span_id: "agent-lc",
      name: "ReAct Agent",
      span_type: "agent",
      start_time: "2026-09-09T02:24:52.000Z",
      end_time: "2026-09-09T02:24:56.000Z",
    });
    const tool = obs({
      span_id: "tool-lc",
      parent_span_id: "gen-lc",
      name: "multiply",
      span_type: "tool",
      start_time: "2026-09-09T02:24:55.000Z",
      end_time: "2026-09-09T02:24:55.500Z",
    });
    const details = new Map<string, SpanDetail>([
      [
        gen.span_id,
        {
          ...gen,
          attributes: { "sp.input": JSON.stringify({ prompts: ["What is 3 times 7?"] }) },
          events: [
            {
              name: "gen_ai.content.prompt",
              time: gen.start_time,
              attributes: {
                content: JSON.stringify([
                  { role: "user", content: "What is 3 times 7? Use the multiply tool." },
                ]),
              },
            },
            {
              name: "gen_ai.content.completion",
              time: gen.end_time!,
              attributes: {
                content: JSON.stringify([
                  { role: "assistant", content: "", tool_calls: [{ id: "call_1", name: "multiply" }] },
                ]),
              },
            },
          ],
        },
      ],
      [
        tool.span_id,
        {
          ...tool,
          attributes: {
            "gen_ai.tool.name": "multiply",
            "sp.output": "21",
          },
        },
      ],
    ]);
    const traj = buildSessionTrajectory([agent, gen, tool], details);
    const users = traj.narrative.filter((n) => n.kind === "user");
    expect(users.length).toBeGreaterThanOrEqual(1);
    expect(users[0]?.output).toContain("3 times 7");
    const tools = traj.narrative.flatMap((n) =>
      n.kind === "round" ? n.children?.filter((c) => c.kind === "tool") ?? [] : [],
    );
    expect(tools.some((t) => t.label === "multiply" || t.id === "tool-lc")).toBe(true);
    const roundDetail = nodeDetailContent(
      traj.narrative.find((n) => n.kind === "round")!,
      details.get("gen-lc"),
    );
    expect(roundDetail.input).toContain("3 times 7");
  });

  it("renders complete prompts, tool calls, tool payloads, errors, and bounded Turn durations for OTel GenAI v1.37+ travel session", async () => {
    const { coalesceHttpBodySpans } = await import("./spanSemantics");
    const raw = await import("./fixtures/otel-travel-session-spans.json");
    const session = raw.default as unknown as { spans: SpanDetail[] };
    const coalesced = coalesceHttpBodySpans(session.spans);

    const traj = buildSessionTrajectory(coalesced.spans, coalesced.details);
    expect(traj.turns).toHaveLength(7);

    expect(traj.turns[0]?.duration).toBe("2.1s");
    for (const turn of traj.turns) {
      expect(turn.duration).not.toContain("m ");
    }

    const llmCall = traj.byId.get("100000000000002c")!;
    expect(llmCall).toBeDefined();
    expect(llmCall.kind).toBe("round");
    expect(llmCall.priorHistoryCount).toBe(2);
    expect(llmCall.systemText).toBeTruthy();

    const llmContent = nodeDetailContent(llmCall, coalesced.details.get("100000000000002c"));
    expect(llmContent.input).toContain("SFO to SEA, Jan 14");
    expect(llmContent.output).toContain("travel_search");
    expect(llmContent.output).not.toContain("No assistant text on this node.");

    const searchTool = llmCall.children?.find((c) => c.id === "100000000000002a")!;
    expect(searchTool).toBeDefined();
    expect(searchTool.kind).toBe("tool");
    expect(searchTool.label).toBe("travel_search");

    const searchContent = nodeDetailContent(searchTool, coalesced.details.get("100000000000002a"));
    expect(searchContent.input).toContain('"origin": "SFO"');
    expect(searchContent.input).toContain('"destination": "SEA"');
    expect(searchContent.output).toContain('"offers"');
    expect(searchContent.output).toContain("ZZ001");
    expect(searchContent.output).not.toContain("No payload captured.");

    const failedBook = traj.byId.get("1000000000000013")!;
    expect(failedBook.status).toBe("Failed");
    const failedBookContent = nodeDetailContent(
      failedBook,
      coalesced.details.get("1000000000000013"),
    );
    expect(failedBookContent.output).toMatch(/400|error|reservation|book/i);
    expect(traj.turns[4]?.status).toBe("Failed");
    expect(traj.turns[6]?.status).toBe("Failed");
  });

  it("builds Trajectory nodes for pure OTel GenAI v1.37+, OpenInference RETRIEVER, and OpenCode tool-only generations", () => {
    const oiAgent: SpanDetail = {
      ...obs({ span_id: "oi-ag", name: "RAGAgent", span_type: "span" }),
      attributes: { "openinference.span.kind": "AGENT" },
    };
    const oiGen: SpanDetail = {
      ...obs({
        span_id: "oi-gen",
        parent_span_id: "oi-ag",
        name: "ChatOpenAI",
        span_type: "span",
        start_time: "2026-09-09T02:24:52.100Z",
        end_time: "2026-09-09T02:24:53.000Z",
      }),
      attributes: {
        "openinference.span.kind": "LLM",
        "llm.input_messages.0.message.role": "user",
        "llm.input_messages.0.message.content": "Refund policy for promo fares?",
        "llm.output_messages.0.message.role": "assistant",
        "llm.output_messages.0.message.content": "Checking policy documents.",
      },
    };
    const oiRet: SpanDetail = {
      ...obs({
        span_id: "oi-ret",
        parent_span_id: "oi-ag",
        name: "PolicyRetriever",
        span_type: "span",
        start_time: "2026-09-09T02:24:53.100Z",
        end_time: "2026-09-09T02:24:53.400Z",
      }),
      attributes: {
        "openinference.span.kind": "RETRIEVER",
        "input.value": "promo fare refund",
        "retrieval.documents.0.document.id": "pol-1",
        "retrieval.documents.0.document.content": "Promo fares are non-refundable after 24h.",
        "retrieval.documents.0.document.score": "0.91",
      },
    };
    const oiDetails = new Map<string, SpanDetail>([
      [oiAgent.span_id, oiAgent],
      [oiGen.span_id, oiGen],
      [oiRet.span_id, oiRet],
    ]);
    const oiTraj = buildSessionTrajectory([oiAgent, oiGen, oiRet], oiDetails);
    const retNode = oiTraj.byId.get("oi-ret")!;
    expect(retNode.kind).toBe("retriever");
    expect(retNode.retrievedDocuments).toHaveLength(1);
    expect(nodeDetailContent(retNode, oiRet).output).toContain(
      "Promo fares are non-refundable after 24h.",
    );

    const ocTurn: SpanDetail = {
      ...obs({ span_id: "oc-turn", name: "opencode.turn", span_type: "agent" }),
      attributes: {
        "sp.input": JSON.stringify([
          { role: "user", parts: [{ type: "text", text: "Run tests in cli/" }] },
        ]),
      },
    };
    const ocGen: SpanDetail = {
      ...obs({
        span_id: "oc-gen",
        parent_span_id: "oc-turn",
        name: "opencode.generation",
        span_type: "generation",
      }),
      attributes: {
        "sp.tool.call_names": 'sp.json:["bash"]',
        "sp.tool.call_ids": 'sp.json:["call_bash_1"]',
      },
    };
    const ocDetails = new Map<string, SpanDetail>([
      [ocTurn.span_id, ocTurn],
      [ocGen.span_id, ocGen],
    ]);
    const ocTraj = buildSessionTrajectory([ocTurn, ocGen], ocDetails);
    const ocRound = ocTraj.byId.get("oc-gen")!;
    expect(ocRound.input).toContain("Run tests in cli/");
    expect(ocRound.output).toContain("bash");
  });

  it("places synthesized User prompt before all rounds in a multi-round turn even when spans arrive in reverse order", async () => {
    const { coalesceHttpBodySpans } = await import("./spanSemantics");
    const raw = await import("./fixtures/otel-travel-session-spans.json");
    const session = raw.default as unknown as { spans: SpanDetail[] };
    const coalesced = coalesceHttpBodySpans([...session.spans].reverse());
    const traj = buildSessionTrajectory(coalesced.spans, coalesced.details);
    const turn2Items = traj.narrative.filter((n) => n.turnIndex === 2);
    expect(turn2Items[0]?.kind).toBe("user");
    expect(turn2Items[0]?.preview).toContain("SFO to SEA, Jan 14");
    expect(turn2Items[1]?.id).toBe("100000000000002c");
  });

  it("builds trajectory for Cursor/Claude Code hook spans and Codex synthesized spans", () => {
    const cursorTurn = obs({
      span_id: "cursor-turn-1",
      name: "cursor.turn",
      span_type: "agent",
      start_time: "2026-04-01T12:00:00.000Z",
      end_time: "2026-04-01T12:00:05.000Z",
      attributes: {
        "sp.observation.type": "agent",
        "gen_ai.operation.name": "invoke_agent",
      },
    });
    const cursorUser = obs({
      span_id: "cursor-user-1",
      name: "cursor.user",
      span_type: "user",
      parent_span_id: "cursor-turn-1",
      start_time: "2026-04-01T12:00:00.100Z",
      end_time: "2026-04-01T12:00:00.100Z",
      attributes: {
        "sp.observation.type": "user",
        "sp.input": "Run tests",
      },
    });
    const cursorTool = obs({
      span_id: "cursor-tool-1",
      name: "cursor.tool.Shell",
      span_type: "tool",
      parent_span_id: "cursor-turn-1",
      start_time: "2026-04-01T12:00:01.000Z",
      end_time: "2026-04-01T12:00:02.000Z",
      attributes: {
        "sp.observation.type": "tool",
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": "Shell",
        "sp.input": "{\"command\":\"npm test\"}",
        "sp.output": "ok",
      },
    });
    const cursorGen = obs({
      span_id: "cursor-gen-1",
      name: "cursor.generation",
      span_type: "generation",
      parent_span_id: "cursor-turn-1",
      start_time: "2026-04-01T12:00:03.000Z",
      end_time: "2026-04-01T12:00:04.500Z",
      attributes: {
        "sp.observation.type": "generation",
        "gen_ai.operation.name": "chat",
        "sp.output": "All tests passed.",
      },
    });

    const cursorTraj = buildSessionTrajectory(
      [cursorTurn, cursorUser, cursorTool, cursorGen],
      new Map(),
    );
    expect(cursorTraj.turns).toHaveLength(1);
    expect(cursorTraj.turns[0]?.rounds.length).toBeGreaterThan(0);

    const codexUser = obs({
      span_id: "codex-user-1",
      name: "codex.user",
      span_type: "user",
      start_time: "2026-04-01T13:00:00.000Z",
      end_time: "2026-04-01T13:00:00.000Z",
      attributes: { "sp.observation.type": "user", "sp.input": "Fix lint" },
    });
    const codexGen = obs({
      span_id: "codex-gen-1",
      name: "codex.generation",
      span_type: "generation",
      start_time: "2026-04-01T13:00:00.100Z",
      end_time: "2026-04-01T13:00:01.000Z",
      attributes: {
        "sp.observation.type": "generation",
        "gen_ai.operation.name": "chat",
        "gen_ai.request.model": "gpt-5-codex",
      },
    });
    const codexTool = obs({
      span_id: "codex-tool-1",
      name: "codex.tool.shell",
      span_type: "tool",
      start_time: "2026-04-01T13:00:01.100Z",
      end_time: "2026-04-01T13:00:02.000Z",
      attributes: {
        "sp.observation.type": "tool",
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": "shell",
        "sp.output": "clean",
      },
    });
    const codexTraj = buildSessionTrajectory([codexUser, codexGen, codexTool], new Map());
    expect(codexTraj.turns).toHaveLength(1);
    expect(codexTraj.roundCount).toBeGreaterThanOrEqual(1);
  });
});
