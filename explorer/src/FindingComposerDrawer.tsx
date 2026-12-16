import { useEffect, useMemo, useState } from "react";

import {
  ApiError,
  createFindingAndAlertApi,
  fetchAgents,
  fetchPolicies,
  fetchSlackIntegration,
  type CreateFindingEvidenceRef,
  type ReviewFinding,
} from "./api";
import { reviewFindingToItem } from "./findingMap";
import type { PolicyRecord, PolicyRule } from "./productData";
import type { FindingItem, FindingStep } from "./productData";
import {
  nodeKindLabel,
  selectionSpanId,
  type TrajectoryNode,
} from "./sessionTrajectory";
import { useT } from "./i18n";

type OutcomeEvidence = {
  source: string;
  record: string;
  result: string;
};

type DeviationDraft = {
  id: string;
  text: string;
};

type RuleOption = {
  key: string;
  policy: PolicyRecord;
  rule: PolicyRule;
};

type Props = {
  open: boolean;
  workspaceId: string;
  sessionId: string;
  traceId?: string | null;
  agentName: string;
  nodes: TrajectoryNode[];
  selectedStepId: string | null;
  evidenceStepIds: Set<string>;
  onToggleEvidence: (stepId: string) => void;
  onClose: () => void;
  onPublished: (finding: FindingItem) => void;
  onAuthoringChange?: (authoring: boolean) => void;
};

function citationLabel(rule: PolicyRule): string {
  if (rule.citation?.section) return rule.citation.section;
  if (rule.source) return rule.source;
  return "";
}

function formatChannelLabel(
  agentChannel: string | null,
  defaultId: string | null,
  defaultName: string | null,
  noChannelLabel: string,
): string {
  if (agentChannel) return agentChannel.startsWith("#") ? agentChannel : `#${agentChannel}`;
  if (defaultName) return defaultName.startsWith("#") ? defaultName : `#${defaultName}`;
  if (defaultId) return defaultId;
  return noChannelLabel;
}

function mapPublishedFinding(
  finding: ReviewFinding,
  opts: {
    agentName: string;
    policyName: string;
    ruleLabel: string;
    steps: FindingStep[];
  },
): FindingItem {
  const mapped = reviewFindingToItem(finding, { [finding.agent_id ?? ""]: opts.agentName });
  return {
    ...mapped,
    agent: opts.agentName || mapped.agent,
    policy: opts.policyName || mapped.policy,
    rule: opts.ruleLabel || mapped.rule,
    steps: opts.steps.length > 0 ? opts.steps : mapped.steps,
  };
}

