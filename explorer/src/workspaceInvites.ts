import { tracingChannel } from "node:diagnostics_channel";
import {
  claimsFromAssertion,
  upsertSelectedWorkspace,
  type SupabaseFn,
  type WorkspaceEnv,
  type WorkspaceRecord,
} from "./workspaceGateway";
import { isWorkspaceUuid } from "./assertionAuth";

export type RedactedHttpBodyDiagnosticEvent = {
  readonly method: "POST";
  readonly url: string;
  readonly requestBody: string;
};

const httpBodyCaptureChannel = tracingChannel<RedactedHttpBodyDiagnosticEvent>(
  "softprobe.http.body.capture",
);

export function redactInviteBodyForTelemetry(rawBody: string): string {
  return rawBody
    .replace(/\/invite\/[A-Za-z0-9_-]+/g, "/invite/[REDACTED]")
    .replace(/%2Finvite%2F[A-Za-z0-9_-]+/gi, "%2Finvite%2F[REDACTED]");
}

export type WorkspaceInviteRole = "admin" | "member" | "viewer";
export type WorkspaceInviteStatus = "pending" | "accepted" | "revoked" | "expired";
export type WorkspaceMemberRole = "owner" | "admin" | "member" | "viewer";

export type WorkspaceMember = {
  user_id: string;
  email: string;
  role: WorkspaceMemberRole;
  joined_at: string | null;
  is_current_user: boolean;
};

export type WorkspaceInvite = {
  id: string;
  workspace_id: string;
  email: string;
  role: WorkspaceInviteRole;
  status: WorkspaceInviteStatus;
  expires_at: string;
  last_sent_at: string | null;
  last_send_status: "pending" | "sent" | "failed";
  last_send_error: string | null;
  created_at: string;
};

type JsonFn = (data: unknown, status?: number) => Response;
type ErrorFn = (message: string, status: number) => Response;
type InviteEnv = WorkspaceEnv;

export type WorkspaceInviteHelpers = {
  json: JsonFn;
  error: ErrorFn;
  supabaseRequest: SupabaseFn;
  sendInviteEmail?: (env: InviteEnv, input: InviteEmailInput) => Promise<void>;
  getVerifiedUser?: (
    env: InviteEnv,
    userId: string,
  ) => Promise<{ email: string; verified: boolean }>;
};

type InviteEmailInput = {
  email: string;
  workspaceName: string;
  role: WorkspaceInviteRole;
  token: string;
};

type AdminContext = {
  sub: string;
  role: "owner" | "admin";
};

type InviteDbRow = {
  id: string;
  workspace_id: string;
  email: string;
  email_normalized?: string;
  role: WorkspaceInviteRole;
  status: "pending" | "accepted" | "revoked";
  expires_at: string;
  last_sent_at?: string | null;
  last_send_status?: "pending" | "sent" | "failed";
  last_send_error?: string | null;
  created_at: string;
};

type WorkspaceMemberDbRow = {
  user_id?: unknown;
  role?: unknown;
  joined_at?: unknown;
};

function isWorkspaceMemberRole(value: unknown): value is WorkspaceMemberRole {
  return value === "owner" || value === "admin" || value === "member" || value === "viewer";
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function isValidEmail(email: string): boolean {
  return email.length <= 320 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function mintInviteToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function hashInviteToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[char]!);
}

function inviteEmailProvider(env: InviteEnv): "emailengine" | "resend" {
  const raw = (env.INVITE_EMAIL_PROVIDER || "emailengine").trim().toLowerCase();
  return raw === "resend" ? "resend" : "emailengine";
}

function buildInviteUrl(env: InviteEnv, token: string): URL {
  const appUrl = env.EXPLORER_PUBLIC_URL?.trim();
  if (!appUrl) throw new Error("Invitation email is not configured; missing: EXPLORER_PUBLIC_URL");
  try {
    const parsedAppUrl = new URL(appUrl);
    if (parsedAppUrl.protocol !== "https:" && parsedAppUrl.hostname !== "localhost") {
      throw new Error("Invalid invitation origin");
    }
    return new URL(`/invite/${encodeURIComponent(token)}`, parsedAppUrl.origin);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Invitation email is not configured")) throw error;
    throw new Error("Invitation app URL is invalid");
  }
}

