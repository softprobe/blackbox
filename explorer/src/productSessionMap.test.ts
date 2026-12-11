import { describe, expect, it } from "vitest";

import type { SessionSummary } from "./api";
import type { FindingItem } from "./productData";
import {
  filterSessionRows,
  isSkillToolName,
  mapSessionToListRow,
  parseFindingFilter,
  serializeFindingFilter,
  findingFilterLabel,
} from "./productSessionMap";

describe("productSessionMap", () => {
  it("matches any attached Finding, including when the primary Finding has another status", () => {
    const row = { sessionId: "s1", summary: "test", agent: "Agent", date: "", time: "", observedAt: "", nodeCount: 2, errorCount: 0, findingCount: 2, findingStatus: "dismissed" as const, findingStatuses: ["dismissed", "confirmed"] as const };
    const rows = [{ ...row, findingStatuses: [...row.findingStatuses] }];
    expect(filterSessionRows(rows, { agent: null, finding: parseFindingFilter("confirmed") })).toHaveLength(1);
    expect(filterSessionRows(rows, { agent: null, finding: parseFindingFilter("needs-review") })).toHaveLength(0);
    expect(filterSessionRows(rows, { agent: null, finding: parseFindingFilter("none") })).toHaveLength(0);
  });

  it("round-trips all, none, and selected statuses and uses descriptive filter chips", () => {
    for (const value of ["", "none", "confirmed", "needs-review,dismissed"]) {
      expect(serializeFindingFilter(parseFindingFilter(value))).toBe(value);
    }
    expect(findingFilterLabel(parseFindingFilter("confirmed"))).toBe("Confirmed");
    expect(findingFilterLabel(parseFindingFilter("needs-review,dismissed"))).toBe("Needs review +1");
    expect(findingFilterLabel(parseFindingFilter("none"))).toBe("None");
  });
  it("maps session summary to a list row with finding match", () => {
    const session: SessionSummary = {
      session_id: "sess_7b31e0af",
      start_time: "2026-09-02T21:12:00.000Z",
      end_time: "2026-09-02T21:12:05.000Z",
      trace_count: 1,
      span_count: 5,
      error_count: 0,
      total_tokens: 3200,
      total_cost: 0.01,
      agent_name: "Support Refund Agent",
      user_ids: [],
      models: ["gpt-4.1"],
    };
    const findings: Record<string, FindingItem> = {
      refund: {
        id: "refund",
        title: "Refund issued",
        agent: "Support Refund Agent",
        session: "sess_7b31e0af",
        time: "Sep 2 · 14:12",
        observedAt: "2026-09-02T14:12:00-07:00",
        status: "needs-review",
        policy: "Refund Handling",
        rule: "R-04",
        model: "gpt-4.1",
        duration: "4.8s",
        tokens: "3.2k",
        source: "OpenAI",
        trace: "tr_x",
        what: "refund",
        why: "non-refundable",
        expected: "check first",
        root: "missing check",
        steps: [],
      },
    };
    const row = mapSessionToListRow(session, findings);
    expect(row.sessionId).toBe("sess_7b31e0af");
    expect(row.agent).toBe("Support Refund Agent");
    expect(row.findingId).toBe("refund");
    expect(row.findingStatus).toBe("needs-review");
    expect(row.nodeCount).toBe(5);
  });

  it("filters rows by agent and finding status", () => {
    const rows = [
      {
        sessionId: "a",
        summary: "A",
        agent: "Agent A",
        date: "Sep 1",
        time: "1:00 PM",
        observedAt: "2026-09-01T13:00:00Z",
        nodeCount: 3,
        errorCount: 0,
        findingCount: 0,
      },
      {
        sessionId: "b",
        summary: "B",
        agent: "Agent B",
        date: "Sep 1",
        time: "2:00 PM",
        observedAt: "2026-09-01T14:00:00Z",
        nodeCount: 4,
        errorCount: 1,
        findingId: "f1",
        findingStatus: "needs-review" as const,
        findingCount: 1,
      },
    ];
    expect(
      filterSessionRows(rows, {
        agent: null,
        finding: {
          "needs-review": false,
          "no-finding": true,
          confirmed: false,
          dismissed: false,
        },
      }).map((r) => r.sessionId),
    ).toEqual(["a"]);
  });

  it("detects skill tool names", () => {
    expect(isSkillToolName("skill")).toBe(true);
    expect(isSkillToolName("read")).toBe(false);
  });

  it("reports Completed with errors and input+output token fallback on ses_fixture_travel_01", async () => {
    const { mapSessionTechnical } = await import("./productSessionMap");
    const { buildSessionTrajectory } = await import("./sessionTrajectory");
    const { coalesceHttpBodySpans } = await import("./spanSemantics");
    const raw = await import("./fixtures/otel-travel-session-spans.json");
    const session = raw.default as unknown as import("./api").SessionDetail;
    const coalesced = coalesceHttpBodySpans(session.spans);
    const traj = buildSessionTrajectory(coalesced.spans, coalesced.details);

    const tech = mapSessionTechnical(
      { ...session, spans: coalesced.spans },
      null,
      traj,
    );
    expect(tech.outcome).toBe("Completed with errors");
    expect(tech.tokens).toBe("56.6k");
    expect(tech.model).toBe("gemini-3.8-flash");
  });

  it("reports Completed when a failed tool call is followed by a succeeding retry of the same tool in the same turn", async () => {
    const { mapSessionTechnical } = await import("./productSessionMap");
    const { buildSessionTrajectory } = await import("./sessionTrajectory");
    const spans: import("./api").SpanDetail[] = [
      {
        span_id: "turn-1",
        trace_id: "tr-retry",
        name: "invoke_agent",
        span_type: "agent",
        start_time: "2026-10-01T10:00:00Z",
        end_time: "2026-10-01T10:00:05Z",
        status_code: "OK",
        attributes: {},
      },
      {
        span_id: "gen-1",
        parent_span_id: "turn-1",
        trace_id: "tr-retry",
        name: "chat",
        span_type: "generation",
        start_time: "2026-10-01T10:00:00.100Z",
        end_time: "2026-10-01T10:00:01.000Z",
        status_code: "OK",
        attributes: {},
      },
      {
        span_id: "tool-fail-1",
        parent_span_id: "turn-1",
        trace_id: "tr-retry",
        name: "execute_tool travel_book",
        span_type: "tool",
        start_time: "2026-10-01T10:00:01.100Z",
        end_time: "2026-10-01T10:00:02.000Z",
        status_code: "ERROR",
        attributes: { "gen_ai.tool.name": "travel_book" },
      },
      {
        span_id: "gen-2",
        parent_span_id: "turn-1",
        trace_id: "tr-retry",
        name: "chat",
        span_type: "generation",
        start_time: "2026-10-01T10:00:02.100Z",
        end_time: "2026-10-01T10:00:03.000Z",
        status_code: "OK",
        attributes: {},
      },
      {
        span_id: "tool-ok-2",
        parent_span_id: "turn-1",
        trace_id: "tr-retry",
        name: "execute_tool travel_book",
        span_type: "tool",
        start_time: "2026-10-01T10:00:03.100Z",
        end_time: "2026-10-01T10:00:04.000Z",
        status_code: "OK",
        attributes: { "gen_ai.tool.name": "travel_book" },
      },
    ];
    const details = new Map(spans.map((s) => [s.span_id, s]));
    const traj = buildSessionTrajectory(spans, details);
    const session: import("./api").SessionDetail = {
      session_id: "ses-recovered",
      from: "2026-10-01T10:00:00Z",
      to: "2026-10-01T10:00:05Z",
      trace_count: 1,
      span_count: spans.length,
      input_tokens: 1000,
      output_tokens: 200,
      total_tokens: null,
      user_ids: [],
      spans,
    };
    const tech = mapSessionTechnical(session, null, traj);
    expect(tech.outcome).toBe("Completed");
    expect(tech.tokens).toBe("1.2k");
  });
});
