import { describe, expect, it, vi, afterEach } from "vitest";
import { mintSoftprobeAssertion, ASSERTION_HEADER, DEV_ASSERTION_SECRET } from "./assertionAuth";
import {
  createWorkspaceIngestionKeyRoute,
  createWorkspaceRoute,
  listWorkspaceIngestionKeysRoute,
  provisionThelakeScope,
  revealWorkspaceIngestionKeyRoute,
  revokeWorkspaceIngestionKeyRoute,
  rotateWorkspaceIngestionKeyRoute,
  warehouseStorageHints,
} from "./workspaceGateway";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function error(message: string, status = 400): Response {
  return json({ message }, status);
}

const warehouseEnv = {
  THELAKE_METADATA_SCHEMA: "thelake_staging",
  THELAKE_GCS_BUCKET: "softprobe-thelake",
  THELAKE_DATA_PREFIX: "staging/shared",
};

describe("warehouse storage hints", () => {
  it("uses this environment's warehouse, not the workspace name", () => {
    expect(warehouseStorageHints(warehouseEnv)).toEqual({
      ducklakeMetadataSchema: "thelake_staging",
      ducklakeDataPath: "gs://softprobe-thelake/staging/shared/",
    });
  });

  it("uses an explicit object-store URI when configured", () => {
    expect(warehouseStorageHints({
      THELAKE_METADATA_SCHEMA: warehouseEnv.THELAKE_METADATA_SCHEMA,
      THELAKE_DATA_PATH: "s3://local-warehouse/agent-e2e/",
    })).toEqual({
      ducklakeMetadataSchema: "thelake_staging",
      ducklakeDataPath: "s3://local-warehouse/agent-e2e/",
    });
  });
});

describe("provisionThelakeScope", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("POSTs the workspace UUID with warehouse hints", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://thelake.test/v1/workspaces");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer admin-key");
      const body = JSON.parse(String(init?.body)) as {
        workspaceId: string;
        storageHints: { ducklakeMetadataSchema: string; ducklakeDataPath: string };
      };
      expect(body.workspaceId).toBe("11111111-1111-4111-8111-111111111111");
      expect(body.storageHints).toEqual({
        ducklakeMetadataSchema: "thelake_staging",
        ducklakeDataPath: "gs://softprobe-thelake/staging/shared/",
      });
      return new Response(JSON.stringify({ status: "created", workspaceId: body.workspaceId }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = await provisionThelakeScope(
      {
        THELAKE_URL: "https://thelake.test",
        THELAKE_ADMIN_API_KEY: "admin-key",
        ...warehouseEnv,
      },
      "11111111-1111-4111-8111-111111111111",
    );
    expect(result.status).toBe("created");
  });

  it("omits storageHints when warehouse hint env vars are unset", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).toEqual({
        workspaceId: "11111111-1111-4111-8111-111111111111",
      });
      return new Response(JSON.stringify({ status: "created", workspaceId: body.workspaceId }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = await provisionThelakeScope(
      {
        THELAKE_URL: "https://thelake.test",
        THELAKE_ADMIN_API_KEY: "admin-key",
      },
      "11111111-1111-4111-8111-111111111111",
    );
    expect(result.status).toBe("created");
  });
});

