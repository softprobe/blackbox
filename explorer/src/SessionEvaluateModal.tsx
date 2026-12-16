import { useEffect, useState } from "react";
import {
  evaluatePolicySessionApi,
  fetchPolicies,
} from "./api";
import type { PolicyRecord } from "./eval";
import { reviewFindingToItem } from "./findingMap";
import { useT } from "./i18n";
import type { FindingItem } from "./productData";

type Props = {
  open: boolean;
  workspaceId: string;
  sessionId: string;
  agentName: string;
  onClose: () => void;
  onFindingCreated?: (finding: FindingItem) => void;
};

type EvalSummary = Awaited<ReturnType<typeof evaluatePolicySessionApi>>;

export function SessionEvaluateModal({
  open,
  workspaceId,
  sessionId,
  agentName,
  onClose,
  onFindingCreated,
}: Props) {
  const t = useT();

  const [policies, setPolicies] = useState<PolicyRecord[]>([]);
  const [selectedPolicyId, setSelectedPolicyId] = useState("");
  const [loadingPolicies, setLoadingPolicies] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<EvalSummary | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoadingPolicies(true);
    setError(null);
    setResult(null);
    void fetchPolicies(undefined, workspaceId)
      .then((list) => {
        if (cancelled) return;
        setPolicies(list);
        const matched =
          list.find((p) =>
            p.agents.some((a) => a.toLowerCase() === agentName.toLowerCase()),
          ) ?? list[0];
        setSelectedPolicyId(matched?.id ?? "");
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoadingPolicies(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, workspaceId, agentName]);

  if (!open) return null;

  async function handleRun() {
    if (!selectedPolicyId || running) return;
    setRunning(true);
    setError(null);
    setResult(null);
    try {
      const res = await evaluatePolicySessionApi("", {
        sessionId,
        agent: agentName,
        policyId: selectedPolicyId,
        workspaceId,
      });
      setResult(res);
      for (const finding of res.persistedFindings) {
        onFindingCreated?.(reviewFindingToItem(finding));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  }

  return (
    <>
      <div className="backdrop open" onClick={onClose} />
      <div
        className="modal open"
        role="dialog"
        aria-modal="true"
        style={{ maxWidth: 580, maxHeight: "86vh", overflowY: "auto" }}
      >
        <div className="modal-head">
          <div>
            <div className="caps">{t("eval.modalCap")}</div>
            <h2 style={{ marginTop: 4 }}>{t("eval.modalTitle")}</h2>
          </div>
          <button
            type="button"
            className="icon-btn"
            style={{ marginLeft: "auto" }}
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ fontSize: 12.5, color: "var(--muted)" }}>
            {t("eval.sessionLabel")} <code>{sessionId}</code> · {t("eval.agentLabel")} <strong>{agentName}</strong>
          </div>

          {error ? (
            <div
              role="alert"
              style={{
                padding: "8px 12px",
                borderRadius: "var(--r)",
                border: "1px solid var(--danger, #c62828)",
                color: "var(--danger, #c62828)",
                fontSize: 13,
              }}
            >
              {error}
            </div>
          ) : null}

          <div className="field">
            <label htmlFor="eval-policy-select">{t("eval.selectPolicy")}</label>
            {loadingPolicies ? (
              <p style={{ margin: 0, fontSize: 13, color: "var(--muted)" }}>
                {t("eval.loadingPolicies")}
              </p>
            ) : policies.length === 0 ? (
              <p style={{ margin: 0, fontSize: 13, color: "var(--muted)" }}>
                {t("eval.noPolicies")}
              </p>
            ) : (
              <select
                id="eval-policy-select"
                className="input"
                value={selectedPolicyId}
                disabled={running}
                onChange={(e) => setSelectedPolicyId(e.target.value)}
              >
                {policies.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({t("eval.rulesUnit", { n: p.rules.length })})
                  </option>
                ))}
              </select>
            )}
          </div>

          {result ? (
            <div
              style={{
                padding: 12,
                borderRadius: "var(--r)",
                border: `1px solid ${result.passed ? "#2e7d32" : "var(--danger, #c62828)"}`,
                background: "var(--surface)",
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span className={`tag ${result.passed ? "success" : "danger"}`}>
                  {result.passed
                    ? t("eval.passTag")
                    : t("eval.failTag", { n: result.findings.length })}
                </span>
              </div>

              {result.findings.map((f, idx) => (
                <div
                  key={`${f.ruleId}-${idx}`}
                  style={{
                    padding: "8px 10px",
                    borderRadius: 6,
                    background: "var(--bg)",
                    fontSize: 12.5,
                  }}
                >
                  <div>
                    <strong>{f.ruleId}</strong> · {f.whatHappened}
                  </div>
                  <div style={{ color: "var(--muted)", marginTop: 3 }}>{f.whyWrong}</div>
                </div>
              ))}


            </div>
          ) : null}

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
            <button type="button" className="btn small" onClick={onClose}>
              {t("eval.close")}
            </button>
            <button
              type="button"
              className="btn primary small"
              disabled={running || !selectedPolicyId || policies.length === 0}
              onClick={() => void handleRun()}
            >
              {running ? t("eval.running") : t("eval.run")}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
