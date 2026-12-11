import { describe, expect, it } from "vitest";
import type { ReviewFinding } from "./api";
import { findingsRecordFromReviews, mapReviewStatusToUi, reviewFindingToItem } from "./findingMap";

function baseFinding(over: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    finding_id: "f-1",
    tenant_id: 1,
    eval_run_id: "run-1",
    eval_name: "manual_finding",
    result: "fail",
    sop_id: null,
    sop_version: null,
    sop_rule_id: "r-04",
    violation: "Skipped eligibility",
    issue: "Refund without check",
    reason: "Agent refunded a non-refundable plan",
    session_id: "sess_abc",
    trace_id: "tr_1",
    span_id: null,
    status: "open",
    review_summary: null,
    reviewed_by: null,
    reviewed_at: null,
    alerted_at: null,
    occurred_at: "2026-09-02T21:12:00.000Z",
    created_at: "2026-09-02T21:12:00.000Z",
    updated_at: "2026-09-02T21:12:00.000Z",
    policy_id: "pol-1",
    rule_id: "r-04",
    what_happened: "Refund issued",
    why_wrong: "No eligibility check",
    expected_behavior: "Check eligibility first",
    root_cause_hypothesis: "Missing guard",
    agent_id: "support-refund",
    workspace_id: "11111111-1111-4111-8111-111111111111",
    ...over,
  };
}

describe("mapReviewStatusToUi", () => {
  it("maps ops statuses to product tabs", () => {
    expect(mapReviewStatusToUi("open")).toBe("needs-review");
    expect(mapReviewStatusToUi("alert_failed")).toBe("needs-review");
    expect(mapReviewStatusToUi("alerted")).toBe("needs-review");
    expect(mapReviewStatusToUi("reviewed")).toBe("confirmed");
    expect(mapReviewStatusToUi("dismissed")).toBe("dismissed");
  });
});

describe("reviewFindingToItem", () => {
  it("keeps the recorded citation separate from the evaluator label", () => {
    const item = reviewFindingToItem(baseFinding({ citation: { documentId: "refund.md", section: "§4.2" } }));
    expect(item.citation).toBe("refund.md · §4.2");
    expect(item.policy).toBe("pol-1");
    expect(item.policyId).toBe("pol-1");
    expect(item.source).toBe("manual_finding");
    expect(reviewFindingToItem(baseFinding()).citation).toBeUndefined();
  });
  it("maps review fields and agent name", () => {
    const item = reviewFindingToItem(baseFinding(), new Map([["support-refund", "Support Refund Agent"]]));
    expect(item.id).toBe("f-1");
    expect(item.title).toBe("Refund without check");
    expect(item.agent).toBe("Support Refund Agent");
    expect(item.session).toBe("sess_abc");
    expect(item.status).toBe("needs-review");
    expect(item.what).toBe("Refund issued");
    expect(item.why).toBe("No eligibility check");
    expect(item.expected).toBe("Check eligibility first");
    expect(item.root).toBe("Missing guard");
    expect(item.rule).toBe("r-04");
  });

  it("maps evidenceRefs into steps with span ids", () => {
    const item = reviewFindingToItem(
      baseFinding({
        implicated_steps: {
          evidenceRefs: [
            { kind: "step", refId: "s1", stepId: "s1", text: "getOrder" },
            { kind: "deviation", refId: "d1", text: "Missing check" },
          ],
        },
      }),
    );
    expect(item.steps).toHaveLength(2);
    expect(item.steps[0]?.text).toBe("getOrder");
    expect(item.steps[0]?.spanId).toBe("s1");
    expect(item.steps[1]?.type).toBe("DEVIATION");
  });
});

describe("findingsRecordFromReviews", () => {
  it("indexes by finding id", () => {
    const record = findingsRecordFromReviews([baseFinding({ finding_id: "a" }), baseFinding({ finding_id: "b", status: "dismissed" })]);
    expect(Object.keys(record).sort()).toEqual(["a", "b"]);
    expect(record.b?.status).toBe("dismissed");
  });
});
