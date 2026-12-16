import { useEffect, useRef, useState } from "react";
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
import { useT } from "./i18n";

type IntegrationsViewProps = {
  workspaceId: string;
};

type ModalKind = "setup" | "manage" | null;
type SetupStep = "invite" | "channel";

export function IntegrationsView({ workspaceId }: IntegrationsViewProps) {
  const t = useT();
  const tRef = useRef(t);
  tRef.current = t;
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
      setError(params.get("reason") || tRef.current("int.slackAuthFailed"));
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
          <h1>{t("int.title")}</h1>
          <div className="page-sub">{t("int.sub")}</div>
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
        <span>{t("int.slackWsConn")}</span>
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
                ? t("ui.loading")
                : connected
                  ? (
                    <>
                      {t("int.slackWorkspace")}<strong>{status?.team_name || status?.team_id || t("int.statusConnected")}</strong>
                      <br />
                      {t("int.slackDefaultChannel")}
                      <strong>
                        {status?.default_channel_name
                          ? `#${status.default_channel_name}`
                          : status?.default_channel_id || t("ui.notSet")}
                      </strong>
                      {needsDefault ? (
                        <>
                          <br />
                          <span style={{ color: "var(--muted)" }}>
                            {t("int.slackFinishHint")}
                          </span>
                        </>
                      ) : null}
                    </>
                  )
                  : t("int.slackConnectDesc")}
            </p>
          </div>
          <div className="integration-data">
            <span className={`tag ${connected ? (needsDefault ? "warning" : "success") : "warning"}`}>
              {loading ? "…" : connected ? (needsDefault ? t("int.statusSetupNeeded") : t("int.statusConnected")) : t("int.statusNotConnected")}
            </span>
            {connected && status?.installed_at ? (
              <>
                <br />
                {t("int.connectedOn", { date: new Date(status.installed_at).toLocaleDateString() })}
              </>
            ) : null}
          </div>
          <div style={{ display: "flex", gap: 7, flexWrap: "wrap" }}>
            {connected ? (
              <>
                {needsDefault ? (
                  <button type="button" className="btn primary small" onClick={openSetup}>
                    {t("int.finishSetup")}
                  </button>
                ) : null}
                <button type="button" className="btn small" onClick={openManage}>
                  {t("int.manageConn")}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn primary small"
                disabled={busy || !workspaceId || loading}
                onClick={() => void handleConnect()}
              >
                {busy ? t("int.redirecting") : t("int.connectSlack")}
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
                <div className="caps">{t("int.setupCap")}</div>
                <h2 style={{ marginTop: 4 }}>
                  {justConnected ? t("int.setupConnectedTitle") : t("int.setupFinishTitle")}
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
                  {t("int.stepInvite")}
                </span>
                <span className={setupStep === "channel" ? "tag warning" : "tag"}>
                  {t("int.stepChannel")}
                </span>
              </div>

              {setupStep === "invite" ? (
                <>
                  <p style={{ marginTop: 0, lineHeight: 1.5 }}>{t("int.inviteIntro")}</p>
                  <ol style={{ margin: "0 0 14px", paddingLeft: 20, lineHeight: 1.6, fontSize: 14 }}>
                    <li>{t("int.inviteLi1Before")}<code>#agent-alerts</code>{t("int.inviteLi1After")}</li>
                    <li>
                      {t("int.inviteLi2Before")}<code>/invite @Softprobe</code>{t("int.inviteLi2After")}
                    </li>
                    <li>{t("int.inviteLi3")}</li>
                  </ol>
                  {channels.length > 0 ? (
                    <p className="field-help" style={{ marginBottom: 12 }}>
                      {t("int.channelsSeen", { n: channels.length })}
                    </p>
                  ) : (
                    <p className="field-help" style={{ marginBottom: 12 }}>
                      {t("int.noChannelsYet")}
                    </p>
                  )}
                </>
              ) : (
                <>
                  <p style={{ marginTop: 0, lineHeight: 1.5 }}>{t("int.channelIntro")}</p>
                  <div className="field" style={{ marginBottom: 12 }}>
                    <label htmlFor="setupDefaultSlackChannel" className="signup-label">
                      {t("int.defaultChannelLabel")}
                    </label>
                    <select
                      id="setupDefaultSlackChannel"
                      className="signup-input"
                      value={selectedChannelId}
                      onChange={(e) => setSelectedChannelId(e.target.value)}
                    >
                      <option value="">{t("int.selectChannel")}</option>
                      {channels.map((ch) => (
                        <option key={ch.id} value={ch.id}>
                          #{ch.name}
                        </option>
                      ))}
                    </select>
                    {channels.length === 0 ? (
                      <small className="field-help">{t("int.stillEmpty")}</small>
                    ) : (
                      <small className="field-help">{t("int.missingChannelHint")}</small>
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
                {refreshingChannels ? t("ui.refreshing") : t("int.refreshChannels")}
              </button>
              {setupStep === "channel" ? (
                <button type="button" className="btn" onClick={() => setSetupStep("invite")}>
                  {t("ui.back")}
                </button>
              ) : null}
              {setupStep === "invite" ? (
                <button
                  type="button"
                  className="btn primary"
                  disabled={channels.length === 0}
                  onClick={() => setSetupStep("channel")}
                >
                  {t("ui.continue")}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn primary"
                  disabled={saving || !selectedChannelId}
                  onClick={() => void handleSaveDefault()}
                >
                  {saving ? t("ui.saving") : t("int.saveDefaultChannel")}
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
                <div className="caps">{t("int.manageCap")}</div>
                <h2 style={{ marginTop: 4 }}>
                  Slack · {status?.team_name || status?.team_id || t("int.statusConnected")}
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
                  {needsDefault ? t("int.statusSetupNeeded") : t("int.statusConnected")}
                </span>
                <span style={{ fontSize: 12 }}>
                  {status?.bot_token_prefix
                    ? t("int.botTokenPrefix", { prefix: status.bot_token_prefix })
                    : t("int.botInstalled")}
                </span>
              </div>

              <div className="field" style={{ marginBottom: 12 }}>
                <label htmlFor="defaultSlackChannel" className="signup-label">
                  {t("int.defaultChannelLabel")}
                </label>
                <select
                  id="defaultSlackChannel"
                  className="signup-input"
                  value={selectedChannelId}
                  onChange={(e) => setSelectedChannelId(e.target.value)}
                >
                  <option value="">{t("int.selectChannel")}</option>
                  {channels.map((ch) => (
                    <option key={ch.id} value={ch.id}>
                      #{ch.name}
                    </option>
                  ))}
                </select>
                <small className="field-help">{t("int.inviteFirstHint")}</small>
              </div>

              <p style={{ color: "var(--muted)", fontSize: 12, lineHeight: 1.5, margin: 0 }}>
                {t("int.reconnectHint")}
              </p>
            </div>
            <div className="modal-foot" style={{ flexWrap: "wrap", gap: 8 }}>
              <button
                type="button"
                className="btn"
                disabled={refreshingChannels}
                onClick={() => void handleRefreshChannels()}
              >
                {refreshingChannels ? t("ui.refreshing") : t("int.refreshChannels")}
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void handleDisconnect()}
              >
                {busy ? t("ui.working") : t("int.disconnect")}
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void handleConnect()}
              >
                {t("int.reconnect")}
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={saving || !selectedChannelId}
                onClick={() => void handleSaveDefault()}
              >
                {saving ? t("ui.saving") : t("int.saveDefaultChannel")}
              </button>
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}
