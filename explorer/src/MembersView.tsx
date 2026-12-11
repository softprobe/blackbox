import { FormEvent, useCallback, useEffect, useState } from "react";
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

type MembersViewProps = {
  workspace: WorkspaceView;
  onBack: () => void;
};

function formatDate(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Unknown";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

export function MembersView({ workspace, onBack }: MembersViewProps) {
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
      setError(err instanceof Error ? err.message : "Unable to load invitations");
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
      setNotice(`Invitation email sent to ${email.trim()}.`);
      await reload();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unable to send invitation";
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
      setNotice(`A new invitation email was sent to ${invite.email}.`);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to resend invitation");
      await reload();
    } finally {
      setBusyId("");
    }
  }

  async function revoke(invite: WorkspaceInvite): Promise<void> {
    if (!window.confirm(`Revoke the invitation for ${invite.email}?`)) return;
    setError("");
    setNotice("");
    setBusyId(invite.id);
    try {
      await revokeWorkspaceInvite(workspace.id, invite.id);
      setInvites((current) => current.filter((item) => item.id !== invite.id));
      setNotice(`Invitation for ${invite.email} was revoked.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to revoke invitation");
      await reload();
    } finally {
      setBusyId("");
    }
  }

  async function removeMember(member: WorkspaceMember): Promise<void> {
    if (!window.confirm(`Remove ${member.email} from ${workspace.name}? They will lose access immediately.`)) return;
    setError("");
    setNotice("");
    setBusyId(member.user_id);
    try {
      await removeWorkspaceMember(workspace.id, member.user_id);
      setMembers((current) => current.filter((item) => item.user_id !== member.user_id));
      setNotice(`${member.email} was removed from the workspace.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to remove workspace member");
      await reload();
    } finally {
      setBusyId("");
    }
  }

  return (
    <div className="page">
      <div className="members settings">
        <div className="statebar">
          <button className="statebar__back" type="button" onClick={onBack}>← Back to sessions</button>
        </div>
        <h1 className="settings__h1">Members</h1>
        <p className="members__intro">Invite people to join {workspace.name}.</p>

        {!canManage ? (
          <section className="settings__sec" role="status">
            Only workspace owners and admins can manage invitations.
          </section>
        ) : (
          <>
            <section className="settings__sec">
              <h2 className="settings__h2">Invite a teammate</h2>
              <form className="members__form" onSubmit={(event) => void submit(event)}>
                <label className="members__field">
                  <span>Email address</span>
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
                  <span>Role</span>
                  <select className="input" value={role} onChange={(event) => setRole(event.target.value as WorkspaceInviteRole)}>
                    <option value="member">Member</option>
                    <option value="viewer">Viewer</option>
                    {isOwner ? <option value="admin">Admin</option> : null}
                  </select>
                </label>
                <button type="submit" className="btn primary" disabled={busyId === "create" || !email.trim()}>
                  {busyId === "create" ? "Sending…" : "Send invitation"}
                </button>
              </form>
              <p className="members__hint">Invitations expire in 7 days. Resending replaces the previous link.</p>
            </section>

            <section className="settings__sec">
              <h2 className="settings__h2">Workspace members</h2>
              {loading ? <p className="members__empty">Loading members…</p> : null}
              {!loading && members.length === 0 ? <p className="members__empty">No active members.</p> : null}
              {!loading && members.length > 0 ? (
                <div className="members__list">
                  {members.map((member) => {
                    const canRemove = !member.is_current_user
                      && member.role !== "owner"
                      && (member.role !== "admin" || isOwner);
                    return (
                      <div className="members__row" key={member.user_id}>
                        <div className="members__details">
                          <strong>{member.email}{member.is_current_user ? " · You" : ""}</strong>
                          <span>{member.role}{member.joined_at ? ` · Joined ${formatDate(member.joined_at)}` : ""}</span>
                        </div>
                        {canRemove ? (
                          <div className="members__actions">
                            <button
                              type="button"
                              className="btn small ghost"
                              disabled={busyId === member.user_id}
                              onClick={() => void removeMember(member)}
                            >
                              {busyId === member.user_id ? "Removing…" : "Remove"}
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
              <h2 className="settings__h2">Pending invitations</h2>
              {loading ? <p className="members__empty">Loading invitations…</p> : null}
              {!loading && invites.length === 0 ? <p className="members__empty">No pending invitations.</p> : null}
              {!loading && invites.length > 0 ? (
                <div className="members__list">
                  {invites.map((invite) => (
                    <div className="members__row" key={invite.id}>
                      <div className="members__details">
                        <strong>{invite.email}</strong>
                        <span>{invite.role} · {invite.status === "expired" ? "Expired" : `Expires ${formatDate(invite.expires_at)}`}</span>
                        {invite.last_send_status === "failed" ? (
                          <span className="members__failed">Email not sent. Resend to try again.</span>
                        ) : invite.last_sent_at ? (
                          <span>Last sent {formatDate(invite.last_sent_at)}</span>
                        ) : null}
                      </div>
                      <div className="members__actions">
                        {invite.role !== "admin" || isOwner ? (
                          <button type="button" className="btn small ghost" disabled={busyId === invite.id} onClick={() => void resend(invite)}>
                            {busyId === invite.id ? "Working…" : "Resend"}
                          </button>
                        ) : null}
                        <button type="button" className="btn small ghost" disabled={busyId === invite.id} onClick={() => void revoke(invite)}>
                          Revoke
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
