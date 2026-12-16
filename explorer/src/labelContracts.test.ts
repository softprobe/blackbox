import { describe, expect, it } from "vitest";
import { activeLabelDefinitions, labelRole, labelValue, scoreTarget, latestSessionLabels } from "./labelContracts";
import type { ScoreConfig } from "./api";

const base: ScoreConfig = { config_id: "c", timestamp: "2026-01-01T00:00:00Z", name: "Outcome", data_type: "boolean" };

describe("session label contracts", () => {
  it("distinguishes expected results and preserves existing configurations", () => {
    expect(labelRole({ ...base, metadata: { label_role: "expectation" } })).toBe("expectation");
    expect(labelRole({ ...base, name: "expected_output" })).toBe("expectation");
    expect(labelRole(base)).toBe("review");
  });

  it("accepts false and zero but rejects missing and invalid values", () => {
    expect(labelValue(base, "false")).toEqual({ booleanValue: false });
    expect(labelValue({ ...base, data_type: "numeric", min_value: 0, max_value: 2 }, "0")).toEqual({ numericValue: 0 });
    expect(() => labelValue(base, "")).toThrow();
    expect(() => labelValue({ ...base, data_type: "numeric", max_value: 2 }, "3")).toThrow();
    expect(() => labelValue({ ...base, data_type: "categorical", categories: ["yes"] }, "no")).toThrow();
  });

  it("does not accidentally label a span when reviewing a session", () => {
    expect(scoreTarget("session-1", null)).toEqual({ sessionId: "session-1" });
    expect(scoreTarget("session-1", { trace_id: "trace-1", span_id: "span-1" })).toEqual({ sessionId: "session-1", traceId: "trace-1", spanId: "span-1" });
  });

  it("shows revised definitions without losing concurrent revisions", () => {
    const first = { ...base, config_id: "a" };
    const next = { ...base, config_id: "b", metadata: { supersedes: "a" } };
    const concurrent = { ...base, config_id: "c", metadata: { supersedes: "a" } };
    expect(activeLabelDefinitions([first, next, concurrent]).map((item) => item.config_id)).toEqual(["b", "c"]);
  });

  it("shows only the newest session annotation per field across definition revisions", () => {
    const configs = [{ ...base, config_id: "old" }, { ...base, config_id: "new", metadata: { supersedes: "old" } }];
    const score = (score_id: string, timestamp: string, config_id: string, span_id?: string) => ({ score_id, timestamp, config_id, span_id, session_id: "s", source: "annotation" as const, name: "Outcome", data_type: "boolean" as const, boolean_value: true });
    const scores = [score("later", "2026-01-03T00:00:00Z", "new"), score("earlier", "2026-01-01T00:00:00Z", "old"), score("step", "2026-01-04T00:00:00Z", "new", "step-1")];
    expect(latestSessionLabels(scores, configs, "s").map((item) => item.score_id)).toEqual(["later"]);
  });

  it("keeps legacy session verdicts with a trace, but excludes step labels", () => {
    const legacy = { score_id: "legacy", name: "human_verdict", data_type: "categorical" as const, string_value: "wrong", source: "annotation" as const, session_id: "s", trace_id: "t" };
    const step = { ...legacy, score_id: "step", span_id: "span-1" };
    expect(latestSessionLabels([legacy, step], [], "s")).toEqual([legacy]);
  });

  it("orders labels at nanosecond precision within the same millisecond", () => {
    const score = (id: string, timestamp: string) => ({ score_id: id, timestamp, config_id: "c", session_id: "s", name: "Outcome", source: "annotation" as const, data_type: "boolean" as const, boolean_value: true });
    expect(latestSessionLabels([score("z", "2026-01-01T00:00:00.123000100Z"), score("a", "2026-01-01T00:00:00.123000900Z")], [base], "s")[0]?.score_id).toBe("a");
  });
});
