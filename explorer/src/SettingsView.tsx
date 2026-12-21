// Backend URLs and service tokens are deployment configuration, not Explorer user settings.

import { useEffect, useState, type FormEvent } from "react";

import {
  approvePromotionRecommendation,
  fetchPromotionRecommendations,
  loadAuthorId,
  saveAuthorId,
  type ActivePromotedColumn,
  type AttributePromotionRecommendation,
} from "./api";
import {
  cacheWorkspaceIngestionKey,
  createWorkspaceIngestionKey,
  listWorkspaceIngestionKeys,
  revealWorkspaceIngestionKey,
  revokeWorkspaceIngestionKey,
  rotateWorkspaceIngestionKey,
} from "./auth/workspaces";
import type { WorkspaceIngestionKeyRecord } from "./workspaceGateway";
import { useLang, useT, type Lang } from "./i18n";
import type { WorkspaceView } from "./auth/workspaceView";
import { AccountDeletionPanel } from "./AccountDeletionPanel";

type Props = {
  theme: "light" | "dark" | null;
  onThemeChange: (t: "light" | "dark" | null) => void;
  dense: boolean;
  onDenseChange: (v: boolean) => void;
  onShowShortcuts: () => void;
  onBack: () => void;
  workspace: WorkspaceView | null;
  onDeleteWorkspace: () => Promise<void>;
  onDeleteAccount: () => Promise<void>;
};

