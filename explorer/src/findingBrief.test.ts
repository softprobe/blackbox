import { expect, it } from "vitest";
import { INITIAL_FINDINGS } from "./productData";
import { findingBriefData, findingBriefMarkdown } from "./findingBrief";

it("exports the same recorded explanation and evidence in Markdown and JSON", () => {
  const finding = { ...INITIAL_FINDINGS.refund, citation: "refund.md · §4.2", status: "confirmed" as const, steps: [{ type: "TOOL", text: "issueRefund", spanId: "span-42", n: 4 }] };
  const url = "http://127.0.0.1:5173/?productSession=session&finding=refund";
  const data = findingBriefData(finding, url);
  const markdown = findingBriefMarkdown(finding, url);
  expect(data.evidence[0].span_id).toBe("span-42");
  expect(markdown).toContain(data.explanation);
  expect(markdown).toContain(data.session_url);
  expect(markdown).toContain("span-42");
  expect(markdown).toContain(data.citation);
  expect(markdown).not.toContain(finding.root);
  expect(data).not.toHaveProperty("confidence");
});
