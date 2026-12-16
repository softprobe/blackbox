import { useEffect, useRef, useState } from "react";
import type { AgentRecord, PolicyRecord } from "./productData";
import { fetchPolicies, fetchSlackChannels, fetchSlackIntegration, updateAgentApi, updatePolicyApi, upsertAgentApi, type SlackChannelOption } from "./api";
import { planAgentPolicyChanges, policyAppliesToAgent } from "./agentPolicyAssignments";
import { CopyButton } from "./CopyButton";
import { ProductDialog } from "./ProductDialog";
import { copyAgentIngestionKey, copyWorkspaceIngestionKey } from "./agentIngestionKey";
import { preserveAgentCaptureOnUpdate } from "./workspaceAgents";
import { useT } from "./i18n";

type IngestionKeyCopyStatus =
  | { agentId: string; state: "loading" }
  | { agentId: string; state: "copied" }
  | { agentId: string; state: "error"; message: string };

type AgentsViewProps = {
  agents: AgentRecord[];
  workspaceId?: string;
  loadError?: string | null;
  onUpdateAgents: React.Dispatch<React.SetStateAction<AgentRecord[]>>;
  onRefreshAgents?: () => void | Promise<void>;
  onConnectAgent: () => void;
  onConnectExistingAgent?: (agent: AgentRecord) => void;
  onDisconnect?: (id: string) => void | Promise<void>;
  onViewAgentSessions?: (agentName: string) => void;
};