function inviteBodies(input: InviteEmailInput, inviteUrl: URL): { subject: string; text: string; html: string } {
  const workspaceName = escapeHtml(input.workspaceName);
  const role = escapeHtml(input.role);
  const safeUrl = escapeHtml(inviteUrl.toString());
  return {
    subject: `You’re invited to join ${input.workspaceName}`,
    text: `You’ve been invited to join ${input.workspaceName} as a ${input.role}. Open this link to sign in and join: ${inviteUrl.toString()} (expires in 7 days)`,
    html: `<p>You’ve been invited to join <strong>${workspaceName}</strong> as a ${role}.</p><p><a href="${safeUrl}">Sign in and join workspace</a></p><p>This invitation expires in 7 days.</p>`,
  };
}

export async function sendEmailEngineInviteEmail(env: InviteEnv, input: InviteEmailInput): Promise<void> {
  const apiUrl = env.EMAILENGINE_API_URL?.trim().replace(/\/$/, "");
  const apiToken = env.EMAILENGINE_API_TOKEN?.trim();
  const accountId = env.EMAILENGINE_ACCOUNT_ID?.trim() || "invite";
  const from = env.EMAILENGINE_FROM_EMAIL?.trim() || env.RESEND_FROM_EMAIL?.trim();
  if (!apiUrl || !apiToken || !from) {
    const missing = [
      !apiUrl && "EMAILENGINE_API_URL",
      !apiToken && "EMAILENGINE_API_TOKEN",
      !from && "EMAILENGINE_FROM_EMAIL",
    ].filter(Boolean);
    throw new Error(`Invitation email is not configured; missing: ${missing.join(", ")}`);
  }

  const inviteUrl = buildInviteUrl(env, input.token);
  const bodies = inviteBodies(input, inviteUrl);
  const fromMatch = from.match(/^(.*?)\s*<([^>]+)>\s*$/);
  const fromAddress = {
    name: fromMatch?.[1]?.trim() || undefined,
    address: (fromMatch?.[2] || from).trim(),
  };
  const targetUrl = `${apiUrl}/v1/account/${encodeURIComponent(accountId)}/submit`;
  const serializedBody = JSON.stringify({
    from: fromAddress,
    to: [{ address: input.email }],
    subject: bodies.subject,
    text: bodies.text,
    html: bodies.html,
  });
  const response = await httpBodyCaptureChannel.tracePromise(
    () =>
      fetch(targetUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiToken}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: serializedBody,
      }),
    {
      method: "POST",
      url: targetUrl,
      requestBody: redactInviteBodyForTelemetry(serializedBody),
    },
  );
  if (!response.ok) throw new Error(`EmailEngine rejected the invitation (${response.status})`);
}

export async function sendResendInviteEmail(env: InviteEnv, input: InviteEmailInput): Promise<void> {
  const apiKey = env.RESEND_API_KEY?.trim();
  const from = env.RESEND_FROM_EMAIL?.trim();
  if (!apiKey || !from) {
    const missing = [
      !apiKey && "RESEND_API_KEY",
      !from && "RESEND_FROM_EMAIL",
    ].filter(Boolean);
    throw new Error(`Invitation email is not configured; missing: ${missing.join(", ")}`);
  }

  const inviteUrl = buildInviteUrl(env, input.token);
  const bodies = inviteBodies(input, inviteUrl);
  const resendUrl = env.RESEND_API_URL?.trim() || "https://api.resend.com/emails";
  if (resendUrl !== "https://api.resend.com/emails") {
    const endpoint = new URL(resendUrl);
    const supabaseHost = new URL(env.SUPABASE_URL || "").hostname;
    const loopback = (host: string) => host === "localhost" || host === "127.0.0.1" || host === "::1";
    if (!loopback(endpoint.hostname) || !loopback(supabaseHost)) {
      throw new Error("A custom invitation email endpoint is allowed only with local Supabase");
    }
  }

  const serializedBody = JSON.stringify({
    from,
    to: [input.email],
    subject: bodies.subject,
    text: bodies.text,
    html: bodies.html,
  });
  const response = await httpBodyCaptureChannel.tracePromise(
    () =>
      fetch(resendUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: serializedBody,
      }),
    {
      method: "POST",
      url: resendUrl,
      requestBody: redactInviteBodyForTelemetry(serializedBody),
    },
  );
  if (!response.ok) throw new Error(`Resend rejected the invitation (${response.status})`);
}

/** Default invite mailer. Prefer EmailEngine; set INVITE_EMAIL_PROVIDER=resend to use Resend. */
export async function sendInviteEmail(env: InviteEnv, input: InviteEmailInput): Promise<void> {
  if (inviteEmailProvider(env) === "resend") {
    await sendResendInviteEmail(env, input);
    return;
  }
  await sendEmailEngineInviteEmail(env, input);
}