describe("createWorkspaceRoute", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("inserts the workspace UUID, binds it, then selects it", async () => {
    const order: string[] = [];
    const assertion = await mintSoftprobeAssertion(
      { sub: "11111111-1111-4111-8111-111111111112", email: "bill@softprobe.ai", roles: ["member"] },
      DEV_ASSERTION_SECRET,
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/v1/workspaces") && init?.method === "POST") {
          order.push("thelake");
          const body = JSON.parse(String(init.body)) as { workspaceId: string };
          expect(body.workspaceId).toMatch(/^[0-9a-f-]{36}$/i);
          return new Response(JSON.stringify({ status: "created" }), { status: 200 });
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );

    const supabaseCalls: string[] = [];
    const res = await createWorkspaceRoute(
      new Request("https://explorer.test/api/workspaces", {
        method: "POST",
        headers: {
          [ASSERTION_HEADER]: assertion,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Northstar" }),
      }),
      {
        SUPABASE_URL: "https://supabase.test",
        SUPABASE_SERVICE_ROLE_KEY: "service",
        ASSERTION_HMAC_SECRET: DEV_ASSERTION_SECRET,
        THELAKE_URL: "https://thelake.test",
        THELAKE_ADMIN_API_KEY: "admin-key",
        DEV_FIXTURES: "false",
        ...warehouseEnv,
      },
      {
        json,
        error,
        supabaseRequest: async (_env, table, _search, init) => {
          supabaseCalls.push(`${init?.method || "GET"}:${table}`);
          if (table === "workspaces" && init?.method === "POST") {
            const sent = JSON.parse(String(init.body)) as { id: string; name: string; slug?: string };
            expect(sent.slug).toBeUndefined();
            return [{ id: sent.id, name: "Northstar", status: "active" }];
          }
          return [];
        },
      },
    );
    expect(res.status).toBe(201);
    expect(supabaseCalls[0]).toBe("POST:workspaces");
    expect(supabaseCalls).toContain("POST:workspace_members");
    expect(supabaseCalls).toContain("POST:workspace_ingestion_keys");
    expect(supabaseCalls).toContain("POST:user_workspace_state");
    expect(supabaseCalls).not.toContain("POST:workspace_lake");
    expect(order).toEqual(["thelake"]);
    const body = (await res.json()) as { workspace: { id: string; name: string; slug?: string; role?: string } };
    expect(body.workspace.name).toBe("Northstar");
    expect(body.workspace.slug).toBeUndefined();
    expect(body.workspace.role).toBe("owner");
  });

  it("returns 502 and does not select a workspace when thelake provision fails", async () => {
    const assertion = await mintSoftprobeAssertion(
      { sub: "11111111-1111-4111-8111-111111111112", roles: ["member"] },
      DEV_ASSERTION_SECRET,
    );
    const fetched: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        fetched.push(String(input));
        return new Response(JSON.stringify({ message: "admin required" }), { status: 403 });
      }),
    );
    const supabaseCalls: string[] = [];
    const res = await createWorkspaceRoute(
      new Request("https://explorer.test/api/workspaces", {
        method: "POST",
        headers: {
          [ASSERTION_HEADER]: assertion,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Broken" }),
      }),
      {
        SUPABASE_URL: "https://supabase.test",
        SUPABASE_SERVICE_ROLE_KEY: "service",
        ASSERTION_HMAC_SECRET: DEV_ASSERTION_SECRET,
        THELAKE_URL: "https://thelake.test",
        THELAKE_ADMIN_API_KEY: "admin-key",
        DEV_FIXTURES: "false",
        ...warehouseEnv,
      },
      {
        json,
        error,
        supabaseRequest: async (_env, table, _search, init) => {
          supabaseCalls.push(`${init?.method || "GET"}:${table}`);
          if (table === "workspaces" && init?.method === "POST") {
            const sent = JSON.parse(String(init.body)) as { id: string };
            return [{ id: sent.id, name: "Broken", status: "active" }];
          }
          return [];
        },
      },
    );
    expect(res.status).toBe(502);
    expect(supabaseCalls).toContain("POST:workspaces");
    expect(supabaseCalls).toContain("DELETE:workspaces");
    expect(fetched.some((url) => url.includes("/auth/v1/admin/users/"))).toBe(false);
  });
});

