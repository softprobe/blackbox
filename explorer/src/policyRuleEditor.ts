import type { PolicyRecommendation, StructuredPolicyRule } from "./eval/types";

export function recommendationRule(rec: PolicyRecommendation): StructuredPolicyRule {
  return rec.ruleDraft || {
    id: "", policyId: rec.policyId, version: "v1.0", title: rec.text, text: rec.text,
    description: rec.text, tier: "effect_anchor", applicability: {},
    citation: { documentId: "manual", section: rec.citation, exactExcerpt: rec.text },
    origin: rec.origin, status: "draft",
  };
}

export function editedRule(original: StructuredPolicyRule, fields: {
  behavior: string; citation: string; tier: StructuredPolicyRule["tier"]; targetTools: string; requiredCalls: string;
}): StructuredPolicyRule {
  const csv = (value: string) => value.split(",").map((item) => item.trim()).filter(Boolean);
  const calls = csv(fields.requiredCalls);
  return {
    ...original,
    title: fields.behavior.trim(), text: fields.behavior.trim(), description: fields.behavior.trim(),
    citation: { ...original.citation, section: fields.citation.trim() },
    source: fields.citation.trim(), tier: fields.tier,
    applicability: { ...original.applicability, targetTools: csv(fields.targetTools) },
    preconditions: original.preconditions || calls.length ? {
      ...original.preconditions, requiredCalls: calls,
      temporalOrder: original.preconditions?.temporalOrder || "any_preceding",
    } : undefined,
  };
}