async function loadVerifiedUser(
  env: InviteEnv,
  userId: string,
): Promise<{ email: string; verified: boolean }> {
  const baseUrl = env.SUPABASE_URL?.replace(/\/$/, "");
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!baseUrl || !serviceKey) throw new Error("Supabase is not configured");
  const response = await fetch(`${baseUrl}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
    headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}` },
  });
  if (!response.ok) throw new Error("Could not verify the signed-in user");
  const user = (await response.json()) as { email?: unknown; email_confirmed_at?: unknown };
  return {
    email: typeof user.email === "string" ? user.email : "",
    verified: typeof user.email_confirmed_at === "string" && user.email_confirmed_at.length > 0,
  };
}

async function requireWorkspaceAdmin(
  request: Request,
  env: InviteEnv,
  workspaceId: string,
  helpers: WorkspaceInviteHelpers,
): Promise<{ context?: AdminContext; response?: Response }> {
  const identity = await claimsFromAssertion(request, env);
  if (!identity || !isWorkspaceUuid(identity.sub)) {
    return { response: helpers.error("Sign in to manage workspace invitations", 401) };
  }
  if (identity.workspace_pinned && identity.workspace_id !== workspaceId) {
    return { response: helpers.error("Workspace-scoped token cannot access another workspace", 403) };
  }
  const rows = (await helpers.supabaseRequest(
    env,
    "workspace_members",
    `?select=role,status&workspace_id=eq.${encodeURIComponent(workspaceId)}&user_id=eq.${encodeURIComponent(identity.sub)}&limit=1`,
  )) as Array<{ role?: unknown; status?: unknown }>;
  const row = Array.isArray(rows) ? rows[0] : undefined;
  if (row?.status !== "active" || (row.role !== "owner" && row.role !== "admin")) {
    return { response: helpers.error("Workspace owner or admin access is required", 403) };
  }
  return { context: { sub: identity.sub, role: row.role } };
}

function toInviteView(row: InviteDbRow): WorkspaceInvite {
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    email: row.email,
    role: row.role,
    status: row.status === "pending" && Date.parse(row.expires_at) <= Date.now() ? "expired" : row.status,
    expires_at: row.expires_at,
    last_sent_at: row.last_sent_at ?? null,
    last_send_status: row.last_send_status ?? "pending",
    last_send_error: row.last_send_error ?? null,
    created_at: row.created_at,
  };
}

export async function listWorkspaceInvitesRoute(
  request: Request,
  env: InviteEnv,
  workspaceId: string,
  helpers: WorkspaceInviteHelpers,
): Promise<Response> {
  if (request.method !== "GET") return helpers.error("Method not allowed", 405);
  if (!isWorkspaceUuid(workspaceId)) return helpers.error("Invalid workspace id", 400);
  const admin = await requireWorkspaceAdmin(request, env, workspaceId, helpers);
  if (admin.response) return admin.response;
  try {
    const rows = (await helpers.supabaseRequest(
      env,
      "workspace_invites",
      `?select=id,workspace_id,email,role,status,expires_at,last_sent_at,last_send_status,last_send_error,created_at&workspace_id=eq.${encodeURIComponent(workspaceId)}&status=eq.pending&order=created_at.desc`,
    )) as InviteDbRow[];
    return helpers.json({ invites: Array.isArray(rows) ? rows.map(toInviteView) : [] });
  } catch {
    return helpers.error("Unable to load workspace invitations", 502);
  }
}

export async function listWorkspaceMembersRoute(
  request: Request,
  env: InviteEnv,
  workspaceId: string,
  helpers: WorkspaceInviteHelpers,
): Promise<Response> {
  if (request.method !== "GET") return helpers.error("Method not allowed", 405);
  if (!isWorkspaceUuid(workspaceId)) return helpers.error("Invalid workspace id", 400);
  const admin = await requireWorkspaceAdmin(request, env, workspaceId, helpers);
  if (admin.response) return admin.response;

  let rows: WorkspaceMemberDbRow[];
  try {
    const result = await helpers.supabaseRequest(
      env,
      "workspace_members",
      `?select=user_id,role,joined_at&workspace_id=eq.${encodeURIComponent(workspaceId)}&status=eq.active&order=joined_at.asc`,
    );
    rows = Array.isArray(result) ? (result as WorkspaceMemberDbRow[]) : [];
  } catch {
    return helpers.error("Unable to load workspace members", 502);
  }

  const getUser = helpers.getVerifiedUser ?? loadVerifiedUser;
  const members = await Promise.all(
    rows.flatMap((row) => {
      const userId = typeof row.user_id === "string" ? row.user_id : "";
      if (!isWorkspaceUuid(userId) || !isWorkspaceMemberRole(row.role)) return [];
      const role = row.role;
      return [
        (async (): Promise<WorkspaceMember> => {
          let email = "";
          try {
            email = (await getUser(env, userId)).email.trim();
          } catch {
            // Keep the membership visible if Auth's profile lookup is temporarily unavailable.
          }
          return {
            user_id: userId,
            email: email || "Email unavailable",
            role,
            joined_at: typeof row.joined_at === "string" ? row.joined_at : null,
            is_current_user: userId === admin.context!.sub,
          };
        })(),
      ];
    }),
  );
  return helpers.json({ members });
}

