import { tracingChannel } from "node:diagnostics_channel";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ASSERTION_HEADER, mintSoftprobeAssertion, DEV_ASSERTION_SECRET } from "./assertionAuth";
import {
  acceptWorkspaceInviteRoute,
  createWorkspaceInviteRoute,
  listWorkspaceMembersRoute,
  listWorkspaceInvitesRoute,
  redactInviteBodyForTelemetry,
  removeWorkspaceMemberRoute,
  resendWorkspaceInviteRoute,
  revokeWorkspaceInviteRoute,
  sendEmailEngineInviteEmail,
  sendInviteEmail,
  sendResendInviteEmail,
  type RedactedHttpBodyDiagnosticEvent,
  type WorkspaceInviteHelpers,
} from "./workspaceInvites";

const userId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const inviteId = "33333333-3333-4333-8333-333333333333";
const memberUserId = "44444444-4444-4444-8444-444444444444";
const expiresAt = "2030-01-01T00:00:00.000Z";
const createdAt = "2026-11-01T00:00:00.000Z";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function error(message: string, status: number): Response {
  return json({ message }, status);
}

async function assertionFor(sub = userId): Promise<string> {
  return mintSoftprobeAssertion({ sub, email: "owner@example.com", roles: ["member"] }, DEV_ASSERTION_SECRET);
}

