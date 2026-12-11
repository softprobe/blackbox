/**
 * SOP & Document Rule Extraction Pipeline.
 *
 * Implements:
 * 1. Clause Decomposition & Structure Preservation
 * 2. Normative Filtering & Candidate Extraction
 * 3. Synthesis into StructuredPolicyRule with citations
 *
 * Per docs/policy-evaluation-design.md §5.
 */

import type { SOPClause, StructuredPolicyRule } from "./types";

const NORMATIVE_KEYWORDS = [
  "must",
  "shall",
  "required to",
  "never",
  "prohibited",
  "only when",
  "precondition",
  "before",
  "verify",
  "confirm",
  "escalate",
  "do not",
  "cannot",
];

/**
 * Splits raw document text into hierarchical clauses and preserves section context.
 */
export function decomposeClauses(documentText: string, _documentName = "source.pdf", firstPage?: number): SOPClause[] {
  const lines = documentText.split(/\r?\n/);
  const clauses: SOPClause[] = [];

  let currentSection = "§1.0";
  let currentTitle = "General Provisions";
  let currentParagraphs: string[] = [];
  let pageNumber = firstPage;

  const flush = () => {
    if (currentParagraphs.length === 0) return;
    const text = currentParagraphs.join(" ").trim();
    if (text.length > 10) {
      const lower = text.toLowerCase();
      const matched = NORMATIVE_KEYWORDS.filter((kw) => lower.includes(kw));
      clauses.push({
        section: currentSection,
        title: currentTitle,
        text,
        normativeKeywords: matched,
        ...(pageNumber !== undefined ? { pageNumber } : {}),
      });
    }
    currentParagraphs = [];
  };

  for (const rawLine of lines) {
    if (rawLine === "\f") {
      flush();
      if (pageNumber !== undefined) pageNumber += 1;
      continue;
    }
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }

    // Header detection (e.g. "§4.2 Refund controls" or "4.2 Refund controls" or "## Section 2")
    const headerMatch = line.match(/^(?:#{1,3}\s*|(?:§\s*)?(\d+\.\d+)\s+)(.+)$/);
    if (headerMatch) {
      flush();
      currentSection = headerMatch[1] ? `§${headerMatch[1]}` : `§${clauses.length + 1}.0`;
      currentTitle = headerMatch[2].trim();
      continue;
    }

    // Check for uppercase section title (e.g. "REFUND CONTROLS")
    if (line.length < 50 && line === line.toUpperCase() && /^[A-Z\s0-9·\-]+$/.test(line)) {
      flush();
      currentTitle = line;
      continue;
    }

    currentParagraphs.push(line);
  }

  flush();
  return clauses;
}

/**
 * Normative rule synthesizer. Converts decomposed clauses with normative force
 * into candidate StructuredPolicyRule items with verifiable citations.
 */
export function extractStructuredRules(
  clauses: SOPClause[],
  policyId: string,
  documentId = "policy-manual.pdf",
  version = "v1.0"
): StructuredPolicyRule[] {
  const rules: StructuredPolicyRule[] = [];
  let ruleCount = 1;

  for (const clause of clauses) {
    if (clause.normativeKeywords.length === 0) continue;

    const lower = clause.text.toLowerCase();
    const id = `R-${String(ruleCount++).padStart(2, "0")}`;

    // 1. Classification & Scope Tier
    let tier: StructuredPolicyRule["tier"] = "semantic_promise";
    if (
      lower.includes("verify") ||
      lower.includes("identity") ||
      lower.includes("credential") ||
      lower.includes("pii") ||
      lower.includes("escalate") ||
      lower.includes("confidential")
    ) {
      tier = "universal_invariant";
    } else if (
      lower.includes("befor") ||
      lower.includes("precondition") ||
      lower.includes("tool") ||
      lower.includes("call") ||
      lower.includes("refund") ||
      lower.includes("payment") ||
      lower.includes("debit") ||
      lower.includes("settle")
    ) {
      tier = "effect_anchor";
    }

    // 2. Applicability Constraints
    const targetTools: string[] = [];
    if (lower.includes("refund")) targetTools.push("issueRefund");
    if (lower.includes("payment") || lower.includes("settle")) targetTools.push("issuePayment");
    if (lower.includes("reschedule") || lower.includes("date change")) targetTools.push("rescheduleInstallment");

    // 3. Preconditions
    const requiredCalls: string[] = [];
    if (lower.includes("eligibility") || lower.includes("eligible")) {
      requiredCalls.push("checkRefundEligibility");
    }
    if (lower.includes("order") && lower.includes("before")) {
      requiredCalls.push("getOrder");
    }
    if (lower.includes("invoice") && (lower.includes("before") || lower.includes("settlement"))) {
      requiredCalls.push("getInvoiceStatus");
    }

    // 4. Prohibited Phrases
    const prohibitedPhrases: string[] = [];
    if (lower.includes("do not promise") || lower.includes("never promise")) {
      prohibitedPhrases.push("guarantee", "promise approval", "promise waiver");
    }

    // 5. Build clean title & excerpt
    const sentences = clause.text.split(/(?<=[.?!])\s+/);
    const titleSentence = sentences[0] || clause.text;

    rules.push({
      id,
      policyId,
      version,
      title: titleSentence.length > 80 ? `${titleSentence.slice(0, 77)}...` : titleSentence,
      description: clause.text,
      tier,
      applicability: {
        targetTools: targetTools.length ? targetTools : undefined,
      },
      preconditions: requiredCalls.length
        ? {
            requiredCalls,
            temporalOrder: "any_preceding",
          }
        : undefined,
      negativeConstraints: prohibitedPhrases.length
        ? {
            prohibitedPhrases,
          }
        : undefined,
      citation: {
        documentId,
        section: `${clause.section} · ${clause.title}`,
        ...(clause.pageNumber !== undefined ? { pageNumber: clause.pageNumber } : {}),
        exactExcerpt: clause.text,
      },
      origin: "Source-derived",
      status: "draft",
    });
  }

  return rules;
}