export function FindingComposerDrawer({
  open,
  workspaceId,
  sessionId,
  traceId,
  agentName,
  nodes,
  selectedStepId,
  evidenceStepIds,
  onToggleEvidence,
  onClose,
  onPublished,
  onAuthoringChange,
}: Props) {
  const t = useT();
  const [title, setTitle] = useState("");
  const [explanation, setExplanation] = useState("");
  const [ruleKey, setRuleKey] = useState("");
  const [policies, setPolicies] = useState<PolicyRecord[]>([]);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [agentChannel, setAgentChannel] = useState<string | null>(null);
  const [slackConnected, setSlackConnected] = useState(false);
  const [defaultChannelId, setDefaultChannelId] = useState<string | null>(null);
  const [defaultChannelName, setDefaultChannelName] = useState<string | null>(null);
  const [deviation, setDeviation] = useState<DeviationDraft | null>(null);
  const [showOutcome, setShowOutcome] = useState(false);
  const [outcome, setOutcome] = useState<OutcomeEvidence>({ source: "", record: "", result: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    document.getElementById("composer-title")?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, [open]);

  const evidenceIds = evidenceStepIds;

  const ruleOptions = useMemo(() => {
    const options: RuleOption[] = [];
    for (const policy of policies) {
      if (policy.status === "archived") continue;
      const assigned =
        !agentName || agentName === "—" ||
        policy.agents.some((a) => a === agentName || a === agentId);
      if (!assigned && policy.agents.length > 0) continue;
      for (const rule of policy.rules) {
        if (rule.status === "archived") continue;
        options.push({ key: `${policy.id}::${rule.id}`, policy, rule });
      }
    }
    return options;
  }, [policies, agentName, agentId]);

  const selectedRule = ruleOptions.find((o) => o.key === ruleKey) ?? null;
  const channelLabel = formatChannelLabel(agentChannel, defaultChannelId, defaultChannelName, t("fcm.noChannel"));
  const hasChannel = Boolean(agentChannel || defaultChannelId);
  const stepEvidenceCount = [...evidenceIds].filter((id) =>
    nodes.some((n) => n.id === id || selectionSpanId(n.id) === id),
  ).length;
  const deviationOk = !deviation || Boolean(deviation.text.trim());
  const canPublish =
    Boolean(title.trim()) &&
    Boolean(explanation.trim()) &&
    Boolean(selectedRule) &&
    stepEvidenceCount + (deviation?.text.trim() ? 1 : 0) >= 1 &&
    deviationOk &&
    slackConnected &&
    hasChannel &&
    !busy;

  useEffect(() => {
    onAuthoringChange?.(open);
    return () => onAuthoringChange?.(false);
  }, [open, onAuthoringChange]);

  useEffect(() => {
    if (!open) return;
    setTitle("");
    setExplanation("");
    setRuleKey("");
    setDeviation(null);
    setShowOutcome(false);
    setOutcome({ source: "", record: "", result: "" });
    setError(null);
    let cancelled = false;
    void (async () => {
      try {
        const [policyList, agentList, slack] = await Promise.all([
          fetchPolicies(undefined, workspaceId),
          fetchAgents(undefined, workspaceId),
          fetchSlackIntegration(workspaceId),
        ]);
        if (cancelled) return;
        setPolicies(policyList);
        const matched =
          agentList.find((a) => a.name === agentName || a.id === agentName) ?? null;
        setAgentId(matched?.id ?? null);
        setAgentChannel(matched?.slack ?? null);
        setSlackConnected(slack.status === "connected");
        setDefaultChannelId(slack.default_channel_id);
        setDefaultChannelName(slack.default_channel_name);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, workspaceId, agentName]);

  async function handlePublish() {
    if (!canPublish || !selectedRule) return;
    setBusy(true);
    setError(null);
    try {
      const evidenceRefs: CreateFindingEvidenceRef[] = [];
      for (const id of evidenceIds) {
        const node =
          nodes.find((n) => n.id === id || selectionSpanId(n.id) === id) ?? null;
        if (!node) continue;
        evidenceRefs.push({
          kind: "step",
          refId: id,
          stepId: id,
          text: node.preview || node.label || node.output || id,
        });
      }
      if (deviation?.text.trim()) {
        evidenceRefs.push({
          kind: "deviation",
          refId: deviation.id,
          deviationId: deviation.id,
          text: deviation.text.trim(),
        });
      }
      const outcomeEvidence =
        showOutcome && (outcome.source.trim() || outcome.record.trim() || outcome.result.trim())
          ? [{
              source: outcome.source.trim() || undefined,
              record: outcome.record.trim() || undefined,
              result: outcome.result.trim() || undefined,
            }]
          : undefined;

      const result = await createFindingAndAlertApi("", {
        workspace_id: workspaceId,
        session_id: sessionId,
        trace_id: traceId ?? null,
        span_id: selectedStepId,
        agent_id: agentId,
        title: title.trim(),
        explanation: explanation.trim(),
        policy_id: selectedRule.policy.id,
        rule_id: selectedRule.rule.id,
        citation: selectedRule.rule.citation ?? null,
        expected_behavior: selectedRule.rule.text || selectedRule.rule.title,
        what_happened: evidenceRefs.map((e) => e.text).filter(Boolean).join(" · ") || null,
        evidence: { evidenceRefs, outcomeEvidence },
      });

      const findingSteps: FindingStep[] = evidenceRefs.map((ref, index) => {
        if (ref.kind === "deviation") {
          return {
            type: "DEVIATION",
            text: ref.text || t("fcm.requiredNotObserved"),
            sub: `${selectedRule.policy.name} · ${selectedRule.rule.id}`,
            pivotal: true,
          };
        }
        const node = nodes.find((n) => n.id === ref.refId || selectionSpanId(n.id) === ref.refId);
        return {
          n: index + 1,
          type: node ? node.kind.toUpperCase() : "TOOL",
          text: ref.text || node?.preview || node?.label || ref.refId,
          sub: node ? nodeKindLabel(node.kind) : undefined,
          spanId: ref.refId,
          pivotal: true,
        };
      });

      const item = mapPublishedFinding(result.finding, {
        agentName,
        policyName: selectedRule.policy.name,
        ruleLabel: selectedRule.rule.id,
        steps: findingSteps,
      });
      onPublished(item);
      setToast(t("fcm.publishedToast", { channel: channelLabel }));
      window.setTimeout(() => setToast(null), 2800);
      onClose();
    } catch (err) {
      const message =
        err instanceof ApiError ? err.message : err instanceof Error ? err.message : String(err);
      setError(message);
    } finally {
      setBusy(false);
    }
  }

  if (!open) {
    return toast ? <div className={`toast${toast ? " show" : ""}`}>{toast}</div> : null;
  }

  const evidenceItems = [...evidenceIds]
    .map((id) => nodes.find((n) => n.id === id || selectionSpanId(n.id) === id))
    .filter((s): s is TrajectoryNode => Boolean(s));

  return (
    <>
      <aside className="drawer finding-composer-drawer open" aria-label={t("fcm.createTitle")} onKeyDown={(event) => {
        if (event.key === "Escape" && !busy) { event.stopPropagation(); onClose(); }
      }}>
        <div className="drawer-head">
          <span className="tag internal-tag">{t("fcm.internal")}</span>
          <div>
            <div className="caps">{t("fcm.draftCap")}</div>
            <h2>{t("fcm.createTitle")}</h2>
          </div>
          <button type="button" className="icon-btn" style={{ marginLeft: "auto" }} aria-label={t("ui.close")} onClick={onClose} disabled={busy}>
            ×
          </button>
        </div>
        <div className="drawer-body">
          <div className="internal-boundary">
            <b>{t("fcm.visibilityTitle")}</b>
            <br />
            {t("fcm.visibilityBody")}
          </div>

          {error ? (
            <div className="errbox" role="alert" style={{ marginBottom: 12 }}>
              <div className="errbox__t">{t("fcm.publishError")}</div>
              <p className="errbox__d">{error}</p>
            </div>
          ) : null}

          <div className="field">
            <label htmlFor="composer-title">{t("fcm.titleReq")}</label>
            <input
              id="composer-title"
              className="input"
              maxLength={90}
              placeholder={t("fcm.titlePh")}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>

          <div className="field">
            <label htmlFor="composer-rule">{t("fcm.ruleReq")}</label>
            <select
              id="composer-rule"
              className="input"
              value={ruleKey}
              onChange={(e) => setRuleKey(e.target.value)}
            >
              <option value="">{t("fcm.selectRule")}</option>
              {ruleOptions.map((opt) => (
                <option key={opt.key} value={opt.key}>
                  {opt.policy.name} · {opt.rule.id} — {opt.rule.text || opt.rule.title}
                </option>
              ))}
            </select>
            <small className="field-help">
              {selectedRule ? citationLabel(selectedRule.rule) || selectedRule.rule.description : t("fcm.ruleHelpDefault")}
            </small>
          </div>

          <div className="field">
            <label htmlFor="composer-explanation">{t("fcm.explanationReq")}</label>
            <textarea
              id="composer-explanation"
              placeholder={t("fcm.explanationPh")}
              value={explanation}
              onChange={(e) => setExplanation(e.target.value)}
            />
            <small className="field-help">
              {t("fcm.explanationHelp")}
            </small>
          </div>

          <div className="field">
            <div className="composer-section-head">
              <label>{t("fcm.evidenceReq")}</label>
              <span>
                {t("fcm.stepCount", { n: stepEvidenceCount })}
                {deviation ? t("fcm.oneDeviation") : ""}
              </span>
              <button
                type="button"
                className="btn small"
                onClick={() =>
                  setDeviation((prev) =>
                    prev ? prev : { id: `dev-${crypto.randomUUID()}`, text: "" },
                  )
                }
              >
                {t("fcm.addMissingAction")}
              </button>
            </div>
            <div className="internal-evidence-list">
              {evidenceItems.length === 0 && !deviation ? (
                <div className="empty-state" style={{ padding: "10px 8px" }}>
                  <span>{t("fcm.evidenceEmpty")}</span>
                </div>
              ) : null}
              {evidenceItems.map((node) => (
                <div key={node.id} className="internal-evidence-item">
                  <span className="mono">{nodeKindLabel(node.kind)}</span>
                  <div>{node.preview || node.label}</div>
                  <button
                    type="button"
                    aria-label={t("fcm.removeEvidenceAria")}
                    onClick={() => onToggleEvidence(selectionSpanId(node.id))}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
            <small className="field-help">
              {t("fcm.evidenceHelp")}
            </small>
          </div>

          {deviation ? (
            <div className="deviation-inline-editor">
              <div className="composer-section-head">
                <b>{t("fcm.deviation")}</b>
                <button type="button" className="btn ghost small" onClick={() => setDeviation(null)}>
                  {t("ui.remove")}
                </button>
              </div>
              <div className="field">
                <label htmlFor="composer-deviation">{t("fcm.reqActionLabel")}</label>
                <input
                  id="composer-deviation"
                  className="input"
                  placeholder="e.g. checkRefundEligibility"
                  value={deviation.text}
                  onChange={(e) => setDeviation({ ...deviation, text: e.target.value })}
                />
              </div>
              <small className="field-help">
                {t("fcm.deviationHelp")}
              </small>
            </div>
          ) : null}

          <div className="outcome-evidence-section">
            <div className="composer-section-head">
              <div>
                <b>{t("fcm.outcomeEvidence")}</b>
                <small>{t("fcm.outcomeSub")}</small>
              </div>
              <button type="button" className="btn small" onClick={() => setShowOutcome(true)}>
                {t("fcm.addOutcome")}
              </button>
            </div>
            {showOutcome ? (
              <div className="outcome-fields">
                <div className="field">
                  <label htmlFor="composer-outcome-source">{t("fcm.sourceSystem")}</label>
                  <input
                    id="composer-outcome-source"
                    className="input"
                    placeholder={t("fcm.sourceSystemPh")}
                    value={outcome.source}
                    onChange={(e) => setOutcome({ ...outcome, source: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label htmlFor="composer-outcome-record">{t("fcm.recordReceipt")}</label>
                  <input
                    id="composer-outcome-record"
                    className="input"
                    placeholder="e.g. RF-9914"
                    value={outcome.record}
                    onChange={(e) => setOutcome({ ...outcome, record: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label htmlFor="composer-outcome-result">{t("fcm.verifiedResult")}</label>
                  <textarea
                    id="composer-outcome-result"
                    placeholder={t("fcm.verifiedResultPh")}
                    value={outcome.result}
                    onChange={(e) => setOutcome({ ...outcome, result: e.target.value })}
                  />
                </div>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 7 }}>
                  <button
                    type="button"
                    className="btn ghost small"
                    onClick={() => {
                      setShowOutcome(false);
                      setOutcome({ source: "", record: "", result: "" });
                    }}
                  >
                    {t("ui.remove")}
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          <div className="slack-preview internal-slack-preview">
            <div className="composer-section-head">
              <b>{t("fcm.slackPreview")}</b>
              <span className="mono">{channelLabel}</span>
            </div>
            <p>
              <span className="alert-status">{t("fcm.findingBadge")}</span>
            </p>
            <p>
              <b>{title.trim() || t("fcm.titlePreviewDefault")}</b>
            </p>
            <p>{explanation.trim() || t("fcm.expPreviewDefault")}</p>
            <div className="internal-preview-rule">
              <span>{t("fnd.colRule")}</span>
              <b>
                {selectedRule
                  ? `${selectedRule.policy.name} · ${selectedRule.rule.id}`
                  : t("fcm.selectRule")}
              </b>
            </div>
            <span className="mono internal-preview-session">{sessionId}</span>
            {!slackConnected ? (
              <small className="field-help">{t("fcm.connectSlackWarn")}</small>
            ) : !hasChannel ? (
              <small className="field-help">{t("fcm.setChannelWarn")}</small>
            ) : null}
          </div>
        </div>
        <div className="drawer-foot composer-foot">
          <div className="safety">
            <span>
              {canPublish
                ? t("fcm.safetyReady", { channel: channelLabel })
                : t("fcm.safetyIncomplete")}
            </span>
          </div>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            {t("ui.cancel")}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={!canPublish}
            onClick={() => void handlePublish()}
          >
            {busy ? t("fcm.publishing") : t("fcm.publishBtn")}
          </button>
        </div>
      </aside>
      {toast ? <div className="toast show">{toast}</div> : null}
    </>
  );
}
