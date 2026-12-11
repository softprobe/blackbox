import { decomposeClauses, extractStructuredRules } from "./eval/extractor";
import type { PolicySource, StructuredPolicyRule } from "./eval/types";

export const MAX_SOURCE_BYTES = 10 * 1024 * 1024;
export const MAX_SOURCE_TEXT = 1_000_000;
export const MAX_POLICY_SOURCES = 10;
export const SOURCE_EXTENSIONS = ["pdf", "docx", "txt", "md"] as const;

export function sourceType(name: string): string {
  const extension = name.split(".").pop()?.toLowerCase();
  if (!SOURCE_EXTENSIONS.some((item) => item === extension)) {
    throw new Error("Choose a PDF, DOCX, TXT, or Markdown document. Convert older .doc files to .docx first.");
  }
  return extension!.toUpperCase();
}

export function validateSource(source: PolicySource): void {
  if (!source || typeof source.id !== "string" || !source.id || source.id.length > 160) throw new Error("Source ID is required.");
  if (typeof source.name !== "string" || !source.name.trim() || source.name.length > 255) throw new Error("Source name is required (up to 255 characters).");
  if (typeof source.rawText !== "string" || !source.rawText.trim()) throw new Error(`${source.name}: no readable text found. Use a text-based document or paste its text.`);
  if (source.rawText.length > MAX_SOURCE_TEXT) throw new Error(`${source.name}: extracted text exceeds the 1 million character limit.`);
}

export function sourceDrafts(sources: PolicySource[], policyId: string): StructuredPolicyRule[] {
  if (!Array.isArray(sources) || !sources.length || sources.length > MAX_POLICY_SOURCES) throw new Error("Choose between 1 and 10 sources.");
  const drafts = sources.flatMap((source) => {
    validateSource(source);
    const clauses = decomposeClauses(source.rawText!, source.name, source.type === "PDF" ? 1 : undefined);
    return extractStructuredRules(clauses, policyId, source.id).map((rule) => ({ ...rule, text: rule.description }));
  });
  return drafts.map((rule, i) => ({ ...rule, id: `R-${String(i + 1).padStart(2, "0")}` }));
}

export function citationText(rule: StructuredPolicyRule, sources: PolicySource[]): string {
  const source = sources.find((item) => item.id === rule.citation.documentId || item.name === rule.citation.documentId);
  return [source?.name || rule.citation.documentId, rule.citation.pageNumber ? `p. ${rule.citation.pageNumber}` : "", rule.citation.section].filter(Boolean).join(" · ");
}
