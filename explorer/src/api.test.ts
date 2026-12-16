import { afterEach, describe, expect, it, vi } from "vitest";
import { parseSpanNodeId, spanNodeId } from "./e2eForest";

import {
  __gate,
  apiFailureDetail,
  applyRouteToSearchParams,
  defaultFilters,
  executeSqlQuery,
  filtersFromSearchParams,
  filtersToSearchParams,
  getSpan,
  getTrace,
  routeFromSearchParams,
  searchSpans,
  searchSessions,
  searchSessionsByAgentName,
  type ExplorerConfig,
  type SpanSummary,
  type SearchFilters,
  type SessionSummary,
} from "./api";

const CFG: ExplorerConfig = { baseUrl: "http://test.local", softprobeApiKey: "t" };

const F: SearchFilters = {
  range: "",
  from: "2026-01-01T00:00:00Z",
  to: "2026-01-02T00:00:00Z",
  sessionId: "",
  traceId: "",
  modelName: "",
  userId: "",
  agent: "",
  status: "",
  spanTypes: "",
  query: "",
};

function obs(id: string, session = "s1"): SpanSummary {
  return {
    trace_id: "tr",
    span_id: id,
    session_id: session,
    name: id,
    span_type: "tool",
    start_time: "2026-01-01T00:00:00Z",
  };
}

