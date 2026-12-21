import { useEffect, useRef, useState, type FormEvent } from "react";
import { createScore, createScoreConfig, listScoreConfigs, type CreateScoreInput, type ExplorerConfig, type Score, type ScoreConfig, type ScoreDataType, type SessionDetail, type SpanSummary } from "./api";
import { activeLabelDefinitions, labelFieldId, labelRole, labelValue, latestSessionLabels, scoreTarget } from "./labelContracts";
import { useT } from "./i18n";

type Props = { config: ExplorerConfig; session: SessionDetail; selectedSpan?: SpanSummary; onSelectStep: (id: string) => void };
type Pending = { input: CreateScoreInput; fingerprint: string };

function LabelField({ definition, current, config, session, selectedSpan, onSaved, onSelectStep }: { definition: ScoreConfig; current?: Score; config: ExplorerConfig; session: SessionDetail; selectedSpan?: SpanSummary; onSaved: (score: Score) => void; onSelectStep: (id: string) => void }) {
  const t = useT();
  const [value, setValue] = useState(() => {
    if (!current) return "";
    const previous = String(current.boolean_value ?? current.numeric_value ?? current.string_value ?? "");
    try { if (current.data_type !== definition.data_type) return ""; labelValue(definition, previous); return previous; } catch { return ""; }
  });
  const [note, setNote] = useState(() => current?.comment ?? "");
  const [evidence, setEvidence] = useState(() => current?.metadata?.evidence_spans ?? "");
  const evidenceLabel = findEvidenceSpans(evidence, session)[0];
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef<Pending | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    try {
      const values = labelValue(definition, value);
      const targetFields = scoreTarget(session.session_id, null);
      const metadata: Record<string, string> = { label_role: labelRole(definition), evidence_from: session.from, evidence_to: session.to };
      if (evidence) metadata.evidence_spans = evidence;
      const fingerprint = JSON.stringify({ value, note, targetFields, metadata });
      if (!pending.current || pending.current.fingerprint !== fingerprint) {
        pending.current = { fingerprint, input: { scoreId: crypto.randomUUID(), timestamp: new Date().toISOString(), name: definition.name, dataType: definition.data_type, configId: definition.config_id, source: "annotation", comment: note || undefined, ...targetFields, ...values, metadata } };
      }
      setBusy(true);
      setMessage("");
      const score = await createScore(config, pending.current.input);
      pending.current = null;
      onSaved(score);
      setMessage(t("lbl.saved"));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : t("lbl.errSave"));
    } finally { setBusy(false); }
  }

  return <details className="session-label-card"><summary><span><strong>{definition.name}</strong>{definition.description && <small>{definition.description}</small>}{current && <small className="session-label-current">{current.boolean_value != null ? (current.boolean_value ? t("ui.yes") : t("ui.no")) : String(current.numeric_value ?? current.string_value ?? "")}{current.config_id && current.config_id !== definition.config_id ? t("lbl.prevDef") : ""}</small>}</span><span className="session-label-kind">{current ? t("lbl.edit") : t("lbl.add")}</span></summary>
    <form className="session-label-field" onSubmit={(event) => void submit(event)} aria-label={`Label ${definition.name}`}>
    {definition.data_type === "boolean" || definition.data_type === "categorical" ? <label>{t("lbl.value")}
      <select name="value" value={value} onChange={(event) => setValue(event.target.value)}>
        <option value="">{t("lbl.chooseValue")}</option>
        {(definition.data_type === "boolean" ? ["true", "false"] : definition.categories ?? []).map((item) => <option key={item} value={item}>{item === "true" ? t("ui.yes") : item === "false" ? t("ui.no") : item}</option>)}
      </select></label> : definition.data_type === "numeric" ? <label>{t("lbl.value")}<input name="value" type="number" step="any" value={value} min={definition.min_value ?? undefined} max={definition.max_value ?? undefined} onChange={(event) => setValue(event.target.value)} /></label> : <label>{t("lbl.value")}<textarea name="value" value={value} onChange={(event) => setValue(event.target.value)} /></label>}
    <details className="session-label-context"><summary>{t("lbl.addNoteEvidence")}</summary>
      <label>{t("lbl.noteOpt")}<textarea name="note" value={note} onChange={(event) => setNote(event.target.value)} /></label>
      {evidence ? <p>{t("lbl.evidenceLabel")}{evidenceLabel ? <button type="button" className="session-label-link" onClick={() => onSelectStep(evidenceLabel.span_id)}>{evidenceLabel.name}</button> : t("lbl.unavailableInSession")} <button type="button" className="session-label-link" onClick={() => setEvidence("")}>{t("ui.remove")}</button></p> : selectedSpan && <button type="button" className="session-label-link" onClick={() => setEvidence(JSON.stringify([{ trace_id: selectedSpan.trace_id, span_id: selectedSpan.span_id }]))}>{t("lbl.attachSelectedSpan", { name: selectedSpan.name })}</button>}
    </details>
    <button className="btn small session-label-save" type="submit" disabled={busy}>{busy ? t("ui.saving") : t("lbl.saveLabel")}</button>
    {message && <p role="status">{message}</p>}
  </form></details>;
}

