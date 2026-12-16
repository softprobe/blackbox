import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import {
  createWorkspaceInvite,
  listWorkspaceInvites,
  listWorkspaceMembers,
  resendWorkspaceInvite,
  revokeWorkspaceInvite,
  removeWorkspaceMember,
} from "./auth/workspaces";
import type { WorkspaceView } from "./auth/workspaceView";
import type { WorkspaceInvite, WorkspaceInviteRole, WorkspaceMember } from "./workspaceInvites";
import { useT } from "./i18n";

type MembersViewProps = {
  workspace: WorkspaceView;
  onBack: () => void;
};

function formatDate(value: string, unknownLabel: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return unknownLabel;
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

export function MembersView({ workspace, onBack }: MembersViewProps) {
  const t = useT();
  const tRef = useRef(t);
  tRef.current = t;
  const [members, setMembers] = useState<WorkspaceMember[]>([]);
  const [invites, setInvites] = useState<WorkspaceInvite[]>([]);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<WorkspaceInviteRole>("member");
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const isOwner = workspace.role === "owner";
  const canManage = isOwner || workspace.role === "admin";

  const reload = useCallback(async () => {
    setError("");
    try {
      const [nextMembers, nextInvites] = await Promise.all([
        listWorkspaceMembers(workspace.id),
        listWorkspaceInvites(workspace.id),
      ]);
      setMembers(nextMembers);
      setInvites(nextInvites);
    } catch (err) {
      setError(err instanceof Error ? err.message : tRef.current("mem.errLoad"));
    } finally {
      setLoading(false);
    }
  }, [workspace.id]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    setError("");
    setNotice("");
    setBusyId("create");
    try {
      await createWorkspaceInvite(workspace.id, email, role);
      setEmail("");
      setNotice(t("mem.sentNotice", { email: email.trim() }));
      await reload();
    } catch (err) {
      const message = err instanceof Error ? err.message : t("mem.errSend");
      await reload();
      setError(message);
    } finally {
      setBusyId("");
    }
  }

  async function resend(invite: WorkspaceInvite): Promise<void> {
    setError("");
    setNotice("");
    setBusyId(invite.id);
    try {
      await resendWorkspaceInvite(workspace.id, invite.id);
      setNotice(t("mem.resentNotice", { email: invite.email }));
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("mem.errResend"));
      await reload();
    } finally {
      setBusyId("");
    }
  }

  async function revoke(invite: WorkspaceInvite): Promise<void> {
    if (!window.confirm(t("mem.confirmRevoke", { email: invite.email }))) return;
    setError("");
    setNotice("");
    setBusyId(invite.id);
    try {
      await revokeWorkspaceInvite(workspace.id, invite.id);
      setInvites((current) => current.filter((item) => item.id !== invite.id));
      setNotice(t("mem.revokedNotice", { email: invite.email }));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("mem.errRevoke"));
      await reload();
    } finally {
      setBusyId("");
    }
  }

  async function removeMember(member: WorkspaceMember): Promise<void> {
    if (!window.confirm(t("mem.confirmRemove", { email: member.email, ws: workspace.name }))) return;
    setError("");
    setNotice("");
    setBusyId(member.user_id);
    try {
      await removeWorkspaceMember(workspace.id, member.user_id);
      setMembers((current) => current.filter((item) => item.user_id !== member.user_id));
      setNotice(t("mem.removedNotice", { email: member.email }));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("mem.errRemove"));
      await reload();
    } finally {
      setBusyId("");
    }
  }

  return (
    <div className="page">
      <div className="members settings">
        <div className="statebar">
          <button className="statebar__back" type="button" onClick={onBack}>{t("mem.backToSessions")}</button>
        </div>
        <h1 className="settings__h1">{t("mem.title")}</h1>
        <p className="members__intro">{t("mem.intro", { name: workspace.name })}</p>

        {!canManage ? (
          <section className="settings__sec" role="status">
            {t("mem.adminOnly")}
          </section>
        ) : (
          <>
            <section className="settings__sec">
              <h2 className="settings__h2">{t("mem.inviteTitle")}</h2>
              <form className="members__form" onSubmit={(event) => void submit(event)}>
                <label className="members__field">
                  <span>{t("mem.emailLabel")}</span>
                  <input
                    className="input"
                    type="email"
                    autoComplete="email"
                    required
                    maxLength={320}
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    placeholder="teammate@company.com"
                  />
                </label>
                <label className="members__field members__role">
                  <span>{t("mem.roleLabel")}</span>
                  <select className="input" value={role} onChange={(event) => setRole(event.target.value as WorkspaceInviteRole)}>
                    <option value="member">{t("mem.roleMember")}</option>
                    <option value="viewer">{t("mem.roleViewer")}</option>
                    {isOwner ? <option value="admin">{t("mem.roleAdmin")}</option> : null}
                  </select>
                </label>
                <button type="submit" className="btn primary" disabled={busyId === "create" || !email.trim()}>
                  {busyId === "create" ? t("mem.sending") : t("mem.sendInvite")}
                </button>
              </form>
              <p className="members__hint">{t("mem.inviteHint")}</p>
            </section>

            <section className="settings__sec">
              <h2 className="settings__h2">{t("mem.membersTitle")}</h2>
              {loading ? <p className="members__empty">{t("mem.loadingMembers")}</p> : null}
              {!loading && members.length === 0 ? <p className="members__empty">{t("mem.noMembers")}</p> : null}
              {!loading && members.length > 0 ? (
                <div className="members__list">
                  {members.map((member) => {
                    const canRemove = !member.is_current_user
                      && member.role !== "owner"
                      && (member.role !== "admin" || isOwner);
                    return (
                      <div className="members__row" key={member.user_id}>
                        <div className="members__details">
                          <strong>{member.email}{member.is_current_user ? t("mem.youTag") : ""}</strong>
                          <span>{member.role}{member.joined_at ? t("mem.joined", { date: formatDate(member.joined_at, t("ui.unknown")) }) : ""}</span>
                        </div>
                        {canRemove ? (
                          <div className="members__actions">
                            <button
                              type="button"
                              className="btn small ghost"
                              disabled={busyId === member.user_id}
                              onClick={() => void removeMember(member)}
                            >
                              {busyId === member.user_id ? t("mem.removing") : t("ui.remove")}
                            </button>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </section>

            <section className="settings__sec">
              <h2 className="settings__h2">{t("mem.pendingTitle")}</h2>
              {loading ? <p className="members__empty">{t("mem.loadingInvites")}</p> : null}
              {!loading && invites.length === 0 ? <p className="members__empty">{t("mem.noInvites")}</p> : null}
              {!loading && invites.length > 0 ? (
                <div className="members__list">
                  {invites.map((invite) => (
                    <div className="members__row" key={invite.id}>
                      <div className="members__details">
                        <strong>{invite.email}</strong>
                        <span>{invite.role} · {invite.status === "expired" ? t("mem.expired") : t("mem.expires", { date: formatDate(invite.expires_at, t("ui.unknown")) })}</span>
                        {invite.last_send_status === "failed" ? (
                          <span className="members__failed">{t("mem.emailNotSent")}</span>
                        ) : invite.last_sent_at ? (
                          <span>{t("mem.lastSent", { date: formatDate(invite.last_sent_at, t("ui.unknown")) })}</span>
                        ) : null}
                      </div>
                      <div className="members__actions">
                        {invite.role !== "admin" || isOwner ? (
                          <button type="button" className="btn small ghost" disabled={busyId === invite.id} onClick={() => void resend(invite)}>
                            {busyId === invite.id ? t("ui.working") : t("mem.resend")}
                          </button>
                        ) : null}
                        <button type="button" className="btn small ghost" disabled={busyId === invite.id} onClick={() => void revoke(invite)}>
                          {t("mem.revoke")}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}
            </section>
          </>
        )}

        <div className="members__message" role="status" aria-live="polite">{notice}</div>
        <div className="signup-error" role="alert" aria-live="polite">{error}</div>
      </div>
    </div>
  );
}
