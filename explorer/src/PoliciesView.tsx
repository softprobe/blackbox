import { useEffect, useRef, useState } from "react";
import {
  addPolicySourcesApi, createPolicyApi, createPolicyRuleApi, deletePolicyRuleApi,
  downloadPolicySourceApi, extractPolicySourcesApi, fetchAgents, fetchPolicies,
  reviewPolicyRecommendationApi, updatePolicyApi, updatePolicyRuleApi,
} from "./api";
import type { AgentRecord, PolicyRecord, PolicyRecommendation, PolicyRule, PolicySource } from "./productData";
import { PolicyDialog } from "./PolicyDialog";
import { PolicySourceInput, uploadSourceDrafts, type SourceDraft } from "./PolicySourceInput";
import { citationText, MAX_POLICY_SOURCES } from "./policySources";
import { editedRule, recommendationRule } from "./policyRuleEditor";
import { useT } from "./i18n";
import "./policies.css";

type Modal = { kind: "create" } | { kind: "edit" | "sources"; policy: PolicyRecord; sourceId?: string }
  | { kind: "rule"; policy: PolicyRecord; rule?: PolicyRule; recommendation?: PolicyRecommendation };

function ErrorMessage({ message }: { message: string }) {
  return message ? <p className="policy-error" role="alert">{message}</p> : null;
}

function AgentChoices({ agents, selected, onChange, disabled }: {
  agents: AgentRecord[]; selected: string[]; onChange: (ids: string[]) => void; disabled?: boolean;
}) {
  const t = useT();
  const options = [...agents.map((agent) => ({ id: agent.id, label: agent.name })), ...selected.filter((id) => !agents.some((agent) => agent.id === id)).map((id) => ({ id, label: id }))];
  return <fieldset className="policy-agent-field"><legend>{t("pol.assignedAgentsReq")}</legend>
    <div className="agent-checklist">{options.map((agent) => <label key={agent.id}>
      <input type="checkbox" checked={selected.includes(agent.id)} disabled={disabled}
        onChange={(event) => onChange(event.target.checked ? [...selected, agent.id] : selected.filter((id) => id !== agent.id))} />{agent.label}
    </label>)}</div>
    {!options.length ? <small className="field-help">{t("pol.createAgentFirst")}</small> : null}
  </fieldset>;
}