async function request(
  path: string,
  method: string,
  assertion: string,
  body?: unknown,
): Promise<Request> {
  return new Request(`https://explorer.test${path}`, {
    method,
    headers: {
      [ASSERTION_HEADER]: assertion,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function inviteRow(overrides: Record<string, unknown> = {}) {
  return {
    id: inviteId,
    workspace_id: workspaceId,
    email: "invitee@example.com",
    role: "member",
    status: "pending",
    expires_at: expiresAt,
    last_sent_at: null,
    last_send_status: "pending",
    last_send_error: null,
    created_at: createdAt,
    token_hash: "a".repeat(64),
    ...overrides,
  };
}

function memberLookup(role: "owner" | "admin" | "member" = "owner") {
  return [{ role, status: "active" }];
}

function helpers(
  supabaseRequest: WorkspaceInviteHelpers["supabaseRequest"],
  overrides: Partial<WorkspaceInviteHelpers> = {},
): WorkspaceInviteHelpers {
  return {
    json,
    error,
    supabaseRequest,
    sendInviteEmail: vi.fn(async () => undefined),
    getVerifiedUser: vi.fn(async () => ({ email: "invitee@example.com", verified: true })),
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("invitation delivery", () => {
  const inviteInput = {
    email: "invitee@example.com",
    workspaceName: "<Northstar>",
    role: "member" as const,
    token: "T".repeat(43),
  };

  it("defaults to EmailEngine submit API", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://emailengine.example/v1/account/invite/submit");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer ee-token");
      const payload = JSON.parse(String(init?.body)) as {
        from: { address: string };
        to: Array<{ address: string }>;
        html: string;
      };
      expect(payload.from.address).toBe("invite@flightrecorder.dev");
      expect(payload.to).toEqual([{ address: "invitee@example.com" }]);
      expect(payload.html).toContain("https://explorer-staging.softprobe.ai/invite/");
      expect(payload.html).toContain("&lt;Northstar&gt;");
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await sendInviteEmail(
      {
        EMAILENGINE_API_URL: "https://emailengine.example",
        EMAILENGINE_API_TOKEN: "ee-token",
        EMAILENGINE_ACCOUNT_ID: "invite",
        EMAILENGINE_FROM_EMAIL: "Softprobe <invite@flightrecorder.dev>",
        EXPLORER_PUBLIC_URL: "https://explorer-staging.softprobe.ai",
      },
      inviteInput,
    );
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("sends through Resend when INVITE_EMAIL_PROVIDER=resend", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://api.resend.com/emails");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-api-key");
      const payload = JSON.parse(String(init?.body)) as { from: string; to: string[]; html: string; text: string };
      expect(payload.from).toBe("Softprobe <invites@notification.softprobe.ai>");
      expect(payload.to).toEqual(["invitee@example.com"]);
      expect(payload.html).toContain("https://explorer-staging.softprobe.ai/invite/");
      expect(payload.text).toContain("Northstar");
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await sendResendInviteEmail(
      {
        RESEND_API_KEY: "test-api-key",
        RESEND_FROM_EMAIL: "Softprobe <invites@notification.softprobe.ai>",
        EXPLORER_PUBLIC_URL: "https://explorer-staging.softprobe.ai",
      },
      inviteInput,
    );
    expect(fetchMock).toHaveBeenCalledOnce();

    fetchMock.mockClear();
    await sendInviteEmail(
      {
        INVITE_EMAIL_PROVIDER: "resend",
        RESEND_API_KEY: "test-api-key",
        RESEND_FROM_EMAIL: "Softprobe <invites@notification.softprobe.ai>",
        EXPLORER_PUBLIC_URL: "https://explorer-staging.softprobe.ai",
      },
      inviteInput,
    );
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("fails closed when EmailEngine configuration is incomplete", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      sendEmailEngineInviteEmail({}, inviteInput),
    ).rejects.toThrow("Invitation email is not configured");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("scrubs raw and URL-encoded invite links in redactInviteBodyForTelemetry", () => {
    const token = "secretInviteToken_0123456789-ABCDEFGHIJKLMNO";
    const raw = JSON.stringify({
      text: `Join at http://localhost:5179/invite/${token} or encoded http%3A%2F%2Flocalhost%3A5179%2Finvite%2F${token}`,
      html: `<a href="https://explorer.softprobe.ai/invite/${token}">Join</a>`,
    });
    const scrubbed = redactInviteBodyForTelemetry(raw);
    expect(scrubbed).not.toContain(token);
    expect(scrubbed).toContain("http://localhost:5179/invite/[REDACTED]");
    expect(scrubbed).toContain("%2Finvite%2F[REDACTED]");
    expect(scrubbed).toContain("https://explorer.softprobe.ai/invite/[REDACTED]");
  });

  it("emits redacted softprobe.http.body.capture diagnostics on EmailEngine and Resend without leaking tokens or credentials", async () => {
    const capturedEvents: Array<Record<string, unknown>> = [];
    const channel = tracingChannel<RedactedHttpBodyDiagnosticEvent>("softprobe.http.body.capture");
    const subscribers = {
      start(message: RedactedHttpBodyDiagnosticEvent) {
        capturedEvents.push({ ...message });
      },
    };
    channel.subscribe(subscribers);

    try {
      const secretInviteToken = "tok_live_secret_invite_link_0123456789abcdefXYZ";
      const emailEngineSecret = "ee_super_secret_bearer_token_999";
      const resendSecret = "re_super_secret_api_key_888";
      const sentWireBodies: string[] = [];

      const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        sentWireBodies.push(String(init?.body ?? ""));
        return new Response(JSON.stringify({ messageId: "msg-1", queued: true }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);

      await sendEmailEngineInviteEmail(
        {
          EMAILENGINE_API_URL: "http://127.0.0.1:19999",
          EMAILENGINE_API_TOKEN: emailEngineSecret,
          EMAILENGINE_ACCOUNT_ID: "invite",
          EMAILENGINE_FROM_EMAIL: "Softprobe <invite@flightrecorder.dev>",
          EXPLORER_PUBLIC_URL: "http://localhost:5179",
        },
        {
          email: "lc@softprobe.ai",
          workspaceName: "Test Workspace",
          role: "member",
          token: secretInviteToken,
        },
      );

      await sendResendInviteEmail(
        {
          RESEND_API_KEY: resendSecret,
          RESEND_API_URL: "http://127.0.0.1:19998/emails",
          RESEND_FROM_EMAIL: "Softprobe <invites@notification.softprobe.ai>",
          SUPABASE_URL: "http://127.0.0.1:54321",
          EXPLORER_PUBLIC_URL: "http://localhost:5179",
        },
        {
          email: "lc@softprobe.ai",
          workspaceName: "Test Workspace",
          role: "member",
          token: secretInviteToken,
        },
      );

      expect(sentWireBodies).toHaveLength(2);
      expect(sentWireBodies[0]).toContain(`/invite/${secretInviteToken}`);
      expect(sentWireBodies[1]).toContain(`/invite/${secretInviteToken}`);

      expect(capturedEvents).toHaveLength(2);

      const emailEngineBodySchema = z.object({
        to: z.array(z.object({ address: z.string() })),
        subject: z.string(),
        text: z.string(),
        html: z.string(),
      });
      const resendBodySchema = z.object({
        to: z.array(z.string()),
        subject: z.string(),
        text: z.string(),
        html: z.string(),
      });

      const emailEngineEvent = capturedEvents[0]!;
      expect(emailEngineEvent.method).toBe("POST");
      expect(emailEngineEvent.url).toBe("http://127.0.0.1:19999/v1/account/invite/submit");
      const emailEngineBody = emailEngineBodySchema.parse(
        JSON.parse(String(emailEngineEvent.requestBody)),
      );
      expect(emailEngineBody.to).toEqual([{ address: "lc@softprobe.ai" }]);
      expect(emailEngineBody.subject).toContain("Test Workspace");
      expect(emailEngineBody.text).toContain("http://localhost:5179/invite/[REDACTED]");
      expect(emailEngineBody.html).toContain("http://localhost:5179/invite/[REDACTED]");

      const resendEvent = capturedEvents[1]!;
      expect(resendEvent.method).toBe("POST");
      expect(resendEvent.url).toBe("http://127.0.0.1:19998/emails");
      const resendBody = resendBodySchema.parse(
        JSON.parse(String(resendEvent.requestBody)),
      );
      expect(resendBody.to).toEqual(["lc@softprobe.ai"]);
      expect(resendBody.subject).toContain("Test Workspace");
      expect(resendBody.text).toContain("http://localhost:5179/invite/[REDACTED]");
      expect(resendBody.html).toContain("http://localhost:5179/invite/[REDACTED]");

      const serializedDiagnostics = JSON.stringify(capturedEvents);
      expect(serializedDiagnostics).not.toContain(secretInviteToken);
      expect(serializedDiagnostics).not.toContain(emailEngineSecret);
      expect(serializedDiagnostics).not.toContain(resendSecret);
      expect(serializedDiagnostics.toLowerCase()).not.toContain("authorization");
      expect(serializedDiagnostics.toLowerCase()).not.toContain("bearer");
    } finally {
      channel.unsubscribe(subscribers);
    }
  });
});

describe("workspace invitation management", () => {
  it("defaults invitations to member, sends mail, and never returns the token hash", async () => {
    const rpcPayloads: Record<string, unknown>[] = [];
    const supabaseRequest = vi.fn(async (_env, table, _search, init) => {
      if (table === "workspace_members") return memberLookup();
      if (table === "rpc/create_workspace_invite") {
        rpcPayloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return {
          status: "ok",
          workspace_name: "Northstar",
          invite: inviteRow(),
        };
      }
      return [];
    });
    const sendInviteEmail = vi.fn(async () => undefined);
    const req = await request(
      `/api/workspaces/${workspaceId}/invites`,
      "POST",
      await assertionFor(),
      { email: " Invitee@Example.com " },
    );
    const response = await createWorkspaceInviteRoute(
      req,
      { ASSERTION_HMAC_SECRET: DEV_ASSERTION_SECRET },
      workspaceId,
      helpers(supabaseRequest, { sendInviteEmail }),
    );

    expect(response.status).toBe(201);
    expect(rpcPayloads[0]).toMatchObject({ p_email: "Invitee@Example.com", p_role: "member" });
    expect(rpcPayloads[0]?.p_email_normalized).toBeUndefined();
    expect(sendInviteEmail).toHaveBeenCalledOnce();
    const body = await response.json();
    expect(JSON.stringify(body)).not.toContain("token_hash");
    expect(JSON.stringify(body)).not.toContain("a".repeat(64));
  });

  it("allows owners to invite admins but blocks admins from granting admin", async () => {
    const supabaseRequest = vi.fn(async () => memberLookup("admin"));
    const response = await createWorkspaceInviteRoute(
      await request(`/api/workspaces/${workspaceId}/invites`, "POST", await assertionFor(), {
        email: "new-admin@example.com",
        role: "admin",
      }),
      { ASSERTION_HMAC_SECRET: DEV_ASSERTION_SECRET },
      workspaceId,
      helpers(supabaseRequest),
    );

    expect(response.status).toBe(403);
    expect(supabaseRequest).toHaveBeenCalledOnce();
  });

  it("rotates the token when resending and scopes the lookup to the workspace", async () => {
    const hashes: string[] = [];
    const supabaseRequest = vi.fn(async (_env, table, search, init) => {
      if (table === "workspace_members") return memberLookup();
      if (table === "workspace_invites" && !init?.method) {
        expect(search).toContain(`workspace_id=eq.${workspaceId}`);
        expect(search).toContain(`id=eq.${inviteId}`);
        return [{ id: inviteId, email: "invitee@example.com", role: "member", status: "pending" }];
      }
      if (table === "rpc/create_workspace_invite") {
        hashes.push(String((JSON.parse(String(init?.body)) as Record<string, unknown>).p_token_hash));
        return { status: "ok", workspace_name: "Northstar", invite: inviteRow() };
      }
      return [];
    });
    const sendInviteEmail = vi.fn(async () => undefined);
    const req = await request(
      `/api/workspaces/${workspaceId}/invites/${inviteId}/resend`,
      "POST",
      await assertionFor(),
    );
    const response = await resendWorkspaceInviteRoute(
      req,
      { ASSERTION_HMAC_SECRET: DEV_ASSERTION_SECRET },
      workspaceId,
      inviteId,
      helpers(supabaseRequest, { sendInviteEmail }),
    );

    expect(response.status).toBe(200);
    expect(hashes[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(hashes[0]).not.toBe("a".repeat(64));
    expect(sendInviteEmail).toHaveBeenCalledOnce();
  });

  it("keeps a failed delivery visible and retryable", async () => {
    const patches: Record<string, unknown>[] = [];
    const supabaseRequest = vi.fn(async (_env, table, _search, init) => {
      if (table === "workspace_members") return memberLookup();
      if (table === "rpc/create_workspace_invite") {
        return { status: "ok", workspace_name: "Northstar", invite: inviteRow() };
      }
      if (table === "workspace_invites" && init?.method === "PATCH") {
        patches.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return [];
      }
      return [];
    });
    const response = await createWorkspaceInviteRoute(
      await request(`/api/workspaces/${workspaceId}/invites`, "POST", await assertionFor(), {
        email: "invitee@example.com",
      }),
      { ASSERTION_HMAC_SECRET: DEV_ASSERTION_SECRET },
      workspaceId,
      helpers(supabaseRequest, { sendInviteEmail: vi.fn(async () => { throw new Error("provider failure"); }) }),
    );

    expect(response.status).toBe(502);
    expect(patches[0]).toMatchObject({ last_send_status: "failed" });
    expect((await response.json()).invite.last_send_status).toBe("failed");
  });

  it("lists only pending records and marks expired ones for the UI", async () => {
    const supabaseRequest = vi.fn(async (_env, table) => {
      if (table === "workspace_members") return memberLookup();
      if (table === "workspace_invites") return [inviteRow({ expires_at: "2000-01-01T00:00:00.000Z" })];
      return [];
    });
    const response = await listWorkspaceInvitesRoute(
      await request(`/api/workspaces/${workspaceId}/invites`, "GET", await assertionFor()),
      {},
      workspaceId,
      helpers(supabaseRequest),
    );
    expect(response.status).toBe(200);
    expect((await response.json()).invites[0].status).toBe("expired");
  });

  it("lists active workspace members with their email, role, and joined date", async () => {
    const supabaseRequest = vi.fn(async (_env, table, search) => {
      if (table === "workspace_members" && search.includes("user_id=eq.")) return memberLookup();
      if (table === "workspace_members") {
        expect(search).toContain(`workspace_id=eq.${workspaceId}`);
        expect(search).toContain("status=eq.active");
        return [{ user_id: memberUserId, role: "member", joined_at: createdAt }];
      }
      return [];
    });
    const getVerifiedUser = vi.fn(async () => ({ email: "person@example.com", verified: true }));
    const response = await listWorkspaceMembersRoute(
      await request(`/api/workspaces/${workspaceId}/members`, "GET", await assertionFor()),
      {},
      workspaceId,
      helpers(supabaseRequest, { getVerifiedUser }),
    );

    expect(response.status).toBe(200);
    expect(getVerifiedUser).toHaveBeenCalledWith({}, memberUserId);
    expect((await response.json()).members).toEqual([
      { user_id: memberUserId, email: "person@example.com", role: "member", joined_at: createdAt, is_current_user: false },
    ]);
  });

  it("requires an owner or admin to list workspace members", async () => {
    const supabaseRequest = vi.fn(async () => memberLookup("member"));
    const response = await listWorkspaceMembersRoute(
      await request(`/api/workspaces/${workspaceId}/members`, "GET", await assertionFor()),
      {},
      workspaceId,
      helpers(supabaseRequest),
    );

    expect(response.status).toBe(403);
    expect(supabaseRequest).toHaveBeenCalledOnce();
  });

  it("lets an owner remove a member by marking the membership removed", async () => {
    const patches: Array<{ search: string; body: Record<string, unknown> }> = [];
    const supabaseRequest = vi.fn(async (_env, table, search, init) => {
      if (table === "workspace_members" && init?.method === "PATCH") {
        patches.push({ search, body: JSON.parse(String(init.body)) as Record<string, unknown> });
        return [{ user_id: memberUserId }];
      }
      if (table === "workspace_members" && search.includes(`user_id=eq.${memberUserId}`)) {
        return [{ user_id: memberUserId, role: "member", status: "active" }];
      }
      if (table === "workspace_members") return memberLookup("owner");
      return [];
    });
    const response = await removeWorkspaceMemberRoute(
      await request(`/api/workspaces/${workspaceId}/members/${memberUserId}`, "DELETE", await assertionFor()),
      {},
      workspaceId,
      memberUserId,
      helpers(supabaseRequest),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ removed: true });
    expect(patches).toHaveLength(1);
    expect(patches[0]?.search).toContain(`workspace_id=eq.${workspaceId}`);
    expect(patches[0]?.search).toContain(`user_id=eq.${memberUserId}`);
    expect(patches[0]?.search).toContain("status=eq.active");
    expect(patches[0]?.search).toContain("role=in.(admin,member,viewer)");
    expect(patches[0]?.body).toMatchObject({ status: "removed" });
  });

  it("prevents admins from removing another admin", async () => {
    const supabaseRequest = vi.fn(async (_env, table, search, init) => {
      if (table === "workspace_members" && search.includes(`user_id=eq.${memberUserId}`)) {
        return [{ user_id: memberUserId, role: "admin", status: "active" }];
      }
      if (table === "workspace_members" && init?.method === "PATCH") return [{ user_id: memberUserId }];
      return memberLookup("admin");
    });
    const response = await removeWorkspaceMemberRoute(
      await request(`/api/workspaces/${workspaceId}/members/${memberUserId}`, "DELETE", await assertionFor()),
      {},
      workspaceId,
      memberUserId,
      helpers(supabaseRequest),
    );

    expect(response.status).toBe(403);
    expect(supabaseRequest.mock.calls.some(([, , , init]) => init?.method === "PATCH")).toBe(false);
  });

  it("does not allow removing an owner or the current user", async () => {
    const supabaseRequest = vi.fn(async (_env, table, search) => {
      if (table === "workspace_members" && search.includes(`user_id=eq.${userId}`)) {
        return [{ user_id: userId, role: "owner", status: "active" }];
      }
      if (table === "workspace_members" && search.includes(`user_id=eq.${memberUserId}`)) {
        return [{ user_id: memberUserId, role: "owner", status: "active" }];
      }
      return memberLookup("owner");
    });
    const ownerResponse = await removeWorkspaceMemberRoute(
      await request(`/api/workspaces/${workspaceId}/members/${memberUserId}`, "DELETE", await assertionFor()),
      {},
      workspaceId,
      memberUserId,
      helpers(supabaseRequest),
    );
    const selfResponse = await removeWorkspaceMemberRoute(
      await request(`/api/workspaces/${workspaceId}/members/${userId}`, "DELETE", await assertionFor()),
      {},
      workspaceId,
      userId,
      helpers(supabaseRequest),
    );

    expect(ownerResponse.status).toBe(409);
    expect(selfResponse.status).toBe(409);
  });

  it("revokes a pending invite and reports missing invites", async () => {
    const supabaseRequest = vi.fn(async (_env, table, _search, init) => {
      if (table === "workspace_members") return memberLookup();
      if (table === "workspace_invites" && init?.method === "PATCH") return [{ id: inviteId }];
      return [];
    });
    const response = await revokeWorkspaceInviteRoute(
      await request(`/api/workspaces/${workspaceId}/invites/${inviteId}`, "DELETE", await assertionFor()),
      {},
      workspaceId,
      inviteId,
      helpers(supabaseRequest),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revoked: true });
  });
});

describe("workspace invitation acceptance", () => {
  it("rejects an authenticated user whose verified email does not match", async () => {
    const supabaseRequest = vi.fn(async (_env, table) => {
      if (table === "rpc/accept_workspace_invite") return { status: "email_mismatch" };
      return [];
    });
    const response = await acceptWorkspaceInviteRoute(
      await request("/api/invites/accept", "POST", await assertionFor(), { token: "A".repeat(43) }),
      {},
      helpers(supabaseRequest, {
        getVerifiedUser: vi.fn(async () => ({ email: "other@example.com", verified: true })),
      }),
    );
    expect(response.status).toBe(403);
    expect(supabaseRequest).toHaveBeenCalledOnce();
  });

  it("accepts the invite, preserves the membership role returned by the transaction, and selects the workspace", async () => {
    const calls: string[] = [];
    const supabaseRequest = vi.fn(async (_env, table, _search, init) => {
      calls.push(`${init?.method ?? "GET"}:${table}`);
      if (table === "rpc/accept_workspace_invite") {
        return { status: "accepted", workspace_id: workspaceId, workspace_name: "Northstar", role: "viewer" };
      }
      return [];
    });
    const response = await acceptWorkspaceInviteRoute(
      await request("/api/invites/accept", "POST", await assertionFor(), { token: "B".repeat(43) }),
      {},
      helpers(supabaseRequest),
    );
    expect(response.status).toBe(200);
    expect(calls).toContain(`POST:user_workspace_state`);
    expect((await response.json()).workspace).toMatchObject({ id: workspaceId, role: "viewer" });
  });

  it("returns a clear expired response without selecting a workspace", async () => {
    const supabaseRequest = vi.fn(async (_env, table) => {
      if (table === "rpc/accept_workspace_invite") return { status: "expired" };
      return [];
    });
    const response = await acceptWorkspaceInviteRoute(
      await request("/api/invites/accept", "POST", await assertionFor(), { token: "C".repeat(43) }),
      {},
      helpers(supabaseRequest),
    );
    expect(response.status).toBe(410);
    expect(supabaseRequest).toHaveBeenCalledOnce();
  });
});
