import type { ReviewFinding, ReviewFindingStatus } from "./api";
import type { FindingItem, FindingStatus, FindingStep } from "./productData";

export function mapReviewStatusToUi(status: ReviewFindingStatus): FindingStatus {
  if (status === "dismissed") return "dismissed";
  // Human confirmed only — Slack delivery (`alerted`) still needs review.
  if (status === "reviewed") return "confirmed";
  return "needs-review";
}

function formatFindingTime(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso || "—";
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function mapImplicatedSteps(raw: unknown, primarySpanId?: string | null): FindingStep[] {
  if (raw == null) return [];

  if (Array.isArray(raw)) {
    return raw.flatMap((entry, index): FindingStep[] => {
      if (!entry || typeof entry !== "object") return [];
      const row = entry as Record<string, unknown>;
      const text =
        (typeof row.text === "string" && row.text) ||
        (typeof row.name === "string" && row.name) ||
        (typeof row.refId === "string" && row.refId) ||
        "";
      if (!text && !(typeof row.stepId === "string" || typeof row.refId === "string")) {
        return [];
      }
      const kind =
        typeof row.kind === "string" ? row.kind : typeof row.type === "string" ? row.type : "STEP";
      const spanId =
        (typeof row.stepId === "string" && row.stepId) ||
        (typeof row.span_id === "string" && row.span_id) ||
        (typeof row.refId === "string" && row.kind === "step" ? row.refId : undefined) ||
        undefined;
      const isHarm = Boolean(
        row.harm === true || (spanId && primarySpanId && spanId === primarySpanId),
      );
      return [
        {
          n: typeof row.n === "number" ? row.n : index + 1,
          type: kind === "deviation" ? "DEVIATION" : String(kind).toUpperCase(),
          text: text || spanId || "Evidence",
          sub: typeof row.sub === "string" ? row.sub : undefined,
          spanId,
          pivotal: Boolean(row.pivotal === true || spanId),
          harm: isHarm || undefined,
        },
      ];
    });
  }

  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.evidenceRefs)) return mapImplicatedSteps(obj.evidenceRefs, primarySpanId);
    if (Array.isArray(obj.steps)) return mapImplicatedSteps(obj.steps, primarySpanId);
  }

  return [];
}

/**
 * Map a persisted ops ReviewFinding into the product Findings UI shape.
 */
export function reviewFindingToItem(
  finding: ReviewFinding,
  agentNamesById?: Map<string, string> | Record<string, string>,
): FindingItem {
  const agentId = finding.agent_id ?? "";
  let agentName = "Agent";
  if (agentId) {
    if (agentNamesById instanceof Map) {
      agentName = agentNamesById.get(agentId) ?? agentId;
    } else if (agentNamesById && agentNamesById[agentId]) {
      agentName = agentNamesById[agentId];
    } else {
      agentName = agentId;
    }
  }

  const occurred = finding.occurred_at || finding.created_at || new Date().toISOString();
  const policy = finding.policy_id || finding.sop_id || "Policy";
  const rule = finding.rule_id || finding.sop_rule_id || "—";
  const citation = finding.citation && typeof finding.citation === "object"
    ? ["documentId", "section"].map((key) => (finding.citation as Record<string, unknown>)[key])
        .filter((value): value is string => typeof value === "string" && Boolean(value.trim())).join(" · ")
    : typeof finding.citation === "string" ? finding.citation : "";

  return {
    id: finding.finding_id,
    title: finding.issue || finding.violation || "Finding",
    agent: agentName,
    session: finding.session_id || "",
    time: formatFindingTime(occurred),
    observedAt: occurred,
    status: mapReviewStatusToUi(finding.status),
    policy: String(policy),
    policyId: finding.policy_id || finding.sop_id || undefined,
    rule: String(rule),
    model: "—",
    duration: "—",
    tokens: "—",
    source: finding.eval_name || "eval",
    citation: citation || undefined,
    trace: finding.trace_id || finding.session_id || "",
    spanId: finding.span_id || undefined,
    what: finding.what_happened || finding.issue || finding.reason || "",
    why: finding.why_wrong || finding.reason || finding.violation || "",
    expected: finding.expected_behavior || "",
    root: finding.root_cause_hypothesis || "",
    dismissReason: finding.status === "dismissed" ? finding.review_summary || undefined : undefined,
    steps: mapImplicatedSteps(finding.implicated_steps, finding.span_id),
  };
}

export function findingsRecordFromReviews(
  items: ReviewFinding[],
  agentNamesById?: Map<string, string> | Record<string, string>,
): Record<string, FindingItem> {
  const out: Record<string, FindingItem> = {};
  for (const finding of items) {
    const item = reviewFindingToItem(finding, agentNamesById);
    out[item.id] = item;
  }
  return out;
}
