import type { ReviewFinding, ReviewTrace } from "./api";

export function reviewEvidenceUrl(
  finding: ReviewFinding,
  trace: ReviewTrace | null,
): string | null {
  const session = finding.session_id || trace?.trace?.session_id;
  if (!session || !finding.span_id) return null;
  const params = new URLSearchParams({ session, span: finding.span_id });
  const start = Date.parse(trace?.trace?.start_time || "");
  const end = Date.parse(trace?.trace?.end_time || "");
  if (Number.isFinite(start)) params.set("from", new Date(start).toISOString());
  if (Number.isFinite(end)) params.set("to", new Date(end + 1).toISOString());
  return "?" + params.toString();
}
