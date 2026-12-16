import { useState } from "react";
import { dismissReviewFinding, isDemoMode, reviewFindingApi, type ReviewFinding } from "./api";
import { mapReviewStatusToUi } from "./findingMap";
import { findingBriefData, findingBriefMarkdown } from "./findingBrief";
import type { FindingItem } from "./productData";
import { CopyButton } from "./CopyButton";
import { useT } from "./i18n";
import { ProductDialog } from "./ProductDialog";

const DISMISS_REASONS = [
  { value: "Expected behavior", labelKey: "frv.reasonExpected" },
  { value: "Missing business context", labelKey: "frv.reasonContext" },
  { value: "Incorrect evidence", labelKey: "frv.reasonEvidence" },
  { value: "Other", labelKey: "frv.reasonOther" },
] as const;

export function FindingReview({ finding, onUpdated }: { finding: FindingItem; onUpdated: (finding: FindingItem) => void }) {
  const t = useT();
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
    <div className="review-decision" aria-label={t("frv.aria")}>
      <div className="copy">{finding.status === "needs-review" ? t("frv.promptNeeds") : finding.status === "confirmed" ? t("frv.promptConfirmed") : t("frv.promptDismissed", { reason: finding.dismissReason || t("frv.notMistake") })}</div>
      <div className="actions">
        {finding.status === "needs-review" ? <><button type="button" className="btn" disabled={busy} onClick={() => { setError(""); setReason("Expected behavior"); setNote(""); setOverlay("dismiss"); }}>{t("frv.notMistake")}</button><button type="button" className="btn primary" disabled={busy} onClick={() => void review("confirm")}>{busy ? t("ui.saving") : t("frv.confirmMistake")}</button></> : finding.status === "confirmed" ? <button type="button" className="btn primary" onClick={() => setOverlay("brief")}>{t("frv.openBrief")}</button> : <button type="button" className="btn" disabled={busy} onClick={() => void review("reopen")}>{busy ? t("ui.saving") : t("frv.reopen")}</button>}
      </div>
    </div>
    {overlay === "dismiss" ? <ProductDialog title={t("frv.dismissTitle")} onClose={() => setOverlay(null)} busy={busy} footer={<><button type="button" className="btn" disabled={busy} onClick={() => setOverlay(null)}>{t("ui.cancel")}</button><button type="button" className="btn primary" disabled={busy} onClick={() => void review("dismiss")}>{busy ? t("ui.saving") : t("frv.dismissBtn")}</button></>}>
      <p className="modal-intro">{t("frv.dismissIntro")}</p>
      {error ? <div className="errbar" role="alert">{error}</div> : null}
      <fieldset className="dismiss-reasons" disabled={busy}>
        <legend className="sr-only">{t("frv.dismissReasonLegend")}</legend>
        {DISMISS_REASONS.map(({ value, labelKey }) => (
          <label className="dismiss-reason" key={value}>
            <input
              type="radio"
              name="dismiss-reason"
              value={value}
              checked={reason === value}
              onChange={() => setReason(value)}
            />
            <span>{t(labelKey)}</span>
          </label>
        ))}
      </fieldset>
      <div className="field" style={{ marginTop: 12 }}><label htmlFor="dismiss-note">{t("frv.optionalNote")}</label><textarea id="dismiss-note" className="input" maxLength={2000} value={note} disabled={busy} onChange={(e) => setNote(e.target.value)} placeholder={t("frv.optionalNotePh")} /></div>
    </ProductDialog> : null}
    {overlay === "brief" && finding.status === "confirmed" ? <ProductDialog title={t("frv.briefTitle")} drawer onClose={() => setOverlay(null)} footer={<>
      <button type="button" className="btn" onClick={() => {
        const blobUrl = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
        const link = document.createElement("a");
        link.href = blobUrl; link.download = `softprobe-fix-brief-${finding.id.replace(/[^a-zA-Z0-9_-]/g, "_")}.md`;
        document.body.append(link); link.click(); link.remove();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
      }}>{t("frv.downloadMd")}</button>
      <CopyButton className="btn" label={t("frv.copyJson")} text={JSON.stringify(findingBriefData(finding, url.toString()), null, 2)} />
      <CopyButton className="btn primary" label={t("frv.copyBrief")} text={markdown} />
    </>}>
      <div className="brief-intro"><b>{t("frv.readonlyTitle")}</b><br />{t("frv.readonlyBody")}</div>
      <div className="brief-summary">
        <div className="brief-section"><label>{t("frv.confirmedFinding")}</label><p>{finding.title}</p></div>
        <div className="brief-section"><label>{t("frv.explanation")}</label><p>{finding.why || finding.what}</p></div>
        <div className="brief-section"><label>{t("frv.policyRule")}</label><p>{finding.policy} · {finding.rule}<br />{finding.expected || t("fnd.ruleTextMissing")}<br />{t("pol.citationPrefix", { text: finding.citation || t("ui.notRecorded") })}</p></div>
        <div className="brief-section"><label>{t("frv.evidenceRefs")}</label>{finding.steps.length ? <ul>{finding.steps.map((step, i) => <li key={i}>{step.spanId || (step.n ? `Step ${step.n}` : t("fcm.deviation"))} · {step.text}</li>)}</ul> : <p>{t("frv.noEvidenceRefs")}</p>}</div>
      </div>
      <details className="raw-details"><summary>{t("frv.mdPreview")}</summary><pre className="brief-code-pre">{markdown}</pre></details>
    </ProductDialog> : null}
  </>;
}