export async function removeWorkspaceMemberRoute(
  request: Request,
  env: InviteEnv,
  workspaceId: string,
  memberUserId: string,
  helpers: WorkspaceInviteHelpers,
): Promise<Response> {
  if (request.method !== "DELETE") return helpers.error("Method not allowed", 405);
  if (!isWorkspaceUuid(workspaceId) || !isWorkspaceUuid(memberUserId)) {
    return helpers.error("Invalid workspace member", 400);
  }
  const admin = await requireWorkspaceAdmin(request, env, workspaceId, helpers);
  if (admin.response) return admin.response;
  if (memberUserId === admin.context!.sub) {
    return helpers.error("You cannot remove yourself from this workspace", 409);
  }

  let member: { user_id?: unknown; role?: unknown; status?: unknown } | undefined;
  try {
    const rows = (await helpers.supabaseRequest(
      env,
      "workspace_members",
      `?select=user_id,role,status&workspace_id=eq.${encodeURIComponent(workspaceId)}&user_id=eq.${encodeURIComponent(memberUserId)}&limit=1`,
    )) as Array<{ user_id?: unknown; role?: unknown; status?: unknown }>;
    member = Array.isArray(rows) ? rows[0] : undefined;
  } catch {
    return helpers.error("Unable to load workspace member", 502);
  }
  if (member?.status !== "active" || !isWorkspaceMemberRole(member.role)) {
    return helpers.error("Active workspace member not found", 404);
  }
  if (member.role === "owner") {
    return helpers.error("Workspace owners cannot be removed", 409);
  }
  if (member.role === "admin" && admin.context!.role !== "owner") {
    return helpers.error("Only a workspace owner can remove an admin", 403);
  }

  const removableRoles = admin.context!.role === "owner" ? "admin,member,viewer" : "member,viewer";
  try {
    const updated = await helpers.supabaseRequest(
      env,
      "workspace_members",
      `?workspace_id=eq.${encodeURIComponent(workspaceId)}&user_id=eq.${encodeURIComponent(memberUserId)}&status=eq.active&role=in.(${removableRoles})`,
      {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({ status: "removed", updated_at: new Date().toISOString() }),
      },
    );
    if (!Array.isArray(updated) || updated.length === 0) {
      return helpers.error("Workspace membership changed before it could be removed", 409);
    }
  } catch {
    return helpers.error("Unable to remove workspace member", 502);
  }
  return helpers.json({ removed: true });
}