function NewLabel({ config, definitions, onCreated }: { config: ExplorerConfig; definitions: ScoreConfig[]; onCreated: (item: ScoreConfig) => void }) {
  const t = useT();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [type, setType] = useState<ScoreDataType>("categorical");
  const [role, setRole] = useState("review");
  const target = "session";
  const [revises, setRevises] = useState("");
  const [categories, setCategories] = useState("");
  const [minimum, setMinimum] = useState("");
  const [maximum, setMaximum] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef<{ fingerprint: string; input: ScoreConfig } | null>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const choices = categories.split("\n").map((item) => item.trim()).filter(Boolean);
    if (!name.trim()) { setMessage(t("lbl.errNeedName")); return; }
    if (type === "categorical" && (choices.length === 0 || new Set(choices).size !== choices.length)) { setMessage(t("lbl.errNeedChoices")); return; }
    if (type === "numeric" && minimum && maximum && Number(minimum) > Number(maximum)) { setMessage(t("lbl.errMinMax")); return; }
    setBusy(true);
    setMessage("");
    try {
      const fingerprint = JSON.stringify({ name, description, type, choices, minimum, maximum, role, target, revises });
      if (!pending.current || pending.current.fingerprint !== fingerprint) pending.current = { fingerprint, input: { config_id: crypto.randomUUID(), timestamp: new Date().toISOString(), name: name.trim(), description: description.trim() || null, data_type: type, categories: type === "categorical" ? choices : [], min_value: type === "numeric" && minimum !== "" ? Number(minimum) : null, max_value: type === "numeric" && maximum !== "" ? Number(maximum) : null, metadata: { label_role: role, label_target: target, ...(revises ? { supersedes: revises } : {}) } } };
      const item = await createScoreConfig(config, pending.current.input);
      pending.current = null;
      onCreated(item);
      setName(""); setDescription(""); setCategories(""); setMinimum(""); setMaximum(""); setRevises(""); setMessage(t("lbl.created"));
    } catch (error) { setMessage(error instanceof Error ? error.message : t("lbl.errCreate")); }
    finally { setBusy(false); }
  }
  return <details><summary>{t("lbl.manage")}</summary>
    <p>{t("lbl.manageHint")}</p>
    <form className="session-label-field" onSubmit={(event) => void submit(event)} aria-label={t("lbl.createAria")}>
      <label>{t("lbl.editExisting")}<select name="revises" value={revises} onChange={(event) => {
        const id = event.target.value; setRevises(id);
        const existing = definitions.find((item) => item.config_id === id);
        if (existing) { setName(existing.name); setDescription(existing.description ?? ""); setType(existing.data_type); setRole(labelRole(existing)); setCategories((existing.categories ?? []).join("\n")); setMinimum(existing.min_value?.toString() ?? ""); setMaximum(existing.max_value?.toString() ?? ""); }
      }}><option value="">{t("lbl.createNewOpt")}</option>{activeLabelDefinitions(definitions).map((item) => <option key={item.config_id} value={item.config_id}>{item.name}</option>)}</select></label>
      <label>{t("lbl.name")}<input name="name" value={name} onChange={(event) => setName(event.target.value)} /></label>
      <label>{t("lbl.desc")}<textarea name="description" value={description} onChange={(event) => setDescription(event.target.value)} /></label>
      <label>{t("lbl.purpose")}<select name="role" value={role} onChange={(event) => setRole(event.target.value)}><option value="review">{t("lbl.purposeReview")}</option><option value="expectation">{t("lbl.purposeExpectation")}</option></select></label>
      <label>{t("lbl.valueType")}<select name="type" value={type} onChange={(event) => { const v = event.target.value; if (v === "boolean" || v === "categorical" || v === "numeric" || v === "text") setType(v); }}><option value="categorical">{t("lbl.typeCat")}</option><option value="boolean">{t("lbl.typeBool")}</option><option value="numeric">{t("lbl.typeNum")}</option><option value="text">{t("lbl.typeText")}</option></select></label>
      {type === "categorical" && <label>{t("lbl.choices")}<textarea name="categories" value={categories} onChange={(event) => setCategories(event.target.value)} /></label>}
      {type === "numeric" && <><label>{t("lbl.minOpt")}<input name="minimum" type="number" step="any" value={minimum} onChange={(event) => setMinimum(event.target.value)} /></label><label>{t("lbl.maxOpt")}<input name="maximum" type="number" step="any" value={maximum} onChange={(event) => setMaximum(event.target.value)} /></label></>}
      <button type="submit" className="btn small" disabled={busy}>{busy ? t("ui.creating") : t("lbl.createBtn")}</button>
      {message && <p role="status">{message}</p>}
    </form>
  </details>;
}

