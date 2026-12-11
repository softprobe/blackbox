import { useEffect, useState } from "react";
import {
  disconnectSlack,
  fetchSlackChannels,
  fetchSlackIntegration,
  startSlackOAuth,
  updateSlackDefaultChannel,
  type SlackChannelOption,
  type SlackIntegrationStatus,
} from "./api";
import { SlackMark } from "./brand/SlackMark";

type IntegrationsViewProps = {
  workspaceId: string;
};

type ModalKind = "setup" | "manage" | null;
type SetupStep = "invite" | "channel";

export function IntegrationsView({ workspaceId }: IntegrationsViewProps) {
  const [status, setStatus] = useState<SlackIntegrationStatus | null>(null);
  const [channels, setChannels] = useState<SlackChannelOption[]>([]);
  const [selectedChannelId, setSelectedChannelId] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshingChannels, setRefreshingChannels] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modal, setModal] = useState<ModalKind>(null);
  const [setupStep, setSetupStep] = useState<SetupStep>("invite");
  const [justConnected, setJustConnected] = useState(false);

  const connected = status?.status === "connected";
  const needsDefault = connected && !status?.default_channel_id;

  async function loadChannels(ws: string): Promise<SlackChannelOption[]> {
    try {
      const items = await fetchSlackChannels(ws);
      setChannels(items);
      return items;
    } catch {
      setChannels([]);
      return [];
    }
  }

  async function refresh(opts?: { openSetupIfNeeded?: boolean }) {
    if (!workspaceId) return;
    setLoading(true);
    setError(null);
    try {
      const next = await fetchSlackIntegration(workspaceId);
      setStatus(next);
      setSelectedChannelId(next.default_channel_id ?? "");
      let items: SlackChannelOption[] = [];
      if (next.status === "connected") {
        items = await loadChannels(workspaceId);
      } else {
        setChannels([]);
      }

      // Connected but no default channel → always open setup (post-OAuth or revisit).
      if (
        opts?.openSetupIfNeeded &&
        next.status === "connected" &&
        !next.default_channel_id
      ) {
        setJustConnected(true);
        setSetupStep(items.length > 0 ? "channel" : "invite");
        setModal("setup");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStatus(null);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh({ openSetupIfNeeded: true });
  }, [workspaceId]);

  useEffect(() => {
    // Surface OAuth errors; success relies on missing default_channel above.
    const params = new URLSearchParams(window.location.search);
    const slack = params.get("slack");
    if (slack !== "error" && slack !== "connected") return;
    if (slack === "error") {
      setError(params.get("reason") || "Slack authorization failed");
    }
    params.delete("slack");
    params.delete("reason");
    const next = `${window.location.pathname}?${params.toString()}`.replace(/\?$/, "");
    window.history.replaceState({}, "", next || `${window.location.pathname}?tab=integrations`);
  }, []);

  async function handleConnect() {
    setBusy(true);
    setError(null);
    try {
      const { authorizeUrl } = await startSlackOAuth(workspaceId);
      window.location.href = authorizeUrl;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  async function handleDisconnect() {
    setBusy(true);
    setError(null);
    try {
      await disconnectSlack(workspaceId);
      setModal(null);
      setJustConnected(false);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleRefreshChannels() {
    if (!workspaceId) return;
    setRefreshingChannels(true);
    setError(null);
    try {
      const items = await loadChannels(workspaceId);
      if (items.length > 0 && setupStep === "invite") {
        setSetupStep("channel");
      }
      if (!selectedChannelId && items[0]) {
        setSelectedChannelId(items[0].id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshingChannels(false);
    }
  }

  async function handleSaveDefault() {
    if (!selectedChannelId) return;
    setSaving(true);
    setError(null);
    try {
      const channel = channels.find((c) => c.id === selectedChannelId);
      const next = await updateSlackDefaultChannel(workspaceId, {
        default_channel_id: selectedChannelId,
        default_channel_name: channel?.name ?? null,
      });
      setStatus(next);
      setJustConnected(false);
      setModal(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  function openSetup() {
    setSetupStep(channels.length > 0 ? "channel" : "invite");
    setModal("setup");
  }

  function openManage() {
    setModal("manage");
  }

  function closeModal() {
    setModal(null);
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Integrations</h1>
          <div className="page-sub">
            Manage shared connections used by Softprobe. Slack channels are configured per Agent;
            set a workspace default here as fallback.
          </div>
        </div>
      </div>

      {error ? (
        <div className="errbar" role="alert">
          <span className="errbar__t">Slack</span>
          <span className="errbar__d">{error}</span>
        </div>
      ) : null}

      <div className="section-head">
        <h2>Slack</h2>
        <span>workspace connection</span>
      </div>

      <div className="integration-list">
        <div className="integration">
          <div className="integration-icon slack-mark">
            <SlackMark className="slack-mark__svg" />
          </div>
          <div>
            <h3>Slack</h3>
            <p>
              {loading
                ? "Loading…"
                : connected
                  ? (
                    <>
                      Workspace: <strong>{status?.team_name || status?.team_id || "Connected"}</strong>
                      <br />
                      Default channel:{" "}
                      <strong>
                        {status?.default_channel_name
                          ? `#${status.default_channel_name}`
                          : status?.default_channel_id || "Not set"}
                      </strong>
                      {needsDefault ? (
                        <>
                          <br />
                          <span style={{ color: "var(--muted)" }}>
                            Finish setup to choose where Findings are posted.
                          </span>
                        </>
                      ) : null}
                    </>
                  )
                  : "Connect Softprobe to your Slack workspace to send Findings alerts."}
            </p>
          </div>
          <div className="integration-data">
            <span className={`tag ${connected ? (needsDefault ? "warning" : "success") : "warning"}`}>
              {loading ? "…" : connected ? (needsDefault ? "Setup needed" : "Connected") : "Not connected"}
            </span>
            {connected && status?.installed_at ? (
              <>
                <br />
                connected {new Date(status.installed_at).toLocaleDateString()}
              </>
            ) : null}
          </div>
          <div style={{ display: "flex", gap: 7, flexWrap: "wrap" }}>
            {connected ? (
              <>
                {needsDefault ? (
                  <button type="button" className="btn primary small" onClick={openSetup}>
                    Finish setup
                  </button>
                ) : null}
                <button type="button" className="btn small" onClick={openManage}>
                  Manage connection
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn primary small"
                disabled={busy || !workspaceId || loading}
                onClick={() => void handleConnect()}
              >
                {busy ? "Redirecting…" : "Connect Slack"}
              </button>
            )}
          </div>
        </div>
      </div>

      {modal === "setup" && connected ? (
        <>
          <div className="backdrop open" onClick={closeModal} />
          <div className="modal open" role="dialog" aria-modal="true" style={{ maxWidth: 520 }}>
            <div className="modal-head">
              <div>
                <div className="caps">Slack setup</div>
                <h2 style={{ marginTop: 4 }}>
                  {justConnected ? "Softprobe is connected" : "Finish Slack setup"}
                </h2>
              </div>
              <button
                type="button"
                className="icon-btn"
                style={{ marginLeft: "auto" }}
                onClick={closeModal}
              >
                ×
              </button>
            </div>
            <div className="modal-body">
              <div
                style={{
                  display: "flex",
                  gap: 8,
                  marginBottom: 16,
                  fontSize: 12,
                  color: "var(--muted)",
                }}
              >
                <span className={setupStep === "invite" ? "tag warning" : "tag success"}>
                  1. Invite
                </span>
                <span className={setupStep === "channel" ? "tag warning" : "tag"}>
                  2. Default channel
                </span>
              </div>

              {setupStep === "invite" ? (
                <>
                  <p style={{ marginTop: 0, lineHeight: 1.5 }}>
                    Softprobe can only post in channels it has been invited to. In Slack:
                  </p>
                  <ol style={{ margin: "0 0 14px", paddingLeft: 20, lineHeight: 1.6, fontSize: 14 }}>
                    <li>Open the channel that should receive Findings (for example <code>#agent-alerts</code>).</li>
                    <li>
                      Type <code>/invite @Softprobe</code> and send, or use channel details → Integrations →
                      Add apps.
                    </li>
                    <li>Come back here and refresh the channel list.</li>
                  </ol>
                  {channels.length > 0 ? (
                    <p className="field-help" style={{ marginBottom: 12 }}>
                      Softprobe can already see {channels.length} channel
                      {channels.length === 1 ? "" : "s"}. Continue to pick a default, or invite more
                      first.
                    </p>
                  ) : (
                    <p className="field-help" style={{ marginBottom: 12 }}>
                      No channels yet — invite Softprobe, then refresh.
                    </p>
                  )}
                </>
              ) : (
                <>
                  <p style={{ marginTop: 0, lineHeight: 1.5 }}>
                    Choose the workspace default channel for Findings. Agents can override this later.
                  </p>
                  <div className="field" style={{ marginBottom: 12 }}>
                    <label htmlFor="setupDefaultSlackChannel" className="signup-label">
                      Default Findings channel
                    </label>
                    <select
                      id="setupDefaultSlackChannel"
                      className="signup-input"
                      value={selectedChannelId}
                      onChange={(e) => setSelectedChannelId(e.target.value)}
                    >
                      <option value="">Select a channel</option>
                      {channels.map((ch) => (
                        <option key={ch.id} value={ch.id}>
                          #{ch.name}
                        </option>
                      ))}
                    </select>
                    {channels.length === 0 ? (
                      <small className="field-help">
                        Still empty — go back and invite Softprobe, then refresh.
                      </small>
                    ) : (
                      <small className="field-help">
                        Missing a channel? Invite Softprobe in Slack, then refresh the list.
                      </small>
                    )}
                  </div>
                </>
              )}
            </div>
            <div className="modal-foot" style={{ flexWrap: "wrap", gap: 8 }}>
              <button
                type="button"
                className="btn"
                disabled={refreshingChannels}
                onClick={() => void handleRefreshChannels()}
              >
                {refreshingChannels ? "Refreshing…" : "Refresh channels"}
              </button>
              {setupStep === "channel" ? (
                <button type="button" className="btn" onClick={() => setSetupStep("invite")}>
                  ← Back
                </button>
              ) : null}
              {setupStep === "invite" ? (
                <button
                  type="button"
                  className="btn primary"
                  disabled={channels.length === 0}
                  onClick={() => setSetupStep("channel")}
                >
                  Continue
                </button>
              ) : (
                <button
                  type="button"
                  className="btn primary"
                  disabled={saving || !selectedChannelId}
                  onClick={() => void handleSaveDefault()}
                >
                  {saving ? "Saving…" : "Save default channel"}
                </button>
              )}
            </div>
          </div>
        </>
      ) : null}

      {modal === "manage" && connected ? (
        <>
          <div className="backdrop open" onClick={closeModal} />
          <div className="modal open" role="dialog" aria-modal="true" style={{ maxWidth: 480 }}>
            <div className="modal-head">
              <div>
                <div className="caps">Workspace connection</div>
                <h2 style={{ marginTop: 4 }}>
                  Slack · {status?.team_name || status?.team_id || "Connected"}
                </h2>
              </div>
              <button
                type="button"
                className="icon-btn"
                style={{ marginLeft: "auto" }}
                onClick={closeModal}
              >
                ×
              </button>
            </div>
            <div className="modal-body">
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  border: "1px solid var(--border-soft)",
                  background: "var(--surface-2)",
                  padding: "10px 12px",
                  borderRadius: 2,
                  marginBottom: 14,
                }}
              >
                <span className={`tag ${needsDefault ? "warning" : "success"}`}>
                  {needsDefault ? "Setup needed" : "Connected"}
                </span>
                <span style={{ fontSize: 12 }}>
                  {status?.bot_token_prefix
                    ? `Bot token ${status.bot_token_prefix}`
                    : "Softprobe bot installed"}
                </span>
              </div>

              <div className="field" style={{ marginBottom: 12 }}>
                <label htmlFor="defaultSlackChannel" className="signup-label">
                  Default Findings channel
                </label>
                <select
                  id="defaultSlackChannel"
                  className="signup-input"
                  value={selectedChannelId}
                  onChange={(e) => setSelectedChannelId(e.target.value)}
                >
                  <option value="">Select a channel</option>
                  {channels.map((ch) => (
                    <option key={ch.id} value={ch.id}>
                      #{ch.name}
                    </option>
                  ))}
                </select>
                <small className="field-help">
                  Invite Softprobe in Slack first, then refresh if a channel is missing.
                </small>
              </div>

              <p style={{ color: "var(--muted)", fontSize: 12, lineHeight: 1.5, margin: 0 }}>
                Reconnect if Slack access is revoked or bot app scopes are updated in your
                workspace.
              </p>
            </div>
            <div className="modal-foot" style={{ flexWrap: "wrap", gap: 8 }}>
              <button
                type="button"
                className="btn"
                disabled={refreshingChannels}
                onClick={() => void handleRefreshChannels()}
              >
                {refreshingChannels ? "Refreshing…" : "Refresh channels"}
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void handleDisconnect()}
              >
                {busy ? "Working…" : "Disconnect"}
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void handleConnect()}
              >
                Reconnect
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={saving || !selectedChannelId}
                onClick={() => void handleSaveDefault()}
              >
                {saving ? "Saving…" : "Save default channel"}
              </button>
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}
