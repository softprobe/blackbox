import { describe, expect, it } from "vitest";
import { citationText, sourceDrafts, sourceType } from "./policySources";
import { editedRule } from "./policyRuleEditor";

describe("source-derived Rules", () => {
  it("reads beyond the display excerpt and preserves document, page, and section context", () => {
    const source = { id: "source-1", policyId: "p", name: "controls.pdf", type: "PDF", excerpt: "Unrelated preview", rawText: `§4.2 Refund controls\n${"Overview information. ".repeat(30)}\n\f\nYou must check eligibility before issuing a refund.` };
    const [rule] = sourceDrafts([source], "p");
    expect(rule.description).toContain("must check eligibility");
    expect(rule.citation).toMatchObject({ documentId: "source-1", pageNumber: 2, section: "§4.2 · Refund controls", exactExcerpt: "You must check eligibility before issuing a refund." });
    expect(citationText(rule, [source])).toContain("controls.pdf · p. 2");
  });
  it("uses distinct document IDs even for duplicate filenames, and does not invent text page numbers", () => {
    const source = { id: "s1", policyId: "p", name: "policy.txt", type: "TXT", rawText: "You must verify identity before viewing account details." };
    const rules = sourceDrafts([source, { ...source, id: "s2" }], "p");
    expect(rules.map((rule) => rule.citation.documentId)).toEqual(["s1", "s2"]);
    expect(rules.map((rule) => rule.id)).toEqual(["R-01", "R-02"]);
    expect(rules[0].citation.pageNumber).toBeUndefined();
  });
  it("returns no drafts for non-normative text and rejects missing content and unsupported files", () => {
    expect(sourceDrafts([{ id: "s", policyId: "p", name: "notes.txt", type: "TXT", rawText: "This document describes a sample project." }], "p")).toEqual([]);
    expect(() => sourceDrafts([{ id: "s", policyId: "p", name: "blank.pdf", type: "PDF", rawText: "" }], "p")).toThrow("no readable text");
    expect(() => sourceType("old.doc")).toThrow(".docx");
  });
  it("preserves advanced constraints and the source excerpt when a reviewer edits only prose", () => {
    const [original] = sourceDrafts([{ id: "s", policyId: "p", name: "policy.txt", type: "TXT", rawText: "You must verify eligibility before issuing a refund." }], "p");
    original.negativeConstraints = { prohibitedActions: ["deleteAccount"] };
    original.exceptions = { condition: "approved exception", overrideAllowed: true };
    original.preconditions!.requiredOutputs = { eligible: true };
    const next = editedRule(original, { behavior: "Check eligibility before every refund.", citation: "§4.2 reviewed", tier: original.tier, targetTools: original.applicability.targetTools!.join(","), requiredCalls: original.preconditions!.requiredCalls.join(",") });
    expect(next.negativeConstraints).toEqual(original.negativeConstraints);
    expect(next.preconditions?.requiredOutputs).toEqual({ eligible: true });
    expect(next.exceptions).toEqual(original.exceptions);
    expect(next.citation.exactExcerpt).toBe(original.citation.exactExcerpt);
    expect(next.citation.section).toBe("§4.2 reviewed");
  });
});
