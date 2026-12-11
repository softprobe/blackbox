import { useState } from "react";
import { dismissReviewFinding, isDemoMode, reviewFindingApi, type ReviewFinding } from "./api";
import { mapReviewStatusToUi } from "./findingMap";
import { findingBriefData, findingBriefMarkdown } from "./findingBrief";
import type { FindingItem } from "./productData";
import { CopyButton } from "./CopyButton";
import { ProductDialog } from "./ProductDialog";

export function FindingReview({ finding, onUpdated }: { finding: FindingItem; onUpdated: (finding: FindingItem) => void }) {
  const [overlay, setOverlay] = useState<"dismiss" | "brief" | null>(null);
  const [reason, setReason] = useState("Expected behavior");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function review(action: "confirm" | "dismiss" | "reopen") {
    if (busy) return;
    if (isDemoMode()) {
      const nextStatus = action === "confirm" ? "confirmed" : action === "dismiss" ? "dismissed" : "needs-review";
      onUpdated({
        ...finding,
        status: nextStatus,
        dismissReason: action === "dismiss" ? [reason, note.trim()].filter(Boolean).join(" — ") : undefined,
      });
      setOverlay(action === "confirm" ? "brief" : null);
      return;
    }
    setBusy(true); setError("");
    try {
      const result: { finding: ReviewFinding } = action === "dismiss"
        ? await dismissReviewFinding(undefined, finding.id, undefined, { reason, note })
        : await reviewFindingApi(finding.id, action);
      onUpdated({ ...finding, status: mapReviewStatusToUi(result.finding.status), dismissReason: result.finding.status === "dismissed" ? result.finding.review_summary || reason : undefined });
      setOverlay(action === "confirm" ? "brief" : null);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }

  const url = new URL(window.location.href);
  ["session", "span", "settings", "tab"].forEach((key) => url.searchParams.delete(key));
  if (finding.session) {
    url.searchParams.set("productSession", finding.session);
    url.searchParams.set("finding", finding.id);
    url.searchParams.set("returnTo", "findings");
  } else {
    url.searchParams.set("tab", "findings");
  }
  const markdown = findingBriefMarkdown(finding, url.toString());

  return <>
    {error && overlay !== "dismiss" ? <div className="errbar review-error" role="alert">{error}</div> : null}
    <div className="review-decision" aria-label="Finding review">
      <div className="copy">{finding.status === "needs-review" ? "Decide whether the evidence shows a mistake. Confirming generates a Fix Brief without changing your code." : finding.status === "confirmed" ? "Confirmed by your team. The Fix Brief is ready for investigation." : `Dismissed: ${finding.dismissReason || "Not a mistake"}`}</div>
      <div className="actions">
        {finding.status === "needs-review" ? <><button type="button" className="btn" disabled={busy} onClick={() => { setError(""); setReason("Expected behavior"); setNote(""); setOverlay("dismiss"); }}>Not a mistake</button><button type="button" className="btn primary" disabled={busy} onClick={() => void review("confirm")}>{busy ? "Saving…" : "Confirm mistake"}</button></> : finding.status === "confirmed" ? <button type="button" className="btn primary" onClick={() => setOverlay("brief")}>Open Fix Brief</button> : <button type="button" className="btn" disabled={busy} onClick={() => void review("reopen")}>{busy ? "Saving…" : "Reopen finding"}</button>}
      </div>
    </div>
    {overlay === "dismiss" ? <ProductDialog title="Why is this not a mistake?" onClose={() => setOverlay(null)} busy={busy} footer={<><button type="button" className="btn" disabled={busy} onClick={() => setOverlay(null)}>Cancel</button><button type="button" className="btn primary" disabled={busy} onClick={() => void review("dismiss")}>{busy ? "Saving…" : "Dismiss finding"}</button></>}>
      <p className="modal-intro">The reason stays attached to this Finding for future review.</p>
      {error ? <div className="errbar" role="alert">{error}</div> : null}
      <fieldset className="dismiss-reasons" disabled={busy}>
        <legend className="sr-only">Dismissal reason</legend>
        {["Expected behavior", "Missing business context", "Incorrect evidence", "Other"].map((value) => (
          <label className="dismiss-reason" key={value}>
            <input
              type="radio"
              name="dismiss-reason"
              value={value}
              checked={reason === value}
              onChange={() => setReason(value)}
            />
            <span>{value}</span>
          </label>
        ))}
      </fieldset>
      <div className="field" style={{ marginTop: 12 }}><label htmlFor="dismiss-note">Optional note</label><textarea id="dismiss-note" className="input" maxLength={2000} value={note} disabled={busy} onChange={(e) => setNote(e.target.value)} placeholder="What context should be recorded?" /></div>
    </ProductDialog> : null}
    {overlay === "brief" && finding.status === "confirmed" ? <ProductDialog title="Fix Brief" drawer onClose={() => setOverlay(null)} footer={<>
      <button type="button" className="btn" onClick={() => {
        const blobUrl = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
        const link = document.createElement("a");
        link.href = blobUrl; link.download = `softprobe-fix-brief-${finding.id.replace(/[^a-zA-Z0-9_-]/g, "_")}.md`;
        document.body.append(link); link.click(); link.remove();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
      }}>Download Markdown</button>
      <CopyButton className="btn" label="Copy JSON" text={JSON.stringify(findingBriefData(finding, url.toString()), null, 2)} />
      <CopyButton className="btn primary" label="Copy brief" text={markdown} />
    </>}>
      <div className="brief-intro"><b>Read-only handoff</b><br />Copying or downloading this brief does not connect to a codebase, run an agent, or change code.</div>
      <div className="brief-summary">
        <div className="brief-section"><label>Confirmed Finding</label><p>{finding.title}</p></div>
        <div className="brief-section"><label>Finding explanation</label><p>{finding.why || finding.what}</p></div>
        <div className="brief-section"><label>Policy Rule</label><p>{finding.policy} · {finding.rule}<br />{finding.expected || "Rule text not recorded"}<br />Citation · {finding.citation || "Not recorded"}</p></div>
        <div className="brief-section"><label>Evidence references</label>{finding.steps.length ? <ul>{finding.steps.map((step, i) => <li key={i}>{step.spanId || (step.n ? `Step ${step.n}` : "Deviation")} · {step.text}</li>)}</ul> : <p>No evidence references recorded.</p>}</div>
      </div>
      <details className="raw-details"><summary>Markdown preview</summary><pre className="brief-code-pre">{markdown}</pre></details>
    </ProductDialog> : null}
  </>;
}