describe("workspace ingestion keys", () => {
  it("lazily provisions a Default key on list and supports create, reveal, rotate, and revoke in fixture mode", async () => {
    const ownerAssertion = await mintSoftprobeAssertion(
      { sub: "owner-user-keys-1", roles: ["owner"] },
      DEV_ASSERTION_SECRET,
    );
    const viewerAssertion = await mintSoftprobeAssertion(
      { sub: "viewer-user-keys-1", roles: ["member"] },
      DEV_ASSERTION_SECRET,
    );
    const noopSupabase = async () => [];
    const env = {
      ASSERTION_HMAC_SECRET: DEV_ASSERTION_SECRET,
      DEV_FIXTURES: "true",
      THELAKE_URL: "https://thelake.test",
      THELAKE_ADMIN_API_KEY: "admin-key",
      ...warehouseEnv,
    };

    const createWs = await createWorkspaceRoute(
      new Request("https://explorer.test/api/workspaces", {
        method: "POST",
        headers: {
          [ASSERTION_HEADER]: ownerAssertion,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Keyed Workspace" }),
      }),
      env,
      { json, error, supabaseRequest: noopSupabase },
    );
    expect(createWs.status).toBe(201);
    const { workspace } = (await createWs.json()) as { workspace: { id: string } };

    const listed = await listWorkspaceIngestionKeysRoute(
      new Request(`https://explorer.test/api/workspaces/${workspace.id}/ingestion-keys`, {
        headers: { [ASSERTION_HEADER]: ownerAssertion },
      }),
      env,
      workspace.id,
      { json, error, supabaseRequest: noopSupabase },
    );
    expect(listed.status).toBe(200);
    const listBody = (await listed.json()) as {
      defaultKeyId: string | null;
      keys: Array<{
        keyId: string;
        name: string;
        isDefault: boolean;
        prefix: string;
        revokedAt: string | null;
        ingestionKey?: string;
      }>;
    };
    expect(listBody.keys.length).toBeGreaterThanOrEqual(1);
    const defaultKey = listBody.keys.find((k) => k.isDefault);
    expect(defaultKey).toBeDefined();
    expect(listBody.defaultKeyId).toBe(defaultKey?.keyId);
    expect(defaultKey?.prefix).toMatch(/^spk_/);
    expect(defaultKey?.ingestionKey).toBeUndefined();

    const revealed = await revealWorkspaceIngestionKeyRoute(
      new Request(
        `https://explorer.test/api/workspaces/${workspace.id}/ingestion-keys/${defaultKey!.keyId}/reveal`,
        {
          method: "POST",
          headers: { [ASSERTION_HEADER]: ownerAssertion },
        },
      ),
      env,
      workspace.id,
      defaultKey!.keyId,
      { json, error, supabaseRequest: noopSupabase },
    );
    expect(revealed.status).toBe(200);
    const revealedBody = (await revealed.json()) as {
      keyId: string;
      ingestionKey: string;
      name: string;
      isDefault: boolean;
    };
    expect(revealedBody.keyId).toBe(defaultKey!.keyId);
    expect(revealedBody.ingestionKey).toMatch(/^spk_[A-Za-z0-9_-]{24,}$/);
    expect(revealedBody.isDefault).toBe(true);

    const createdKeyRes = await createWorkspaceIngestionKeyRoute(
      new Request(`https://explorer.test/api/workspaces/${workspace.id}/ingestion-keys`, {
        method: "POST",
        headers: {
          [ASSERTION_HEADER]: ownerAssertion,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "CI Pipeline" }),
      }),
      env,
      workspace.id,
      { json, error, supabaseRequest: noopSupabase },
    );
    expect(createdKeyRes.status).toBe(201);
    const createdKeyBody = (await createdKeyRes.json()) as {
      key: { keyId: string; name: string; isDefault: boolean; prefix: string };
      ingestionKey: string;
    };
    expect(createdKeyBody.key.name).toBe("CI Pipeline");
    expect(createdKeyBody.key.isDefault).toBe(false);
    expect(createdKeyBody.ingestionKey).toMatch(/^spk_[A-Za-z0-9_-]{24,}$/);

    const rotatedRes = await rotateWorkspaceIngestionKeyRoute(
      new Request(
        `https://explorer.test/api/workspaces/${workspace.id}/ingestion-keys/${defaultKey!.keyId}/rotate`,
        {
          method: "POST",
          headers: { [ASSERTION_HEADER]: ownerAssertion },
        },
      ),
      env,
      workspace.id,
      defaultKey!.keyId,
      { json, error, supabaseRequest: noopSupabase },
    );
    expect(rotatedRes.status).toBe(200);
    const rotatedBody = (await rotatedRes.json()) as {
      key: { keyId: string; isDefault: boolean; name: string };
      ingestionKey: string;
    };
    expect(rotatedBody.key.isDefault).toBe(true);
    expect(rotatedBody.ingestionKey).not.toBe(revealedBody.ingestionKey);

    const revokeExtraRes = await revokeWorkspaceIngestionKeyRoute(
      new Request(
        `https://explorer.test/api/workspaces/${workspace.id}/ingestion-keys/${createdKeyBody.key.keyId}`,
        {
          method: "DELETE",
          headers: { [ASSERTION_HEADER]: ownerAssertion },
        },
      ),
      env,
      workspace.id,
      createdKeyBody.key.keyId,
      { json, error, supabaseRequest: noopSupabase },
    );
    expect(revokeExtraRes.status).toBe(200);

    const revokeLastRes = await revokeWorkspaceIngestionKeyRoute(
      new Request(
        `https://explorer.test/api/workspaces/${workspace.id}/ingestion-keys/${rotatedBody.key.keyId}`,
        {
          method: "DELETE",
          headers: { [ASSERTION_HEADER]: ownerAssertion },
        },
      ),
      env,
      workspace.id,
      rotatedBody.key.keyId,
      { json, error, supabaseRequest: noopSupabase },
    );
    expect(revokeLastRes.status).toBe(409);

    const deniedNonMember = await createWorkspaceIngestionKeyRoute(
      new Request(`https://explorer.test/api/workspaces/${workspace.id}/ingestion-keys`, {
        method: "POST",
        headers: {
          [ASSERTION_HEADER]: viewerAssertion,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Unauthorized" }),
      }),
      env,
      workspace.id,
      { json, error, supabaseRequest: noopSupabase },
    );
    expect(deniedNonMember.status).toBe(403);
  });

  it("blocks viewers from creating, rotating, or revoking keys in Supabase mode", async () => {
    const viewerAssertion = await mintSoftprobeAssertion(
      { sub: "11111111-1111-4111-8111-111111111199", roles: ["member"] },
      DEV_ASSERTION_SECRET,
    );
    const wsId = "11111111-1111-4111-8111-111111111111";
    const env = {
      SUPABASE_URL: "https://supabase.test",
      SUPABASE_SERVICE_ROLE_KEY: "service",
      ASSERTION_HMAC_SECRET: DEV_ASSERTION_SECRET,
      DEV_FIXTURES: "false",
    };
    const res = await createWorkspaceIngestionKeyRoute(
      new Request(`https://explorer.test/api/workspaces/${wsId}/ingestion-keys`, {
        method: "POST",
        headers: {
          [ASSERTION_HEADER]: viewerAssertion,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Viewer Attempt" }),
      }),
      env,
      wsId,
      {
        json,
        error,
        supabaseRequest: async (_env, table) => {
          if (table === "workspace_members") return [{ role: "viewer" }];
          return [];
        },
      },
    );
    expect(res.status).toBe(403);
  });
});
