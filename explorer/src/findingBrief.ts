import type { FindingItem } from "./productData";

export function findingBriefData(finding: FindingItem, sessionUrl: string) {
  return {
    finding: finding.title,
    status: finding.status,
    agent: finding.agent,
    session: finding.session,
    observed_at: finding.observedAt,
    explanation: finding.why || finding.what,
    policy: finding.policy,
    rule: finding.rule,
    citation: finding.citation || null,
    expected_behavior: finding.expected,
    evidence: finding.steps.map((step) => ({
      kind: step.type === "DEVIATION" ? "deviation" : "step",
      span_id: step.spanId,
      step: step.n,
      text: step.text,
    })),
    session_url: sessionUrl,
  };
}

export function findingBriefMarkdown(finding: FindingItem, sessionUrl: string): string {
  const data = findingBriefData(finding, sessionUrl);
  return `# Softprobe Fix Brief

## Confirmed Finding
${data.finding}

## Agent and Session
- Agent: ${data.agent}
- Session: ${data.session}
- Observed: ${data.observed_at}
- Open Session: ${data.session_url}

## Finding explanation
${data.explanation}

## Policy Rule
${data.policy} · ${data.rule}
${data.expected_behavior || "Rule text not recorded"}
Citation: ${data.citation || "Not recorded"}

## Evidence references
${data.evidence.length ? data.evidence.map((step) => `- ${step.kind}: ${step.span_id || (step.step ? `Step ${step.step}` : "Session-level evidence")} — ${step.text}`).join("\n") : "No evidence references recorded."}

## Task
Investigate the confirmed behavior and propose the smallest safe fix. Do not apply changes without human review.
`;
}