export function SessionLabels({ config, session, selectedSpan, onSelectStep }: Props) {
  const t = useT();
  const tRef = useRef(t);
  tRef.current = t;
  const [definitions, setDefinitions] = useState<ScoreConfig[]>([]);
  const [scores, setScores] = useState<Score[]>(session.scores ?? []);
  const [error, setError] = useState("");
  useEffect(() => {
    setScores((current) => {
      const loaded = session.scores ?? [];
      const ids = new Set(loaded.map((score) => score.score_id));
      return [...loaded, ...current.filter((score) => !ids.has(score.score_id))];
    });
  }, [session.scores]);
  useEffect(() => {
    const controller = new AbortController();
    listScoreConfigs(config, controller.signal).then(setDefinitions).catch((err: unknown) => { if (!controller.signal.aborted) setError(err instanceof Error ? err.message : tRef.current("lbl.errLoad")); });
    return () => controller.abort();
  }, [config]);
  const currentLabels = latestSessionLabels(scores, definitions, session.session_id);
  return <div className="session-labels-content">
      <div className="session-label-header"><span className="session-label-eyebrow">{t("lbl.eyebrow")}</span><h2>{t("lbl.title")}</h2><p>{t("lbl.sub")}</p></div>
      {error && <p role="alert">{error}</p>}
      <NewLabel config={config} definitions={definitions} onCreated={(item) => setDefinitions((items) => [...items, item])} />
      {(["review", "expectation"] as const).map((role) => <section key={role}>
        <h3>{role === "review" ? t("lbl.whatHappenedH") : t("lbl.whatShouldH")}</h3>
        {activeLabelDefinitions(definitions).filter((definition) => definition.metadata?.label_target !== "step" && labelRole(definition) === role).map((definition) => <LabelField key={definition.config_id} definition={definition} current={currentLabels.find((score) => labelFieldId(score.config_id, score.name, definitions) === labelFieldId(definition.config_id, definition.name, definitions))} config={config} session={session} selectedSpan={selectedSpan} onSelectStep={onSelectStep} onSaved={(score) => setScores((items) => [...items, score])} />)}
      </section>)}
      {currentLabels.some((score) => !definitions.some((definition) => labelFieldId(definition.config_id, definition.name, definitions) === labelFieldId(score.config_id, score.name, definitions))) && <section><h3>{t("lbl.otherLabels")}</h3>
        {currentLabels.filter((score) => !definitions.some((definition) => labelFieldId(definition.config_id, definition.name, definitions) === labelFieldId(score.config_id, score.name, definitions))).map((score) => {
          const definition = definitions.find((item) => item.config_id === score.config_id);
          return <div className="session-label-history" key={`${score.score_id}-${score.timestamp}`}><strong>{score.name}</strong>: {String(score.boolean_value ?? score.numeric_value ?? score.string_value ?? "")} <span>· {score.span_id ? `Step ${score.span_id}` : score.trace_id ? `Trace ${score.trace_id}` : t("psl.colSession")} · {score.author_id ? t("lbl.recordedAuthor", { id: score.author_id }) : t("lbl.reviewerNotRecorded")} · {score.timestamp || t("lbl.timeNotRecorded")}</span><p>{t("lbl.defPrefix")}{score.config_id ?? t("ui.notRecorded")}{definition ? ` · ${labelRole(definition) === "expectation" ? t("lbl.roleExpectation") : t("lbl.roleReview")}${definition.description ? ` · ${definition.description}` : ""}` : ""}</p>{score.comment && <p>{score.comment}</p>}{evidenceSpans(score, session).map((span) => <p key={`${span.trace_id}-${span.span_id}`}>{t("lbl.evidenceLabel")}<button type="button" onClick={() => onSelectStep(span.span_id)}>{span.name}</button></p>)}</div>;
        })}
      </section>}
  </div>;
}

function evidenceSpans(score: Score, session: SessionDetail): SpanSummary[] {
  return findEvidenceSpans(score.metadata?.evidence_spans ?? "", session);
}

function findEvidenceSpans(raw: string, session: SessionDetail): SpanSummary[] {
  if (!raw) return [];
  try {
    const refs: unknown = JSON.parse(raw);
    if (!Array.isArray(refs)) return [];
    return session.spans.filter((span) => refs.some((ref: unknown) => typeof ref === "object" && ref !== null && "span_id" in ref && "trace_id" in ref && ref.span_id === span.span_id && ref.trace_id === span.trace_id));
  } catch { return []; }
}