export function SettingsView({
  theme, onThemeChange, dense, onDenseChange,
  onShowShortcuts, onBack, workspace, onDeleteWorkspace, onDeleteAccount,
}: Props) {
  const t = useT();
  const { lang, setLang } = useLang();
  const [authorId, setAuthorId] = useState(() => loadAuthorId());
  const [confirmWorkspaceName, setConfirmWorkspaceName] = useState("");
  const [workspaceError, setWorkspaceError] = useState("");
  const [workspaceBusy, setWorkspaceBusy] = useState(false);
  const [keysLoading, setKeysLoading] = useState(false);
  const [keysError, setKeysError] = useState("");
  const [keysList, setKeysList] = useState<WorkspaceIngestionKeyRecord[]>([]);
  const [newKeyName, setNewKeyName] = useState("");
  const [creatingKey, setCreatingKey] = useState(false);
  const [keyActionId, setKeyActionId] = useState<string | null>(null);
  const [revealedKeySecrets, setRevealedKeySecrets] = useState<Record<string, string>>({});
  const [copiedKeyId, setCopiedKeyId] = useState<string | null>(null);
  const [promoLoading, setPromoLoading] = useState(false);
  const [promoError, setPromoError] = useState("");
  const [promoActive, setPromoActive] = useState<ActivePromotedColumn[]>([]);
  const [promoList, setPromoList] = useState<AttributePromotionRecommendation[]>([]);
  const [approvingKey, setApprovingKey] = useState<string | null>(null);

  const canManageKeys = workspace?.role !== "viewer";

  async function refreshWorkspaceKeys(workspaceId: string) {
    setKeysLoading(true);
    setKeysError("");
    try {
      const res = await listWorkspaceIngestionKeys(workspaceId);
      setKeysList(res.keys ?? []);
    } catch (err) {
      setKeysError(err instanceof Error ? err.message : "Failed to load Workspace Ingestion Keys");
    } finally {
      setKeysLoading(false);
    }
  }

  async function refreshPromotions(workspaceId?: string) {
    setPromoLoading(true);
    setPromoError("");
    try {
      const res = await fetchPromotionRecommendations(workspaceId);
      setPromoActive(res.activeColumns ?? []);
      setPromoList(res.recommendations ?? []);
    } catch (err) {
      setPromoError(err instanceof Error ? err.message : "Failed to load promotion recommendations");
    } finally {
      setPromoLoading(false);
    }
  }

  useEffect(() => {
    if (!workspace?.id) return;
    void refreshWorkspaceKeys(workspace.id);
    void refreshPromotions(workspace.id);
  }, [workspace?.id]);

  async function handleCopyKey(item: WorkspaceIngestionKeyRecord) {
    if (!workspace?.id) return;
    setKeyActionId(item.keyId);
    setKeysError("");
    try {
      const existingSecret = revealedKeySecrets[item.keyId];
      const secret = existingSecret ?? (await revealWorkspaceIngestionKey(workspace.id, item.keyId)).ingestionKey;
      setRevealedKeySecrets((prev) => ({ ...prev, [item.keyId]: secret }));
      if (item.isDefault) cacheWorkspaceIngestionKey(workspace.id, secret);
      await navigator.clipboard?.writeText(secret);
      setCopiedKeyId(item.keyId);
      window.setTimeout(() => {
        setCopiedKeyId((current) => (current === item.keyId ? null : current));
      }, 1500);
    } catch (err) {
      setKeysError(err instanceof Error ? err.message : "Failed to copy Ingestion Key");
    } finally {
      setKeyActionId(null);
    }
  }

  async function handleCreateKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!workspace?.id || !canManageKeys) return;
    const trimmed = newKeyName.trim();
    if (!trimmed) return;
    setCreatingKey(true);
    setKeysError("");
    try {
      const created = await createWorkspaceIngestionKey(workspace.id, trimmed);
      setNewKeyName("");
      setRevealedKeySecrets((prev) => ({ ...prev, [created.key.keyId]: created.ingestionKey }));
      await refreshWorkspaceKeys(workspace.id);
    } catch (err) {
      setKeysError(err instanceof Error ? err.message : "Failed to create Ingestion Key");
    } finally {
      setCreatingKey(false);
    }
  }

  async function handleRotateKey(item: WorkspaceIngestionKeyRecord) {
    if (!workspace?.id || !canManageKeys) return;
    setKeyActionId(item.keyId);
    setKeysError("");
    try {
      const rotated = await rotateWorkspaceIngestionKey(workspace.id, item.keyId);
      setRevealedKeySecrets((prev) => ({ ...prev, [rotated.key.keyId]: rotated.ingestionKey }));
      if (rotated.key.isDefault) cacheWorkspaceIngestionKey(workspace.id, rotated.ingestionKey);
      await refreshWorkspaceKeys(workspace.id);
    } catch (err) {
      setKeysError(err instanceof Error ? err.message : "Failed to rotate Ingestion Key");
    } finally {
      setKeyActionId(null);
    }
  }

  async function handleRevokeKey(item: WorkspaceIngestionKeyRecord) {
    if (!workspace?.id || !canManageKeys) return;
    setKeyActionId(item.keyId);
    setKeysError("");
    try {
      await revokeWorkspaceIngestionKey(workspace.id, item.keyId);
      await refreshWorkspaceKeys(workspace.id);
    } catch (err) {
      setKeysError(err instanceof Error ? err.message : "Failed to revoke Ingestion Key");
    } finally {
      setKeyActionId(null);
    }
  }

  async function handleApprovePromotion(item: AttributePromotionRecommendation) {
    const itemId = `${item.table}:${item.source}:${item.attributeKey}`;
    setApprovingKey(itemId);
    setPromoError("");
    try {
      await approvePromotionRecommendation(
        {
          table: item.table,
          source: item.source,
          attributeKey: item.attributeKey,
          columnName: item.columnName,
          dataType: item.dataType,
        },
        workspace?.id,
      );
      await refreshPromotions(workspace?.id);
    } catch (err) {
      setPromoError(err instanceof Error ? err.message : "Failed to apply attribute promotion");
    } finally {
      setApprovingKey(null);
    }
  }

  async function submitWorkspaceDeletion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setWorkspaceError("");
    setWorkspaceBusy(true);
    try {
      await onDeleteWorkspace();
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : t("set.wsDel.error"));
      setWorkspaceBusy(false);
    }
  }

  return (
    <div className="settings">
      <div className="statebar">
        <button className="statebar__back" onClick={onBack}>← {t("err.backToList")}</button>
      </div>

      <h1 className="settings__h1">{t("set.title")}</h1>

      <section className="settings__sec">
        <h2 className="settings__h2">{t("set.appearance")}</h2>

        <div className="settings__row">
          <div className="settings__label">
            <span>{t("set.theme")}</span>
            <span className="settings__hint">{t("set.themeHint")}</span>
          </div>
          <div className="seg" role="group">
            {([["light", "set.light"], ["dark", "set.dark"], [null, "set.system"]] as const).map(
              ([v, key]) => (
                <button key={key} type="button" className="seg__item"
                  aria-pressed={theme === v} onClick={() => onThemeChange(v)}>
                  {t(key)}
                </button>
              ),
            )}
          </div>
        </div>

        <div className="settings__row">
          <div className="settings__label"><span>{t("set.lang")}</span></div>
          <div className="seg" role="group">
            {(["zh", "en"] as Lang[]).map((l) => (
              <button key={l} type="button" className="seg__item"
                aria-pressed={lang === l} onClick={() => setLang(l)}>
                {l === "zh" ? "中文" : "English"}
              </button>
            ))}
          </div>
        </div>

        <div className="settings__row">
          <div className="settings__label">
            <span>{t("shell.keys")}</span>
            <span className="settings__hint">{t("set.keysHint")}</span>
          </div>
          <button className="btn btn--sm" onClick={onShowShortcuts}>{t("set.keysOpen")}</button>
        </div>

        <div className="settings__row">
          <div className="settings__label">
            <span>{t("set.density")}</span>
            <span className="settings__hint">{t("set.densityHint")}</span>
          </div>
          <div className="seg" role="group">
            {([[false, "set.comfortable"], [true, "set.compact"]] as const).map(([v, key]) => (
              <button key={key} type="button" className="seg__item"
                aria-pressed={dense === v} onClick={() => onDenseChange(v)}>
                {t(key)}
              </button>
            ))}
          </div>
        </div>

        <div className="settings__row settings__row--col">
          <div className="settings__label">
            <span>{t("set.author")}</span>
            <span className="settings__hint">{t("set.authorHint")}</span>
          </div>
          <input
            className="input"
            placeholder={t("set.authorPh")}
            value={authorId}
            onChange={(e) => {
              const value = e.target.value;
              setAuthorId(value);
              saveAuthorId(value);
            }}
          />
        </div>
      </section>

      <section className="settings__sec">
        <h2 className="settings__h2">{t("set.keys.title")}</h2>
        <p className="settings__hint">
          {t("set.keys.hintBefore")}<code>agent.name</code>{t("set.keys.hintMid")}<code>SOFTPROBE_AGENT_NAME</code>{t("set.keys.hintAfter")}
        </p>
        {workspace?.id ? (
          <>
            {keysError ? <p className="settings__danger-error" role="alert">{keysError}</p> : null}
            {keysLoading ? <p className="settings__hint">{t("set.keys.loading")}</p> : null}
            {keysList.length > 0 ? (
              <div className="settings__promo-list">
                {keysList.map((item) => {
                  const busy = keyActionId === item.keyId;
                  const revealed = revealedKeySecrets[item.keyId];
                  return (
                    <div key={item.keyId} className="settings__row">
                      <div className="settings__label">
                        <span>
                          {item.name}
                          {item.isDefault ? t("set.keys.defaultTag") : ""}
                        </span>
                        <span className="settings__hint">
                          <code>{revealed ?? `${item.prefix}…`}</code>
                        </span>
                      </div>
                      <div style={{ display: "flex", gap: 8 }}>
                        <button
                          type="button"
                          className="btn btn--sm"
                          disabled={busy}
                          onClick={() => void handleCopyKey(item)}
                        >
                          {copiedKeyId === item.keyId ? t("ui.copied") : t("ui.copy")}
                        </button>
                        {canManageKeys ? (
                          <>
                            <button
                              type="button"
                              className="btn btn--sm"
                              disabled={busy}
                              onClick={() => void handleRotateKey(item)}
                            >
                              {t("set.keys.rotate")}
                            </button>
                            <button
                              type="button"
                              className="btn btn--sm"
                              disabled={busy || keysList.length <= 1}
                              onClick={() => void handleRevokeKey(item)}
                            >
                              {t("set.keys.revoke")}
                            </button>
                          </>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}
            {canManageKeys ? (
              <form className="settings__row" onSubmit={(event) => void handleCreateKey(event)}>
                <input
                  className="input"
                  placeholder={t("set.keys.newPlaceholder")}
                  value={newKeyName}
                  onChange={(event) => setNewKeyName(event.target.value)}
                />
                <button
                  type="submit"
                  className="btn btn--sm"
                  disabled={creatingKey || !newKeyName.trim()}
                >
                  {creatingKey ? t("ui.creating") : t("set.keys.create")}
                </button>
              </form>
            ) : null}
          </>
        ) : (
          <p className="settings__hint">{t("set.keys.selectWs")}</p>
        )}
      </section>

      <section className="settings__sec">
        <h2 className="settings__h2">{t("set.promo.title")}</h2>
        <p className="settings__hint">
          {t("set.promo.hint")}
          {promoActive.length > 0 ? t("set.promo.activeCount", { n: promoActive.length }) : ""}
        </p>
        {workspace?.id ? (
          <>
            <div className="settings__row">
              <div className="settings__label">
                <span>{t("set.promo.recommended")}</span>
                <span className="settings__hint">{t("set.promo.rankedBy")}</span>
              </div>
              <button
                type="button"
                className="btn btn--sm"
                disabled={promoLoading}
                onClick={() => void refreshPromotions(workspace.id)}
              >
                {promoLoading ? t("ui.refreshing") : t("ui.refresh")}
              </button>
            </div>
            {promoError ? <p className="settings__danger-error" role="alert">{promoError}</p> : null}
            {promoList.length === 0 && !promoLoading ? (
              <p className="settings__hint">{t("set.promo.empty")}</p>
            ) : null}
            {promoList.length > 0 ? (
              <div className="settings__promo-list">
                {promoList.map((item) => {
                  const itemId = `${item.table}:${item.source}:${item.attributeKey}`;
                  const busy = approvingKey === itemId;
                  return (
                    <div key={itemId} className="settings__row">
                      <div className="settings__label">
                        <span>
                          <code>{item.attributeKey}</code> ({item.table} · {item.dataType})
                        </span>
                        <span className="settings__hint">
                          {t("set.promo.stats", {
                            q: item.queryCount,
                            c: item.distinctCardinality,
                            r: item.estimatedScanReductionPct,
                            w: item.schemaWidthCost,
                          })}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="btn btn--sm"
                        disabled={busy || approvingKey !== null}
                        onClick={() => void handleApprovePromotion(item)}
                      >
                        {busy ? t("set.promo.promoting") : t("set.promo.approve")}
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </>
        ) : (
          <p className="settings__hint">{t("set.promo.selectWs")}</p>
        )}
      </section>

      <section className="settings__sec settings__sec--danger">
        <h2 className="settings__h2">{t("set.wsDel.title")}</h2>
        {workspace?.role === "owner" ? (
          <>
            <p className="settings__warn">
              {t("set.wsDel.warnBefore")}<strong>{workspace.name}</strong>{t("set.wsDel.warnAfter")}
            </p>
            <form className="settings__danger-confirm" onSubmit={(event) => void submitWorkspaceDeletion(event)}>
              <label className="settings__label" htmlFor="deleteWorkspaceConfirmation">
                {t("set.wsDel.confirmBefore")}<strong>{workspace.name}</strong>{t("set.wsDel.confirmAfter")}
              </label>
              <input
                id="deleteWorkspaceConfirmation"
                className="input settings__input"
                autoComplete="off"
                value={confirmWorkspaceName}
                onChange={(event) => setConfirmWorkspaceName(event.target.value)}
              />
              <button
                className="btn btn--sm btn--danger"
                type="submit"
                disabled={workspaceBusy || confirmWorkspaceName !== workspace.name}
              >
                {workspaceBusy ? t("ui.deleting") : t("set.wsDel.submit")}
              </button>
            </form>
            {workspaceBusy ? (
              <p className="settings__hint" role="status">
                {t("set.wsDel.progress")}
              </p>
            ) : null}
            {workspaceError ? <p className="settings__danger-error" role="alert">{workspaceError}</p> : null}
          </>
        ) : <p className="settings__hint">{t("set.wsDel.ownerOnly")}</p>}
      </section>

      <AccountDeletionPanel onDelete={onDeleteAccount} />
    </div>
  );
}
