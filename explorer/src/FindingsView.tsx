import { useState } from "react";
import type { FindingItem, FindingStatus } from "./productData";
import { FindingReview } from "./FindingReview";

type Props = {
  findings: Record<string, FindingItem>;
  filter: FindingStatus;
  onFilterChange: (filter: FindingStatus) => void;
  loading?: boolean;
  loadError?: string | null;
  onRetryLoad?: () => void;
  onOpenFinding: (finding: FindingItem) => void;
  findingHref: (finding: FindingItem) => string;
  onFindingUpdated: (finding: FindingItem) => void;
};

export function FindingsView({ findings, filter, onFilterChange, loading, loadError, onRetryLoad, onOpenFinding, findingHref, onFindingUpdated }: Props) {
  const [unlinkedId, setUnlinkedId] = useState<string | null>(null);
  const unlinked = unlinkedId ? findings[unlinkedId] : null;
  const all = Object.values(findings);
  const labels: Record<FindingStatus, string> = { "needs-review": "Needs review", confirmed: "Confirmed", dismissed: "Dismissed" };
  const empty: Record<FindingStatus, [string, string]> = {
    "needs-review": ["No Findings need review", "Potential agent mistakes identified in Sessions will appear here."],
    confirmed: ["No confirmed Findings", "Findings marked Confirmed will appear here."],
    dismissed: ["No dismissed Findings", "Findings marked Dismissed will appear here."],
  };
  const rows = all.filter((finding) => finding.status === filter);
  return <div className="page">
    <div className="page-head"><div><h1>Findings</h1><div className="page-sub">Potential agent mistakes identified in Sessions.</div></div></div>
    <div className="tabs">{(Object.keys(labels) as FindingStatus[]).map((status) => <button type="button" key={status} className={`tab${filter === status ? " active" : ""}`} aria-pressed={filter === status} onClick={() => onFilterChange(status)}>{labels[status]} <span className="n">{all.filter((f) => f.status === status).length}</span></button>)}</div>
    {loadError ? <div className="errbar" role="alert" style={{ marginTop: 14 }}>Could not load Findings. {loadError}{onRetryLoad ? <button type="button" className="btn small" onClick={onRetryLoad}>Retry</button> : null}</div> : null}
    <div className="inbox" style={{ marginTop: 14 }}>
      <div className="inbox-head"><div>Finding</div><div>Policy Rule</div><div>Session</div><div>Status</div><div /></div>
      {loading && all.length === 0 ? <div className="empty-state"><b>Loading Findings…</b><span>Fetching from Softprobe.</span></div> : rows.length === 0 ? <div className="empty-state"><b>{empty[filter][0]}</b><span>{empty[filter][1]}</span></div> : rows.map((finding) => <div key={finding.id} className="finding-row" onClick={(event) => {
        if (!(event.target as Element).closest("a,button")) {
          if (finding.session) onOpenFinding(finding); else setUnlinkedId(finding.id);
        }
      }}>
        <div><div className="finding-title">{finding.session ? <a className="finding-title-link" href={findingHref(finding)} onClick={(event) => {
          if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault(); onOpenFinding(finding);
        }}>{finding.title}</a> : <button type="button" className="finding-title-link unlinked-finding-button" onClick={() => setUnlinkedId(finding.id)}>{finding.title}</button>}</div><div className="finding-actual">{finding.why || finding.what}</div></div>
        <div className="finding-reason"><span className="mono">{finding.policy} · {finding.rule}</span><br />{finding.expected || "Rule text not recorded"}</div>
        <div className="finding-meta"><span className="mono">{finding.session || "No Session linked"}</span><br />{finding.agent}</div>
        <div><span className={`tag ${finding.status === "needs-review" ? "warning" : finding.status === "confirmed" ? "confirmed" : "neutral"}`}>{labels[finding.status]}</span></div><div className="chev">{finding.session ? "›" : ""}</div>
      </div>)}
    </div>
    {unlinked ? <section className="unlinked-finding" aria-label="Finding without a linked Session">
      <div className="page-head"><div><h2>{unlinked.title}</h2><p>No Session is linked to this Finding. Recorded evidence is shown below.</p></div><button type="button" className="btn small" onClick={() => setUnlinkedId(null)}>Close Finding</button></div>
      <p>{unlinked.why || unlinked.what}</p><p>{unlinked.policy} · {unlinked.rule}: {unlinked.expected}</p>
      <ul>{unlinked.steps.map((step, index) => <li key={index}>{step.text}</li>)}</ul>
      <FindingReview key={unlinked.id} finding={unlinked} onUpdated={onFindingUpdated} />
    </section> : null}
  </div>;
}