/** fetch 桩：按 URL 子串路由；队列多于一条时逐条消费，只剩一条就反复复读 */
function stubFetch(routes: Record<string, unknown[]>) {
  const calls: Array<{ url: string; method?: string; body?: Record<string, unknown> }> = [];
  const fn = vi.fn(async (input: unknown, init?: { method?: string; body?: unknown }) => {
    const url = String(input);
    calls.push({
      url,
      method: init?.method,
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
    });
    const key = Object.keys(routes).find((k) => url.includes(k));
    if (!key) return { ok: false, status: 404, text: async () => "{}" } as Response;
    const queue = routes[key]!;
    const payload = queue.length > 1 ? queue.shift() : queue[0];
    return { ok: true, status: 200, text: async () => JSON.stringify(payload) } as Response;
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("searchSpans —— onPage 与结果都去重（线上每 span 3 份副本）", () => {
  it("按 span_id 保留首份:最终列表与逐页回调都不带副本", async () => {
    stubFetch({
      "/v1/spans/search": [
        { items: [obs("a"), obs("a"), obs("a"), obs("b")], next_cursor: "c2" },
        { items: [obs("b"), obs("c")], next_cursor: null },
      ],
    });
    const pages: Array<{ ids: string[]; done: boolean }> = [];
    const res = await searchSpans(CFG, F, undefined, (soFar, done) =>
      pages.push({ ids: soFar.map((o) => o.span_id), done }),
    );
    expect(res.items.map((o) => o.span_id)).toEqual(["a", "b", "c"]);
    expect(res.truncated).toBe(false);
    // 修复前第一页回调吐的是 [a,a,a,b] —— 客户端聚合计数直接 ×3
    expect(pages).toEqual([
      { ids: ["a", "b"], done: false },
      { ids: ["a", "b", "c"], done: true },
    ]);
  });

  it("maxPages 上限生效:到页数就停,如实 truncated", async () => {
    const calls = stubFetch({
      "/v1/spans/search": [
        { items: [obs("x1")], next_cursor: "more" },
        { items: [obs("x2")], next_cursor: "more" },
        { items: [obs("x3")], next_cursor: "more" },
      ],
    });
    const res = await searchSpans(CFG, F, undefined, undefined, 3);
    expect(calls.filter((c) => c.url.includes("/v1/spans/search"))).toHaveLength(3);
    expect(calls.every((c) => !c.url.includes("/api/thelake"))).toBe(true);
    expect(res.items).toHaveLength(3);
    expect(res.truncated).toBe(true);
  });
});

describe("searchSessionsByAgentName —— connection check uses agent_name only", () => {
  it("POSTs sessions/search with agent_name and does not call spans/search", async () => {
    const serverRow: SessionSummary = {
      session_id: "sess-thenew",
      start_time: "2026-01-01T00:00:00Z",
      trace_count: 1,
      span_count: 2,
      error_count: 0,
      total_tokens: 20,
      total_cost: null,
      agent_name: "TheNewAgent",
      user_ids: [],
      models: ["gpt-4o-mini"],
    };
    const calls = stubFetch({
      "/v1/sessions/search": [
        { items: [serverRow], next_cursor: null, cursor_supported: true },
      ],
    });
    const items = await searchSessionsByAgentName(CFG, "TheNewAgent");
    expect(items).toEqual([serverRow]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain("/v1/sessions/search");
    expect(calls[0]!.url).not.toContain("/api/thelake");
    expect(calls[0]!.body).toMatchObject({ agent_name: "TheNewAgent", limit: 1 });
    expect(calls.some((c) => c.url.includes("/spans/search"))).toBe(false);
  });

  it("empty agent name skips the network", async () => {
    const calls = stubFetch({ "/v1/sessions/search": [{ items: [] }] });
    expect(await searchSessionsByAgentName(CFG, "  ")).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

describe("searchSessions —— summary-only, no span scan", () => {
  it("POSTs sessions/search only and keeps server summary counts", async () => {
    const serverRow: SessionSummary = {
      session_id: "s1",
      start_time: "2026-01-01T00:00:00Z",
      trace_count: 1,
      span_count: 30,
      error_count: 9,
      total_tokens: null,
      total_cost: null,
      user_ids: [],
      models: [],
    };
    const calls = stubFetch({
      "/v1/sessions/search": [
        { items: [serverRow], next_cursor: null, cursor_supported: false },
      ],
      "/v1/spans/search": [
        { items: [obs("o1")], next_cursor: null },
      ],
    });
    const res = await searchSessions({ ...CFG }, { ...F, to: "2026-01-03T00:00:00Z" });
    expect(calls.filter((c) => c.url.includes("/v1/sessions/search"))).toHaveLength(1);
    expect(
      calls.filter((c) => c.url.includes("/v1/spans/search")),
    ).toHaveLength(0);
    expect(res.items[0]!.span_count).toBe(30);
    expect(res.items[0]!.error_count).toBe(9);
    expect(res.serverSide).toBe(true);
    expect(res.childOf).toBeNull();
  });
});

describe("并发闸门 —— 槽位移交不超发(后端超 3 就 503)", () => {
  it("release 有等待者时槽位直接移交,后到的 acquire 排队", async () => {
    await __gate.acquire();
    await __gate.acquire();
    await __gate.acquire(); // 3/3
    let w1In = false;
    const w1 = __gate.acquire().then(() => {
      w1In = true;
    });
    __gate.release(); // 槽位应直接移交给 w1,计数不让出
    let w2In = false;
    const w2 = __gate.acquire().then(() => {
      w2In = true;
    });
    // 修复前的「先减计数再唤醒」会让 w2 在 w1 自增前插进空槽,并发冲到 4
    await new Promise((r) => setTimeout(r, 0));
    expect(w1In).toBe(true);
    expect(w2In).toBe(false);
    __gate.release(); // 移交给 w2
    await w2;
    expect(w2In).toBe(true);
    await w1;
    // 清场:5 次 acquire 配 5 次 release,不往其他测试漏计数
    __gate.release();
    __gate.release();
    __gate.release();
  });

  it("压力:60 个任务任意时刻在途 ≤ 3", async () => {
    let cur = 0;
    let max = 0;
    const task = async () => {
      await __gate.acquire();
      cur++;
      max = Math.max(max, cur);
      await new Promise((r) => setTimeout(r, Math.random() * 6));
      cur--;
      __gate.release();
    };
    await Promise.all(Array.from({ length: 60 }, () => task()));
    expect(max).toBeLessThanOrEqual(3);
    expect(cur).toBe(0);
  });
});

describe("apiFailureDetail", () => {
  it("prefers TheLake error text over opaque HTTP status text", () => {
    expect(
      apiFailureDetail(
        { error: 'Query execution failed: Parser Error: syntax error at or near "bad"' },
        500,
        "Internal Server Error",
      ),
    ).toContain("Parser Error");
    expect(apiFailureDetail({ message: "from message" }, 500, "Internal Server Error")).toBe(
      "from message",
    );
    expect(apiFailureDetail({}, 500, "Internal Server Error")).toBe("500 Internal Server Error");
  });
});

describe("executeSqlQuery", () => {
  it("posts SQL to /v1/query/sql and refuses a blank query before fetch", async () => {
    const calls = stubFetch({
      "/v1/query/sql": [{ columns: ["n"], rows: [[1], [2]], row_count: 9 }],
    });
    await expect(executeSqlQuery(" \n ")).rejects.toThrow();
    expect(calls).toHaveLength(0);
    await expect(executeSqlQuery("select 1")).resolves.toEqual({
      columns: ["n"],
      rows: [[1], [2]],
      rowCount: 9,
    });
    expect(calls[0]?.url).toBe("/v1/query/sql");
    expect(calls[0]?.body).toEqual({ sql: "select 1" });
  });

  it("surfaces TheLake { error } body instead of 500 Internal Server Error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 500,
        statusText: "Internal Server Error",
        text: async () =>
          JSON.stringify({
            error: 'Query execution failed: Parser Error: syntax error at or near "bad"',
          }),
      })),
    );
    await expect(executeSqlQuery("bad")).rejects.toThrow(/Parser Error/);
  });
});

describe("deep-link routes", () => {
  it("preserves a trace-scoped Graph selection across a URL reload and view change", () => {
    const stepId = spanNodeId("trace-b", "shared-span");
    const route = { kind: "product-session" as const, sessionId: "session", stepId, view: "e2e" as const };
    const search = applyRouteToSearchParams(new URLSearchParams(), route).toString();
    const restored = routeFromSearchParams(new URLSearchParams(search));
    expect(restored).toMatchObject(route);
    if (restored.kind !== "product-session") throw new Error("Expected product session route");
    expect(parseSpanNodeId(restored.stepId)).toEqual({ traceId: "trace-b", spanId: "shared-span" });
    const otherView = applyRouteToSearchParams(new URLSearchParams(search), { ...route, view: "trace" });
    expect(parseSpanNodeId(routeFromSearchParams(otherView).kind === "product-session" ? otherView.get("step") ?? undefined : undefined))
      .toEqual({ traceId: "trace-b", spanId: "shared-span" });
  });
  it("preserves Finding filters alongside server filters and detail routes", () => {
    const filters = { ...defaultFilters(), agent: "Support", findingStates: "confirmed,dismissed" };
    const params = applyRouteToSearchParams(filtersToSearchParams(filters), { kind: "product-session", sessionId: "s1", findingId: "f1" });
    expect(filtersFromSearchParams(params)).toEqual(filters);
    const none = filtersToSearchParams({ ...filters, findingStates: "none" });
    expect(filtersFromSearchParams(none).findingStates).toBe("none");
  });
  it("round-trips the selected Finding and return list without leaking them to other routes", () => {
    const route = { kind: "product-session" as const, sessionId: "s/one", stepId: "span-1", findingId: "f&2", returnTo: "findings" as const };
    const params = applyRouteToSearchParams(new URLSearchParams("agent=Refund"), route);
    expect(routeFromSearchParams(params)).toEqual(route);
    expect(params.get("agent")).toBe("Refund");
    applyRouteToSearchParams(params, { kind: "tab", tab: "findings" });
    expect(params.has("finding")).toBe(false);
    expect(params.has("returnTo")).toBe(false);
    expect(params.has("step")).toBe(false);
  });
  it("round-trips list, session, and settings URLs", () => {
    const cases = [
      { route: { kind: "list" as const }, expected: "" },
      { route: { kind: "session" as const, sessionId: "ses-1", spanId: "span-1" }, expected: "session=ses-1&span=span-1" },
      { route: { kind: "settings" as const }, expected: "settings=1" },
    ];
    for (const { route, expected } of cases) {
      const params = applyRouteToSearchParams(new URLSearchParams(), route);
      expect(params.toString()).toBe(expected);
      expect(routeFromSearchParams(params)).toEqual(route);
    }
  });
  it("round-trips the SQL tab and leaves Sessions as the default with no tab param", () => {
    const route = { kind: "tab" as const, tab: "sql" as const };
    const params = applyRouteToSearchParams(new URLSearchParams(), route);
    expect(params.toString()).toBe("tab=sql");
    expect(routeFromSearchParams(params)).toEqual(route);
    const sessions = applyRouteToSearchParams(new URLSearchParams("tab=sql"), { kind: "tab", tab: "sessions" });
    expect(sessions.has("tab")).toBe(false);
    expect(routeFromSearchParams(sessions)).toEqual({ kind: "list" });
  });

  it("round-trips the Blackbox MCP page as a primary tab", () => {
    const route = { kind: "tab" as const, tab: "blackbox-mcp" as const };
    const params = applyRouteToSearchParams(new URLSearchParams("range=7d"), route);
    expect(params.get("tab")).toBe("blackbox-mcp");
    expect(routeFromSearchParams(params)).toEqual(route);
  });

  it("ignores legacy review deep links", () => {
    expect(routeFromSearchParams(new URLSearchParams("review=finding-1&traceId=trace-1"))).toEqual({
      kind: "list",
    });
  });

  it("round-trips product session view query", () => {
    const route = {
      kind: "product-session" as const,
      sessionId: "ses-1",
      stepId: "span-1",
      view: "trace" as const,
    };
    const params = applyRouteToSearchParams(new URLSearchParams(), route);
    expect(params.toString()).toBe("productSession=ses-1&step=span-1&view=trace");
    expect(routeFromSearchParams(params)).toEqual(route);
    const e2e = applyRouteToSearchParams(new URLSearchParams(), {
      kind: "product-session",
      sessionId: "ses-1",
      view: "e2e",
    });
    expect(e2e.toString()).toBe("productSession=ses-1&view=e2e");
    expect(routeFromSearchParams(e2e)).toEqual({
      kind: "product-session",
      sessionId: "ses-1",
      stepId: undefined,
      view: "e2e",
    });
    const replay = applyRouteToSearchParams(new URLSearchParams(), {
      kind: "product-session",
      sessionId: "ses-1",
      view: "replay",
    });
    expect(replay.toString()).toBe("productSession=ses-1&view=replay");
    expect(routeFromSearchParams(replay).view).toBe("replay");
    const labels = applyRouteToSearchParams(new URLSearchParams(), {
      kind: "product-session", sessionId: "ses-1", view: "labels",
    });
    expect(routeFromSearchParams(labels).view).toBe("labels");
  });

  it("maps legacy view=turns to trajectory", () => {
    const params = new URLSearchParams("productSession=ses-1&view=turns");
    expect(routeFromSearchParams(params)).toEqual({
      kind: "product-session",
      sessionId: "ses-1",
      stepId: undefined,
      view: "trajectory",
    });
  });
});

describe("annotation scores (019)", () => {
  it("listScoreConfigs GETs /v1/score-configs", async () => {
    const { listScoreConfigs } = await import("./api");
    const calls = stubFetch({
      "/v1/score-configs": [
        {
          items: [
            {
              config_id: "c1",
              timestamp: "2026-01-01T00:00:00Z",
              name: "correctness",
              data_type: "boolean",
            },
          ],
        },
      ],
    });
    const items = await listScoreConfigs(CFG);
    expect(items).toHaveLength(1);
    expect(items[0]!.name).toBe("correctness");
    expect(calls[0]!.url).toBe("/v1/score-configs");
  });

  it("createScoreConfig POSTs canonical /v1/score-configs (not legacy /v1/llm/score-configs)", async () => {
    const { createScoreConfig } = await import("./api");
    const payload = {
      config_id: "cfg-custom-1",
      timestamp: "2026-12-08T00:00:00Z",
      name: "refund_compliance",
      data_type: "categorical" as const,
      categories: ["pass", "fail"],
      description: "Did the agent follow refund policy?",
      min_value: null,
      max_value: null,
      metadata: { label_role: "review", label_target: "session" },
    };
    const calls = stubFetch({
      "/v1/score-configs": [payload],
    });
    const created = await createScoreConfig(CFG, payload);
    expect(created.config_id).toBe("cfg-custom-1");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toContain("/v1/score-configs");
    expect(calls[0]!.url).not.toContain("/v1/llm/");
    expect(calls[0]!.url).not.toContain("/api/thelake");
    expect(calls[0]!.body).toMatchObject({ config_id: "cfg-custom-1", name: "refund_compliance" });
  });

  it("createScore POSTs typed body with config_id and source annotation", async () => {
    const { createScore } = await import("./api");
    const calls = stubFetch({
      "/v1/scores": [
        {
          score_id: "s1",
          name: "correctness",
          data_type: "boolean",
          boolean_value: true,
          source: "annotation",
          config_id: "c1",
        },
      ],
    });
    const score = await createScore(CFG, {
      scoreId: "s1",
      name: "correctness",
      dataType: "boolean",
      booleanValue: true,
      spanId: "aaaaaaaaaaaaaaaa",
      traceId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      sessionId: "sess-1",
      configId: "c1",
      authorId: "reviewer@example.com",
      source: "annotation",
    });
    expect(score.score_id).toBe("s1");
    expect(calls[0]!.body).toMatchObject({
      score_id: "s1",
      name: "correctness",
      data_type: "boolean",
      boolean_value: true,
      string_value: null,
      numeric_value: null,
      source: "annotation",
      config_id: "c1",
      author_id: "reviewer@example.com",
      span_id: "aaaaaaaaaaaaaaaa",
    });
  });

  it("createVerdict POSTs through createScore as categorical human_verdict", async () => {
    const { createVerdict } = await import("./api");
    const calls = stubFetch({
      "/v1/scores": [
        {
          score_id: "v1",
          name: "human_verdict",
          data_type: "categorical",
          string_value: "wrong",
          source: "annotation",
        },
      ],
    });
    await createVerdict(CFG, {
      verdict: "wrong",
      sessionId: "sess-1",
      comment: "note",
    });
    expect(calls[0]!.body).toMatchObject({
      name: "human_verdict",
      data_type: "categorical",
      string_value: "wrong",
      source: "annotation",
      comment: "note",
      session_id: "sess-1",
      config_id: null,
    });
  });

  it("getTrace supplies finite default from/to bounds and forwards session_id across pages", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-12T20:00:00Z"));

    const calls = stubFetch({
      "/v1/traces/trace-abc": [
        {
          trace: {
            trace_id: "trace-abc",
            session_id: "ses-1",
            start_time: "2026-11-12T19:00:00Z",
            end_time: "2026-11-12T19:05:00Z",
            span_count: 2,
          },
          spans: [{ ...obs("sp-1", "ses-1"), attributes: {}, events: [] }],
          scores: [],
          next_span_cursor: "cur-2",
        },
        {
          trace: {
            trace_id: "trace-abc",
            session_id: "ses-1",
            start_time: "2026-11-12T19:00:00Z",
            end_time: "2026-11-12T19:05:00Z",
            span_count: 2,
          },
          spans: [{ ...obs("sp-2", "ses-1"), attributes: {}, events: [] }],
          scores: [],
          next_span_cursor: null,
        },
      ],
    });

    const detail = await getTrace(CFG, "trace-abc", undefined, "ses-1");
    expect(detail.spans.map((s) => s.span_id)).toEqual(["sp-1", "sp-2"]);
    expect(calls).toHaveLength(2);

    const firstUrl = new URL(calls[0]!.url, "http://test.local");
    expect(firstUrl.searchParams.get("from")).toBe("2026-08-14T20:00:00.000Z");
    expect(firstUrl.searchParams.get("to")).toBe("2026-11-12T20:05:00.000Z");
    expect(firstUrl.searchParams.get("session_id")).toBe("ses-1");
    expect(firstUrl.searchParams.get("limit")).toBe("200");

    const secondUrl = new URL(calls[1]!.url, "http://test.local");
    expect(secondUrl.searchParams.get("from")).toBe("2026-08-14T20:00:00.000Z");
    expect(secondUrl.searchParams.get("to")).toBe("2026-11-12T20:05:00.000Z");
    expect(secondUrl.searchParams.get("cursor")).toBe("cur-2");
  });

  it("getTrace and getSpan honor explicit bounds and fill omitted span bounds", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-12T20:00:00Z"));

    const calls = stubFetch({
      "/v1/traces/trace-explicit": [
        {
          trace: {
            trace_id: "trace-explicit",
            start_time: "2026-11-01T00:00:00Z",
            end_time: "2026-11-01T01:00:00Z",
            span_count: 0,
          },
          spans: [],
          scores: [],
          next_span_cursor: null,
        },
      ],
      "/v1/spans/span-default": [
        {
          ...obs("span-default", "ses-2"),
          attributes: {},
          events: [],
        },
      ],
    });

    await getTrace(CFG, "trace-explicit", undefined, undefined, {
      from: "2026-11-01T00:00:00Z",
      to: "2026-11-02T00:00:00Z",
    });
    const traceUrl = new URL(calls[0]!.url, "http://test.local");
    expect(traceUrl.searchParams.get("from")).toBe("2026-11-01T00:00:00Z");
    expect(traceUrl.searchParams.get("to")).toBe("2026-11-02T00:00:00Z");

    await getSpan(CFG, "span-default", undefined, undefined, undefined, "ses-2");
    const spanUrl = new URL(calls[1]!.url, "http://test.local");
    expect(spanUrl.searchParams.get("from")).toBe("2026-08-14T20:00:00.000Z");
    expect(spanUrl.searchParams.get("to")).toBe("2026-11-12T20:05:00.000Z");
    expect(spanUrl.searchParams.get("session_id")).toBe("ses-2");
  });
});