async function sendInvitation(
  env: InviteEnv,
  workspaceId: string,
  email: string,
  role: WorkspaceInviteRole,
  actor: AdminContext,
  helpers: WorkspaceInviteHelpers,
  status = 201,
): Promise<Response> {
  const token = mintInviteToken();
  const tokenHash = await hashInviteToken(token);
  let result: Record<string, unknown>;
  try {
    result = (await helpers.supabaseRequest(env, "rpc/create_workspace_invite", "", {
      method: "POST",
      body: JSON.stringify({
        p_workspace_id: workspaceId,
        p_email: email,
        p_role: role,
        p_invited_by: actor.sub,
        p_token_hash: tokenHash,
        p_expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      }),
    })) as Record<string, unknown>;
  } catch {
    return helpers.error("Unable to create workspace invitation", 502);
  }

  if (result.status === "already_member") {
    return helpers.error("This person is already an active workspace member", 409);
  }
  if (result.status === "workspace_unavailable") {
    return helpers.error("Workspace not found or inactive", 404);
  }
  if (result.status === "invalid_role" || result.status === "invalid_email" || result.status === "invalid_token") {
    return helpers.error("Invitation details are invalid", 400);
  }
  const dbInvite = result.invite as InviteDbRow | undefined;
  const workspaceName = typeof result.workspace_name === "string" ? result.workspace_name : "your workspace";
  if (!dbInvite?.id || !dbInvite.expires_at) {
    return helpers.error("Unable to create workspace invitation", 502);
  }

  const send = helpers.sendInviteEmail ?? sendInviteEmail;
  try {
    await send(env, { email, workspaceName, role, token });
  } catch (error) {
    // Keep recipient, token, and provider credentials out of logs. The thrown
    // messages from sendInviteEmail contain only configuration status or
    // the provider's HTTP status, which is enough to diagnose staging setup.
    const failure = error instanceof Error ? error.message : "Unknown email provider failure";
    console.error("[workspace-invites] email delivery failed", failure);
    try {
      await helpers.supabaseRequest(env, "workspace_invites", `?id=eq.${encodeURIComponent(dbInvite.id)}`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({
          last_send_status: "failed",
          last_send_error: "Email delivery failed. Retry the invitation.",
          updated_at: new Date().toISOString(),
        }),
      });
    } catch {
      // The original invite remains pending and can be retried by email.
    }
    return helpers.json({
      message: "Invitation saved, but email could not be sent. Retry from Members.",
      invite: toInviteView({ ...dbInvite, last_send_status: "failed", last_send_error: "Email delivery failed. Retry the invitation." }),
    }, 502);
  }

  try {
    await helpers.supabaseRequest(env, "workspace_invites", `?id=eq.${encodeURIComponent(dbInvite.id)}`, {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        last_send_status: "sent",
        last_send_error: null,
        last_sent_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }),
    });
  } catch {
    // Resend accepted the message; don't report that as a delivery failure.
  }

  return helpers.json({ invite: toInviteView({ ...dbInvite, last_send_status: "sent", last_sent_at: new Date().toISOString(), last_send_error: null }) }, status);
}

function parseRole(value: unknown): WorkspaceInviteRole | null {
  return value === "admin" || value === "member" || value === "viewer" ? value : null;
}

function parseMembershipRole(value: unknown): WorkspaceRecord["role"] | null {
  return value === "owner" || value === "admin" || value === "member" || value === "viewer"
    ? value
    : null;
}

export async function createWorkspaceInviteRoute(
  request: Request,
  env: InviteEnv,
  workspaceId: string,
  helpers: WorkspaceInviteHelpers,
): Promise<Response> {
  if (request.method !== "POST") return helpers.error("Method not allowed", 405);
  if (!isWorkspaceUuid(workspaceId)) return helpers.error("Invalid workspace id", 400);
  const admin = await requireWorkspaceAdmin(request, env, workspaceId, helpers);
  if (admin.response || !admin.context) return admin.response!;
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return helpers.error("Invalid JSON", 400);
  }
  const email = typeof body.email === "string" ? body.email.trim() : "";
  const role = body.role === undefined ? "member" : parseRole(body.role);
  if (!isValidEmail(email)) return helpers.error("Enter a valid email address", 400);
  if (!role) return helpers.error("Role must be admin, member, or viewer", 400);
  if (role === "admin" && admin.context.role !== "owner") {
    return helpers.error("Only workspace owners can invite admins", 403);
  }
  return sendInvitation(env, workspaceId, email, role, admin.context, helpers);
}

export async function resendWorkspaceInviteRoute(
  request: Request,
  env: InviteEnv,
  workspaceId: string,
  inviteId: string,
  helpers: WorkspaceInviteHelpers,
): Promise<Response> {
  if (request.method !== "POST") return helpers.error("Method not allowed", 405);
  if (!isWorkspaceUuid(workspaceId) || !isWorkspaceUuid(inviteId)) {
    return helpers.error("Invalid invitation id", 400);
  }
  const admin = await requireWorkspaceAdmin(request, env, workspaceId, helpers);
  if (admin.response || !admin.context) return admin.response!;
  try {
    const rows = (await helpers.supabaseRequest(
      env,
      "workspace_invites",
      `?select=id,email,role,status&workspace_id=eq.${encodeURIComponent(workspaceId)}&id=eq.${encodeURIComponent(inviteId)}&status=eq.pending&limit=1`,
    )) as Array<Pick<InviteDbRow, "id" | "email" | "role" | "status">>;
    const invite = Array.isArray(rows) ? rows[0] : undefined;
    if (!invite) return helpers.error("Pending invitation not found", 404);
    if (invite.role === "admin" && admin.context.role !== "owner") {
      return helpers.error("Only workspace owners can resend admin invitations", 403);
    }
    return sendInvitation(env, workspaceId, invite.email, invite.role, admin.context, helpers, 200);
  } catch {
    return helpers.error("Unable to resend workspace invitation", 502);
  }
}