export function AgentsView({ agents, workspaceId, loadError, onUpdateAgents, onRefreshAgents, onConnectAgent, onConnectExistingAgent, onDisconnect, onViewAgentSessions }: AgentsViewProps) {
  const t = useT();
  const [policies, setPolicies] = useState<PolicyRecord[]>([]);
  const [policiesLoading, setPoliciesLoading] = useState(true);
  const [policiesError, setPoliciesError] = useState("");
  const [menuId, setMenuId] = useState<string | null>(null);
  const [menuPos, setMenuPos] = useState({ top: 0, left: 0 });
  const [ingestionKeyCopyStatus, setIngestionKeyCopyStatus] = useState<IngestionKeyCopyStatus | null>(null);
  const [dialog, setDialog] = useState<{ kind: "slack" | "policies" | "disconnect"; agent: AgentRecord } | null>(null);
  const [selectedPolicies, setSelectedPolicies] = useState<Set<string>>(new Set());
  const [channels, setChannels] = useState<SlackChannelOption[]>([]);
  const [slackConnected, setSlackConnected] = useState(false);
  const [slackTeam, setSlackTeam] = useState("");
  const [channelId, setChannelId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const onRefreshAgentsRef = useRef(onRefreshAgents);
  onRefreshAgentsRef.current = onRefreshAgents;

  useEffect(() => {
    void onRefreshAgentsRef.current?.();
  }, [workspaceId]);

  async function loadPolicies() {
    setPoliciesLoading(true);
    setPoliciesError("");
    try { setPolicies(await fetchPolicies(undefined, workspaceId)); }
    catch (err) { setPoliciesError(err instanceof Error ? err.message : String(err)); }
    finally { setPoliciesLoading(false); }
  }

  useEffect(() => {
    let cancelled = false;
    setPoliciesLoading(true);
    void fetchPolicies(undefined, workspaceId).then((data) => { if (!cancelled) setPolicies(data); })
      .catch((err) => { if (!cancelled) setPoliciesError(err instanceof Error ? err.message : String(err)); })
      .finally(() => { if (!cancelled) setPoliciesLoading(false); });
    return () => { cancelled = true; };
  }, [workspaceId]);

  useEffect(() => {
    let cancelled = false;
    void fetchSlackIntegration(workspaceId).then(async (integration) => {
      const options = integration.status === "connected" ? await fetchSlackChannels(workspaceId) : [];
      if (cancelled) return;
      setSlackConnected(integration.status === "connected");
      setSlackTeam(integration.team_name || integration.team_id || "Slack");
      setChannels(options);
    }).catch(() => { if (!cancelled) setSlackConnected(false); });
    return () => { cancelled = true; };
  }, [workspaceId]);

  useEffect(() => {
    if (!menuId) return;
    const menu = menuRef.current;
    if (menu) {
      const rect = menu.getBoundingClientRect();
      if (rect.bottom > innerHeight - 12) setMenuPos((pos) => ({ ...pos, top: Math.max(12, pos.top - rect.height - 38) }));
      menu.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
    }
    const close = () => setMenuId(null);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => { window.removeEventListener("resize", close); window.removeEventListener("scroll", close, true); };
  }, [menuId]);

  function closeDialog() {
    setDialog(null);
    triggerRef.current?.focus();
  }

  function openDialog(kind: "slack" | "policies" | "disconnect", agent: AgentRecord) {
    setMenuId(null);
    setError("");
    setChannelId(agent.slack || "");
    setSelectedPolicies(new Set(policies.filter((p) => policyAppliesToAgent(p, agent)).map((p) => p.id)));
    setDialog({ kind, agent });
  }

  async function copyIngestionKey(agent: AgentRecord): Promise<void> {
    setIngestionKeyCopyStatus({ agentId: agent.id, state: "loading" });
    try {
      if (workspaceId) {
        await copyWorkspaceIngestionKey(workspaceId);
      } else {
        await copyAgentIngestionKey(agent.id, workspaceId);
      }
      setIngestionKeyCopyStatus({ agentId: agent.id, state: "copied" });
    } catch (err) {
      setIngestionKeyCopyStatus({
        agentId: agent.id,
        state: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async function saveDialog() {
    if (!dialog || busy) return;
    setBusy(true);
    setError("");
    try {
      if (dialog.kind === "slack") {
        let updatedAgent: AgentRecord;
        try {
          const res = await updateAgentApi(undefined, dialog.agent.id, { slack: channelId || null }, workspaceId);
          updatedAgent = res.agent;
        } catch {
          const res = await upsertAgentApi(undefined, { ...dialog.agent, slack: channelId || null }, workspaceId);
          updatedAgent = res.agent;
        }
        onUpdateAgents((prev) =>
          prev.map((a) =>
            a.id === updatedAgent.id ? preserveAgentCaptureOnUpdate(a, updatedAgent) : a,
          ),
        );
      } else if (dialog.kind === "policies") {
        const changes = planAgentPolicyChanges(policies, dialog.agent, selectedPolicies);
        for (const change of changes) {
          const { policy } = await updatePolicyApi("", change.policy.id, { agents: change.agents }, workspaceId);
          setPolicies((prev) => prev.map((p) => p.id === policy.id ? policy : p));
        }
      } else {
        if (!onDisconnect) throw new Error(t("ag.disconnectUnavailable"));
        await onDisconnect(dialog.agent.id);
      }
      closeDialog();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally { setBusy(false); }
  }

  const menuAgent = agents.find((agent) => agent.id === menuId);
  const menuIngestionKeyStatus = menuAgent && ingestionKeyCopyStatus?.agentId === menuAgent.id
    ? ingestionKeyCopyStatus
    : null;
  const channelLabel = (value: string | null) => {
    if (!value) return t("ag.wsDefault");
    const channel = channels.find((item) => item.id === value);
    return channel ? `#${channel.name}` : value;
  };

  return <div className="page">
    <div className="page-head"><div><h1>{t("ag.title")}</h1><div className="page-sub">{t("ag.subBefore")}<code>agent.name</code>{t("ag.subAfter")}</div></div>
      <div className="page-head-actions"><button type="button" className="btn primary" onClick={onConnectAgent}>{t("ag.setupTelemetry")}</button></div>
    </div>
    {loadError ? <div className="errbar" role="alert">{t("ag.refreshError", { err: loadError })}</div> : null}
    {policiesError ? <div className="errbar" role="alert">{t("ag.policyLoadError", { err: policiesError })}<button type="button" className="btn small" onClick={() => void loadPolicies()}>{t("ui.retry")}</button></div> : null}
    <div className="agent-table agent-table-full">
      <div className="agent-head"><div>{t("ag.colAgent")}</div><div>{t("ag.colCapture")}</div><div>{t("ag.colPolicies")}</div><div>{t("ag.colSlack")}</div><div>{t("ag.colActions")}</div></div>
      {agents.length === 0 ? <div className="empty-state"><b>{t("ag.emptyTitle")}</b><span>{t("ag.emptySubBefore")}<code>agent.name</code>{t("ag.emptySubMid")}<code>SOFTPROBE_AGENT_NAME</code>{t("ag.emptySubAfter")}</span></div> : agents.map((agent) => {
        const assigned = policies.filter((p) => p.status !== "archived" && policyAppliesToAgent(p, agent));
        return <div className="agent-row" key={agent.id}>
          <div><div className="agent-name">{agent.name}</div><div className="agent-sub">{agent.id} · {agent.framework} · {agent.environment}</div></div>
          <div>{agent.capture === "receiving" ? <><div className="capture-primary">{t("ag.receiving")}</div>{agent.lastCapture ? <span className="capture-meta">{t("ag.lastCapture", { time: agent.lastCapture })}</span> : null}</> : <span className={`tag ${agent.capture === "disconnected" ? "neutral" : "warning"}`}>{agent.capture === "disconnected" ? t("ag.disconnected") : t("ag.awaitingSession")}</span>}</div>
          <div className="agent-policy-list">{policiesLoading ? t("ui.loading") : policiesError ? t("ui.unavailable") : assigned.length ? <>{assigned.slice(0, 2).map((p) => <span className="agent-policy-name" key={p.id}>{p.name}</span>)}{assigned.length > 2 ? <span className="policy-overflow-label" title={assigned.slice(2).map((p) => p.name).join(", ")}>{t("ag.moreCount", { n: assigned.length - 2 })}</span> : null}</> : <span className="agent-policy-empty">{t("ag.noPoliciesAssigned")}</span>}</div>
          <div className={`slack-channel${agent.slack ? "" : " muted"}`}>{channelLabel(agent.slack)}</div>
          <div><button type="button" className="agent-actions-button" aria-label={t("ag.actionsForAria", { name: agent.name })} aria-haspopup="menu" aria-expanded={menuId === agent.id}
            onClick={(event) => {
              const button = event.currentTarget;
              triggerRef.current = button;
              const rect = button.getBoundingClientRect();
              setIngestionKeyCopyStatus(null);
              setMenuPos({ top: rect.bottom + 6, left: Math.max(12, Math.min(innerWidth - 242, rect.right - 230)) });
              setMenuId(menuId === agent.id ? null : agent.id);
            }}>•••</button></div>
        </div>;
      })}
    </div>
    {menuAgent ? <>
      <div className="agent-menu-backdrop" onClick={() => setMenuId(null)} />
      <div ref={menuRef} className="agent-actions-menu" role="menu" style={menuPos} onKeyDown={(event) => {
        const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
        if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
          event.preventDefault();
          const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
          const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (at + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
          buttons[next]?.focus();
        } else if (event.key === "Escape" || event.key === "Tab") {
          setMenuId(null);
          if (event.key === "Escape") { event.preventDefault(); triggerRef.current?.focus(); }
        }
      }}>
        <button type="button" role="menuitem" disabled={!onViewAgentSessions} onClick={() => { setMenuId(null); onViewAgentSessions?.(menuAgent.name); }}>{t("ag.viewSessions")}</button>
        <button type="button" role="menuitem" onClick={() => openDialog("slack", menuAgent)}>{t("ag.manageSlack")}</button>
        <button type="button" role="menuitem" disabled={policiesLoading || !!policiesError} onClick={() => openDialog("policies", menuAgent)}>{t("ag.managePolicies")}</button>
        <button type="button" role="menuitem" className="agent-copy-action" disabled={menuIngestionKeyStatus?.state === "loading"} onClick={() => void copyIngestionKey(menuAgent)}>
          {menuIngestionKeyStatus?.state === "loading" ? t("ag.loadingKey") : menuIngestionKeyStatus?.state === "copied" ? t("ui.copied") : t("ag.copyKey")}
        </button>
        {menuIngestionKeyStatus?.state === "error" ? <div className="copy-error" role="status">{t("ag.copyKeyError", { err: menuIngestionKeyStatus.message })}</div> : null}
        <CopyButton text={menuAgent.id} label={t("ag.copyAgentId")} className="agent-copy-action" role="menuitem" />
        <div className="agent-action-divider" />
        <button type="button" role="menuitem" disabled={!onConnectExistingAgent} onClick={() => { setMenuId(null); onConnectExistingAgent?.(menuAgent); }}>{menuAgent.capture === "disconnected" ? t("ag.reconnectCapture") : menuAgent.capture === "setup-required" ? t("ag.continueSetup") : t("ag.connectAnother")}</button>
        {menuAgent.capture !== "disconnected" ? <button type="button" role="menuitem" className="danger-action" disabled={!onDisconnect} onClick={() => openDialog("disconnect", menuAgent)}>{t("int.disconnect")}</button> : null}
      </div>
    </> : null}
    {dialog ? <ProductDialog title={dialog.kind === "disconnect" ? t("ag.disconnectTitle", { name: dialog.agent.name }) : dialog.kind === "policies" ? t("ag.policiesDialogTitle", { name: dialog.agent.name }) : t("ag.slackDialogTitle", { name: dialog.agent.name })} onClose={closeDialog} busy={busy}
      footer={<><button type="button" className="btn" disabled={busy} onClick={closeDialog}>{t("ui.cancel")}</button><button type="button" className={`btn ${dialog.kind === "disconnect" ? "danger-button" : "primary"}`} disabled={busy || (dialog.kind === "slack" && !slackConnected)} onClick={() => void saveDialog()}>{busy ? t("ui.saving") : dialog.kind === "disconnect" ? t("int.disconnect") : dialog.kind === "slack" ? t("ag.saveChannel") : t("ag.saveAssignments")}</button></>}>
      {error ? <div className="errbar" role="alert">{error}</div> : null}
      {dialog.kind === "slack" ? <>
        <p className="modal-intro">{slackConnected ? t("ag.slackWsLabel", { team: slackTeam }) : t("ag.connectSlackFirst")}</p>
        <div className="field"><label htmlFor="agent-slack-channel">{t("ag.colSlack")}</label><select id="agent-slack-channel" className="input" value={channelId} disabled={busy || !slackConnected} onChange={(e) => setChannelId(e.target.value)}>
          <option value="">{t("ag.wsDefault")}</option>
          {channelId && !channels.some((channel) => channel.id === channelId) ? <option value={channelId}>{t("ag.currentlyAssigned", { id: channelId })}</option> : null}
          {channels.map((channel) => <option key={channel.id} value={channel.id}>#{channel.name}</option>)}
        </select><small className="field-help">{t("ag.slackChannelHelp")}</small></div>
      </> : dialog.kind === "policies" ? <>
        <div className="agent-checklist">{policies.filter((p) => p.status !== "archived").map((p) => <label key={p.id}><input type="checkbox" checked={selectedPolicies.has(p.id)} disabled={busy || p.agents.length === 0} onChange={(e) => setSelectedPolicies((prev) => { const next = new Set(prev); if (e.target.checked) next.add(p.id); else next.delete(p.id); return next; })} />{p.name}{p.agents.length === 0 ? t("ag.allAgentsTag") : ""}</label>)}</div>
        {policies.length === 0 ? <p>{t("ag.noPoliciesAvail")}</p> : null}
        <p className="field-help">{t("ag.policiesHelp")}</p>
      </> : <><p>{t("ag.disconnectWarn", { name: dialog.agent.name })}</p><div className="brief-intro"><b>{t("ag.histRemainsTitle")}</b><br />{t("ag.histRemainsBody")}</div></>}
    </ProductDialog> : null}
  </div>;
}
