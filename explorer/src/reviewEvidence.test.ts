import { describe, expect, it } from "vitest";
import { reviewEvidenceUrl } from "./reviewEvidence";
describe("finding evidence navigation", () => {
  it("keeps old trace evidence inside the navigation time range", () => {
    const url = reviewEvidenceUrl(
      { session_id: "old-session", span_id: "s" } as any,
      {
        trace: {
          start_time: "2025-01-01T00:00:00Z",
          end_time: "2025-01-01T00:00:01Z",
        },
      } as any,
    )!;
    const params = new URLSearchParams(url.slice(1));
    expect(params.get("from")).toBe("2025-01-01T00:00:00.000Z");
    expect(params.get("to")).toBe("2025-01-01T00:00:01.001Z");
  });

  it("links the cited span in its recorded session and encodes identifiers", () => {
    expect(
      reviewEvidenceUrl(
        { session_id: null, span_id: "span/1" } as any,
        { trace: { session_id: "session&1" } } as any,
      ),
    ).toBe("?session=session%261&span=span%2F1");
  });
  it("does not invent a session when none was recorded", () => {
    expect(
      reviewEvidenceUrl({ session_id: null, span_id: "s" } as any, {}),
    ).toBeNull();
  });
  it("uses a finding session when available", () => {
    expect(
      reviewEvidenceUrl({ session_id: "session", span_id: "s" } as any, null),
    ).toBe("?session=session&span=s");
  });
});