export async function revokeWorkspaceInviteRoute(
  request: Request,
  env: InviteEnv,
  workspaceId: string,
  inviteId: string,
  helpers: WorkspaceInviteHelpers,
): Promise<Response> {
  if (request.method !== "DELETE") return helpers.error("Method not allowed", 405);
  if (!isWorkspaceUuid(workspaceId) || !isWorkspaceUuid(inviteId)) {
    return helpers.error("Invalid invitation id", 400);
  }
  const admin = await requireWorkspaceAdmin(request, env, workspaceId, helpers);
  if (admin.response) return admin.response;
  try {
    const rows = (await helpers.supabaseRequest(env, "workspace_invites", `?workspace_id=eq.${encodeURIComponent(workspaceId)}&id=eq.${encodeURIComponent(inviteId)}&status=eq.pending`, {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({ status: "revoked", revoked_at: new Date().toISOString(), updated_at: new Date().toISOString() }),
    })) as unknown[];
    if (!Array.isArray(rows) || rows.length === 0) return helpers.error("Pending invitation not found", 404);
    return helpers.json({ revoked: true });
  } catch {
    return helpers.error("Unable to revoke workspace invitation", 502);
  }
}

export async function acceptWorkspaceInviteRoute(
  request: Request,
  env: InviteEnv,
  helpers: WorkspaceInviteHelpers,
): Promise<Response> {
  if (request.method !== "POST") return helpers.error("Method not allowed", 405);
  const identity = await claimsFromAssertion(request, env);
  if (!identity || !isWorkspaceUuid(identity.sub)) {
    return helpers.error("Sign in before accepting a workspace invitation", 401);
  }
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return helpers.error("Invalid JSON", 400);
  }
  const token = typeof body.token === "string" ? body.token.trim() : "";
  if (!/^[A-Za-z0-9_-]{40,64}$/.test(token)) return helpers.error("Invalid invitation link", 400);

  let authUser: { email: string; verified: boolean };
  try {
    const getUser = helpers.getVerifiedUser ?? loadVerifiedUser;
    authUser = await getUser(env, identity.sub);
  } catch {
    return helpers.error("Unable to verify the signed-in account", 502);
  }
  if (!authUser.verified || !isValidEmail(authUser.email)) {
    return helpers.error("Verify your email before accepting this invitation", 403);
  }

  let result: Record<string, unknown>;
  try {
    result = (await helpers.supabaseRequest(env, "rpc/accept_workspace_invite", "", {
      method: "POST",
      body: JSON.stringify({
        p_token_hash: await hashInviteToken(token),
        p_user_id: identity.sub,
        p_email: normalizeEmail(authUser.email),
      }),
    })) as Record<string, unknown>;
  } catch {
    return helpers.error("Unable to accept workspace invitation", 502);
  }

  if (result.status === "email_mismatch") {
    return helpers.error("This invitation was sent to a different email address. Sign in with the invited account.", 403);
  }
  if (result.status === "expired") return helpers.error("This invitation has expired. Ask an admin to resend it.", 410);
  if (result.status === "revoked" || result.status === "invalid") return helpers.error("This invitation link is no longer valid", 404);
  if (result.status === "workspace_unavailable") return helpers.error("This workspace is no longer available", 410);
  if (result.status !== "accepted" && result.status !== "already_member") {
    return helpers.error("Unable to accept workspace invitation", 409);
  }

  const workspaceId = typeof result.workspace_id === "string" ? result.workspace_id : "";
  const role = parseMembershipRole(result.role) ?? "member";
  const name = typeof result.workspace_name === "string" ? result.workspace_name : "Workspace";
  if (!isWorkspaceUuid(workspaceId)) return helpers.error("Invitation returned an invalid workspace", 502);
  try {
    await upsertSelectedWorkspace(env, helpers.supabaseRequest, identity.sub, workspaceId);
  } catch {
    // Membership is committed; a retry is idempotent and will set this selection.
    return helpers.error("Invitation accepted. Reopen the link to finish workspace selection.", 502);
  }
  const workspace: WorkspaceRecord = { id: workspaceId, name, status: "active", role };
  return helpers.json({ workspace, already_member: result.status === "already_member" });
}