function SourceForm({ policy, onSaved, onClose }: { policy?: PolicyRecord; onSaved: (policy: PolicyRecord) => void; onClose: () => void }) {
  const t = useT();
  const [items, setItems] = useState<SourceDraft[]>([]);
  const [sourceName, setSourceName] = useState("");
  const [sourceText, setSourceText] = useState("");
  const [name, setName] = useState("");
  const [agents, setAgents] = useState<AgentRecord[]>([]);
  const [agentIds, setAgentIds] = useState<string[]>([]);
  const [mode, setMode] = useState<"sources" | "manual">("sources");
  const [manualText, setManualText] = useState("");
  const [manualCitation, setManualCitation] = useState("");
  const [recommend, setRecommend] = useState(true);
  const [stage, setStage] = useState<"form" | "review">("form");
  const [drafts, setDrafts] = useState<Array<{ rule: PolicyRule; checked: boolean }>>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [policyId] = useState(() => policy?.id || `policy-${crypto.randomUUID()}`);
  const [pasteId] = useState(() => `text-${crypto.randomUUID()}`);
  useEffect(() => {
    let cancelled = false;
    void fetchAgents().then((rows) => { if (!cancelled) setAgents(rows); }).catch((err) => { if (!cancelled) setError(err.message); });
    return () => { cancelled = true; };
  }, []);
  const pasted: PolicySource | null = sourceText.trim() ? {
    id: pasteId, policyId, name: sourceName.trim(), type: "TEXT", rawText: sourceText,
    excerpt: sourceText.slice(0, 300), size: new TextEncoder().encode(sourceText).length, status: "ready",
  } : null;
  const inputSources = [...items.map((item) => item.source), ...(pasted ? [pasted] : [])];
  const sourcesReady = inputSources.length > 0 && inputSources.length <= MAX_POLICY_SOURCES
    && items.every((item) => item.state === "ready") && (!pasted || !!pasted.name);
  const formReady = policy ? sourcesReady : !!name.trim() && !!agentIds.length && (mode === "sources" ? sourcesReady : !!manualText.trim());
  const checked = drafts.filter((draft) => draft.checked);
  const reviewReady = checked.length > 0 && checked.every(({ rule }) => (rule.text ?? rule.description).trim() && rule.citation.section.trim());

  async function submit() {
    if (busy) return;
    setBusy(true); setError("");
    try {
      if (!policy && mode === "sources" && stage === "form") {
        const result = await extractPolicySourcesApi(inputSources, policyId);
        setDrafts(result.draftRules.map((rule) => ({ rule, checked: true })));
        setStage("review");
        return;
      }
      if (policy) {
        const sources = await uploadSourceDrafts(items, pasted, t("pol.waitReadErr"));
        onSaved((await addPolicySourcesApi("", policy.id, sources, recommend)).policy);
        return;
      }
      const sources = mode === "sources" ? await uploadSourceDrafts(items, pasted, t("pol.waitReadErr")) : [];
      const rules: PolicyRule[] = mode === "sources" ? checked.map(({ rule }, index) => ({
        ...rule, id: `R-${String(index + 1).padStart(2, "0")}`, policyId,
        title: rule.text ?? rule.description, description: rule.text ?? rule.description, status: "active",
      })) : [{
        id: "R-01", policyId, version: "v1.0", title: manualText.trim(), text: manualText.trim(), description: manualText.trim(),
        tier: "effect_anchor", applicability: {}, origin: "Manually added", status: "active",
        citation: { documentId: "manual", section: manualCitation.trim() || "Manual entry", exactExcerpt: manualText.trim() },
      }];
      onSaved((await createPolicyApi("", { id: policyId, name: name.trim(), agents: agentIds, sources, rules, recommendations: [], status: "active" })).policy);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }

  return <PolicyDialog title={policy ? t("pol.addSourcesTitle", { name: policy.name }) : stage === "review" ? t("pol.reviewDraftsTitle") : t("pol.newPolicyTitle")} busy={busy} onClose={onClose}
    footer={<>
      {stage === "review" ? <button className="btn" type="button" disabled={busy} onClick={() => setStage("form")}>{t("ui.back")}</button> : null}
      <button className="btn" type="button" disabled={busy} onClick={onClose}>{t("ui.cancel")}</button>
      <button className="btn primary" type="button" disabled={busy || (stage === "review" ? !reviewReady : !formReady)} onClick={() => void submit()}>
        {busy ? t("pol.processing") : policy ? t("pol.addSourcesBtn") : stage === "review" ? t("pol.createWithRules", { n: checked.length }) : mode === "sources" ? t("pol.generateDrafts") : t("pol.createPolicy")}
      </button>
    </>}>
    <ErrorMessage message={error} />
    {stage === "form" ? <>
      {!policy ? <>
        <div className="creation-mode" role="group" aria-label={t("pol.creationMethodAria")}>
          <button type="button" className={mode === "sources" ? "active" : ""} aria-pressed={mode === "sources"} disabled={busy} onClick={() => setMode("sources")}><b>{t("pol.modeSourcesTitle")}</b><small>{t("pol.modeSourcesSub")}</small></button>
          <button type="button" className={mode === "manual" ? "active" : ""} aria-pressed={mode === "manual"} disabled={busy} onClick={() => setMode("manual")}><b>{t("pol.modeManualTitle")}</b><small>{t("pol.modeManualSub")}</small></button>
        </div>
        <div className="field"><label htmlFor="new-policy-name">{t("pol.policyNameReq")}</label><input id="new-policy-name" className="input" value={name} disabled={busy} maxLength={120} onChange={(e) => setName(e.target.value)} /></div>
        <AgentChoices agents={agents} selected={agentIds} onChange={setAgentIds} disabled={busy} />
      </> : <p className="modal-intro">{t("pol.addSourcesIntro")}</p>}
      {policy || mode === "sources" ? <PolicySourceInput items={items} setItems={setItems} name={sourceName} text={sourceText} onName={setSourceName} onText={setSourceText} disabled={busy} /> : <>
        <div className="field"><label htmlFor="manual-behavior">{t("pol.firstRuleReq")}</label><textarea id="manual-behavior" className="input" rows={4} value={manualText} disabled={busy} onChange={(e) => setManualText(e.target.value)} /></div>
        <div className="field"><label htmlFor="manual-citation">{t("pol.citationOptional")}</label><input id="manual-citation" className="input" value={manualCitation} disabled={busy} onChange={(e) => setManualCitation(e.target.value)} /></div>
      </>}
      {policy ? <label className="recommendation-toggle"><input type="checkbox" checked={recommend} disabled={busy} onChange={(e) => setRecommend(e.target.checked)} /><span><b>{t("pol.genRecTitle")}</b><small>{t("pol.genRecSub")}</small></span></label> : null}
    </> : <>
      <p className="modal-intro">{t("pol.reviewDraftsIntro")}</p>
      {!drafts.length ? <div className="empty-state"><b>{t("pol.noDraftsTitle")}</b><span>{t("pol.noDraftsSub")}</span></div> : null}
      <div className="draft-rule-list">{drafts.map(({ rule, checked }, index) => <div className="draft-rule-card" key={rule.id}>
        <label className="draft-rule-top"><input type="checkbox" checked={checked} disabled={busy} onChange={(e) => setDrafts((prev) => prev.map((draft, i) => i === index ? { ...draft, checked: e.target.checked } : draft))} />{t("pol.includeRule", { n: index + 1 })}</label>
        <label className="policy-form-label" htmlFor={`draft-text-${index}`}>{t("pol.expectedBehavior")}</label>
        <textarea id={`draft-text-${index}`} className="input" value={rule.text ?? rule.description} disabled={busy} onChange={(e) => setDrafts((prev) => prev.map((draft, i) => i === index ? { ...draft, rule: { ...draft.rule, text: e.target.value } } : draft))} />
        <small className="field-help">{citationText(rule, inputSources)}</small>
        <label className="policy-form-label" htmlFor={`draft-citation-${index}`}>{t("pol.citationSectionReq")}</label>
        <input id={`draft-citation-${index}`} className="input" value={rule.citation.section} disabled={busy} onChange={(e) => setDrafts((prev) => prev.map((draft, i) => i === index ? { ...draft, rule: { ...draft.rule, citation: { ...draft.rule.citation, section: e.target.value } } } : draft))} />
        <details><summary>{t("pol.sourceExcerpt")}</summary><blockquote>{rule.citation.exactExcerpt}</blockquote></details>
      </div>)}</div>
    </>}
  </PolicyDialog>;
}

function RuleEditor({ policy, rule, recommendation, onSaved, onClose }: {
  policy: PolicyRecord; rule?: PolicyRule; recommendation?: PolicyRecommendation; onSaved: (policy: PolicyRecord) => void; onClose: () => void;
}) {
  const t = useT();
  const [original] = useState<PolicyRule>(() => rule || (recommendation ? recommendationRule(recommendation) : {
    id: "", policyId: policy.id, version: policy.version || "v1.0", title: "", description: "", tier: "effect_anchor", applicability: {},
    citation: { documentId: "manual", section: "", exactExcerpt: "" }, origin: "Manually added",
  }));
  const [fields, setFields] = useState({ behavior: original.text || original.description || original.title, citation: original.citation.section,
    tier: original.tier, targetTools: (original.applicability.targetTools || []).join(", "), requiredCalls: (original.preconditions?.requiredCalls || []).join(", ") });
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save() {
    setBusy(true); setError("");
    try {
      const updated = editedRule(original, fields);
      const result = deleting && rule ? await deletePolicyRuleApi("", policy.id, rule.id)
        : recommendation ? await reviewPolicyRecommendationApi(policy.id, recommendation.id, "approve", updated)
        : rule ? await updatePolicyRuleApi("", policy.id, rule.id, updated)
        : await createPolicyRuleApi("", policy.id, { ...updated, id: undefined });
      onSaved(result.policy);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  return <PolicyDialog title={deleting ? t("pol.deleteRuleConfirmTitle", { id: rule?.id || "" }) : recommendation ? t("pol.reviewRecTitle") : rule ? t("pol.editRuleTitle", { id: rule.id }) : t("pol.newRuleTitle")} busy={busy} onClose={onClose}
    footer={<>
      {rule && !deleting ? <button className="btn danger" type="button" disabled={busy} onClick={() => setDeleting(true)}>{t("pol.deleteRuleBtn")}</button> : null}
      <button className="btn" type="button" disabled={busy} onClick={() => deleting ? setDeleting(false) : onClose()}>{t("ui.cancel")}</button>
      <button className={`btn ${deleting ? "danger-button" : "primary"}`} type="button" disabled={busy || (!deleting && (!fields.behavior.trim() || !fields.citation.trim()))} onClick={() => void save()}>
        {busy ? t("ui.saving") : deleting ? t("pol.deleteRuleBtn") : recommendation || !rule ? t("pol.addRuleBtn") : t("ui.saveChanges")}
      </button>
    </>}>
    <ErrorMessage message={error} />
    {deleting ? <p>{t("pol.deleteRuleWarn", { name: policy.name })}</p> : <>
      <p className="modal-intro">{policy.name}{recommendation ? t("pol.reviewRecHint") : ""}</p>
      <div className="field"><label htmlFor="rule-behavior">{t("pol.expectedBehaviorReq")}</label><textarea id="rule-behavior" className="input" rows={5} value={fields.behavior} disabled={busy} onChange={(e) => setFields({ ...fields, behavior: e.target.value })} /></div>
      <div className="field"><label htmlFor="rule-citation">{t("pol.citationSectionReq")}</label><input id="rule-citation" className="input" value={fields.citation} disabled={busy} onChange={(e) => setFields({ ...fields, citation: e.target.value })} /><small className="field-help">{citationText(original, policy.sources)}</small></div>
      {original.citation.exactExcerpt ? <details className="policy-excerpt"><summary>{t("pol.sourceExcerpt")}</summary><blockquote>{original.citation.exactExcerpt}</blockquote></details> : null}
      <details className="policy-advanced"><summary>{t("pol.advancedSettings")}</summary>
        <div className="field"><label htmlFor="rule-tier">{t("pol.ruleTier")}</label><select id="rule-tier" className="input" value={fields.tier} disabled={busy} onChange={(e) => setFields({ ...fields, tier: e.target.value as PolicyRule["tier"] })}>
          <option value="effect_anchor">{t("pol.tierEffectAnchor")}</option><option value="universal_invariant">{t("pol.tierUniversal")}</option><option value="semantic_promise">{t("pol.tierSemantic")}</option>
        </select></div>
        <div className="field"><label htmlFor="rule-tools">{t("pol.targetTools")}</label><input id="rule-tools" className="input" value={fields.targetTools} disabled={busy} onChange={(e) => setFields({ ...fields, targetTools: e.target.value })} /><small className="field-help">{t("pol.targetToolsHelp")}</small></div>
        <div className="field"><label htmlFor="rule-calls">{t("pol.requiredCalls")}</label><input id="rule-calls" className="input" value={fields.requiredCalls} disabled={busy} onChange={(e) => setFields({ ...fields, requiredCalls: e.target.value })} /><small className="field-help">{t("pol.requiredCallsHelp")}</small></div>
      </details>
    </>}
  </PolicyDialog>;
}

function EditPolicy({ policy, agents, onSaved, onClose, onSources }: { policy: PolicyRecord; agents: AgentRecord[]; onSaved: (policy: PolicyRecord) => void; onClose: () => void; onSources: () => void }) {
  const t = useT();
  const [name, setName] = useState(policy.name);
  const [ids, setIds] = useState(policy.agents.map((id) => agents.find((agent) => agent.id === id || agent.name === id)?.id || id));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save() {
    setBusy(true); setError("");
    try { onSaved((await updatePolicyApi("", policy.id, { name: name.trim(), agents: ids })).policy); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  return <PolicyDialog title={t("pol.editPolicy")} busy={busy} onClose={onClose} footer={<><button className="btn" type="button" disabled={busy} onClick={onClose}>{t("ui.cancel")}</button><button className="btn primary" type="button" disabled={busy || !name.trim() || !ids.length} onClick={() => void save()}>{busy ? t("ui.saving") : t("ui.saveChanges")}</button></>}>
    <ErrorMessage message={error} />
    <div className="field"><label htmlFor="edit-policy-name">{t("pol.policyNameReq")}</label><input id="edit-policy-name" className="input" value={name} disabled={busy} onChange={(e) => setName(e.target.value)} /></div>
    <AgentChoices agents={agents} selected={ids} onChange={setIds} disabled={busy} />
    <div className="policy-manage-sources"><span>{t("pol.sourceDocsCount", { n: policy.sources.length })}</span><button className="btn small" type="button" disabled={busy} onClick={onSources}>{t("pol.manageSources")}</button></div>
  </PolicyDialog>;
}

function SourcesManager({ policy, sourceId, onClose, onAdd }: { policy: PolicyRecord; sourceId?: string; onClose: () => void; onAdd: () => void }) {
  const t = useT();
  const [error, setError] = useState("");
  const [downloading, setDownloading] = useState<string | null>(null);
  const sourceRefs = useRef(new Map<string, HTMLDivElement>());
  useEffect(() => {
    if (sourceId) sourceRefs.current.get(sourceId)?.scrollIntoView({ block: "nearest" });
  }, [sourceId]);
  async function download(source: PolicySource) {
    setDownloading(source.id); setError("");
    try { await downloadPolicySourceApi(policy.id, source); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setDownloading(null); }
  }
  return <PolicyDialog title={t("pol.sourcesTitle", { name: policy.name })} onClose={onClose} footer={<><button className="btn" type="button" onClick={onClose}>{t("ui.close")}</button><button className="btn primary" type="button" onClick={onAdd}>{t("pol.addSourcesBtn")}</button></>}>
    <p className="modal-intro">{t("pol.sourcesIntro")}</p>
    <ErrorMessage message={error} />
    {!policy.sources.length ? <div className="empty-state"><b>{t("pol.noSourcesTitle")}</b><span>{t("pol.noSourcesSub")}</span></div> : null}
    {sourceId && !policy.sources.some((source) => source.id === sourceId || source.name === sourceId) ? <p className="field-help">{t("pol.citedSourceMissing")}</p> : null}
    <div className="policy-source-list">{policy.sources.map((source) => <div key={source.id} className={`policy-source-item${source.id === sourceId || source.name === sourceId ? " cited-source" : ""}`} ref={(element) => { if (element) { sourceRefs.current.set(source.id, element); sourceRefs.current.set(source.name, element); } }}>
      <h4>{source.name}</h4><p>{source.type}{source.size !== undefined ? ` · ${(source.size / 1024).toFixed(1)} KB` : ""} · {source.uploadedAt || t("pol.storedSource")}</p>
      <details open={source.id === sourceId || source.name === sourceId ? true : undefined}><summary>{t("pol.extractedContent")}</summary><pre>{source.rawText || source.excerpt || t("pol.noExtractedText")}</pre></details>
      {source.id.startsWith("upload-") ? <button className="btn small" type="button" disabled={!!downloading} onClick={() => void download(source)}>{downloading === source.id ? t("pol.downloading") : t("pol.downloadOriginal")}</button> : null}
    </div>)}</div>
  </PolicyDialog>;
}

export function PoliciesView() {
  const t = useT();
  const [policies, setPolicies] = useState<PolicyRecord[]>([]);
  const [agents, setAgents] = useState<AgentRecord[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [modal, setModal] = useState<Modal | null>(null);
  const [addSources, setAddSources] = useState<PolicyRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setLoading(true); setError("");
    void Promise.all([fetchPolicies(), fetchAgents()]).then(([policies, agents]) => {
      if (cancelled) return;
      setPolicies(policies); setAgents(agents);
      setSelectedId((id) => policies.some((policy) => policy.id === id) ? id : policies[0]?.id || "");
    }).catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [revision]);
  const selected = policies.find((policy) => policy.id === selectedId);
  const rules = selected?.rules.filter((rule) => !rule.status || rule.status === "active") || [];
  const recommendations = selected?.recommendations.filter((item) => !item.status || item.status === "pending") || [];
  function saved(policy: PolicyRecord) {
    setPolicies((prev) => prev.some((item) => item.id === policy.id) ? prev.map((item) => item.id === policy.id ? policy : item) : [...prev, policy]);
    setSelectedId(policy.id); setModal(null); setAddSources(null);
  }
  async function dismiss(rec: PolicyRecommendation) {
    if (!selected || busy) return;
    setBusy(true); setError("");
    try { saved((await reviewPolicyRecommendationApi(selected.id, rec.id, "dismiss")).policy); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  return <div className="page policies-page">
    <div className="page-head"><div><h1>{t("pol.title")}</h1><div className="page-sub">{t("pol.sub")}</div></div><div className="page-head-actions"><button className="btn primary" type="button" disabled={loading} onClick={() => setModal({ kind: "create" })}>{t("pol.newPolicy")}</button></div></div>
    <ErrorMessage message={error} />{error ? <button className="btn small" type="button" onClick={() => setRevision((value) => value + 1)}>{t("ui.retry")}</button> : null}
    {loading ? <div className="empty-state"><b>{t("pol.loading")}</b></div> : !selected ? <div className="empty-state"><b>{t("pol.emptyTitle")}</b><span>{t("pol.emptySub")}</span></div> : <div className="policy-layout">
      <aside className="policy-list"><div className="policy-list-head"><b>{t("pol.allPolicies")}</b><span>{t("pol.policyCount", { n: policies.length })}</span></div>
        {policies.map((policy) => <button type="button" key={policy.id} className={`policy-item${selectedId === policy.id ? " active" : ""}`} aria-pressed={selectedId === policy.id} onClick={() => setSelectedId(policy.id)}><h3>{policy.name}</h3><p>{t("pol.ruleCount", { n: policy.rules.filter((rule) => !rule.status || rule.status === "active").length })}</p></button>)}
      </aside>
      <section className="policy-detail">
        <div className="policy-detail-head"><b>{selected.name}</b><span>{t("pol.updated", { time: selected.updated })}</span><button className="btn small" type="button" onClick={() => setModal({ kind: "edit", policy: selected })}>{t("pol.editPolicy")}</button></div>
        <div className="policy-detail-body">
          <div className="policy-source"><div className="source-icon">{selected.sources.length > 1 ? "DOCS" : selected.sources[0]?.type || "—"}</div><div><h3>{selected.sources.length === 1 ? selected.sources[0].name : t("pol.sourceDocsCount", { n: selected.sources.length })}</h3><p>{t("pol.sourceDocsSub")}</p></div><button className="btn small" type="button" onClick={() => setModal({ kind: "sources", policy: selected })}>{t("pol.manageSources")}</button></div>
          <div className="policy-scope"><span>{t("pol.assignedAgents")}</span><div className="assigned-agent-list">{selected.agents.length ? selected.agents.map((id) => <span className="assigned-agent-chip" key={id}>{agents.find((agent) => agent.id === id)?.name || id}</span>) : <span>{t("pol.allAgents")}</span>}</div></div>
          {recommendations.length ? <section className="policy-recommendations"><div className="section-head"><h2>{t("pol.recommendations")}</h2><span>{t("pol.pendingReview", { n: recommendations.length })}</span></div>
            {recommendations.map((rec) => <div className="recommendation-row" key={rec.id}><div><h4>{rec.text}</h4><p>{rec.origin} · {rec.citation}</p></div><div className="policy-row-actions"><button type="button" className="btn small" disabled={busy} onClick={() => void dismiss(rec)}>{t("pol.dismiss")}</button><button type="button" className="btn small" disabled={busy} onClick={() => setModal({ kind: "rule", policy: selected, recommendation: rec })}>{t("pol.review")}</button></div></div>)}
          </section> : null}
          <div className="section-head"><h2>{t("pol.rules")}</h2><button type="button" className="btn small" style={{ marginLeft: "auto" }} onClick={() => setModal({ kind: "rule", policy: selected })}>{t("pol.newRule")}</button></div>
          <div className="policy-rules"><div className="rule-head"><div>{t("pol.colRule")}</div><div>{t("pol.colBehavior")}</div><div /></div>
            {rules.map((rule) => <div className="rule-row" key={rule.id} onClick={(event) => { if (!(event.target as Element).closest("button")) setModal({ kind: "rule", policy: selected, rule }); }}>
              <div className="rule-id">{rule.id}</div><div><button type="button" className="rule-open" onClick={() => setModal({ kind: "rule", policy: selected, rule })}>{rule.text || rule.description || rule.title}</button><button type="button" className="citation-link" onClick={() => setModal({ kind: "sources", policy: selected, sourceId: rule.citation.documentId })}>{t("pol.citationPrefix", { text: citationText(rule, selected.sources) })}</button><small className="field-help">{rule.origin || t("pol.manuallyAdded")}</small></div><span className="chev">›</span>
            </div>)}
            {!rules.length ? <div className="empty-state"><b>{t("pol.noActiveRules")}</b><span>{t("pol.noActiveRulesSub")}</span></div> : null}
          </div>
        </div>
      </section>
    </div>}
    {modal?.kind === "create" ? <SourceForm onClose={() => setModal(null)} onSaved={saved} /> : null}
    {modal?.kind === "rule" ? <RuleEditor policy={modal.policy} rule={modal.rule} recommendation={modal.recommendation} onClose={() => setModal(null)} onSaved={saved} /> : null}
    {modal?.kind === "edit" ? <EditPolicy policy={modal.policy} agents={agents} onClose={() => setModal(null)} onSaved={saved} onSources={() => setModal({ kind: "sources", policy: modal.policy })} /> : null}
    {modal?.kind === "sources" ? <SourcesManager policy={modal.policy} sourceId={modal.sourceId} onClose={() => setModal(null)} onAdd={() => { setAddSources(modal.policy); setModal(null); }} /> : null}
    {addSources ? <SourceForm policy={addSources} onClose={() => setAddSources(null)} onSaved={saved} /> : null}
  </div>;
}
