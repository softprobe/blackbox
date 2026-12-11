import { describe, expect, it } from "vitest";
import { workspaceDbSchema, workspaceRestHeaders } from "./workspaceDb";

describe("workspaceDbSchema", () => {
  it("requires ENVIRONMENT", () => {
    expect(() => workspaceDbSchema({})).toThrow(/ENVIRONMENT is required/);
  });

  it("is workspace_${ENVIRONMENT}", () => {
    expect(workspaceDbSchema({ ENVIRONMENT: "staging" })).toBe("workspace_staging");
    expect(workspaceDbSchema({ ENVIRONMENT: "production" })).toBe("workspace_production");
  });
});

describe("workspaceRestHeaders", () => {
  it("sets PostgREST profile headers from ENVIRONMENT", () => {
    const headers = workspaceRestHeaders({
      ENVIRONMENT: "staging",
      SUPABASE_SERVICE_ROLE_KEY: "service",
    });
    expect(headers.get("Accept-Profile")).toBe("workspace_staging");
    expect(headers.get("Content-Profile")).toBe("workspace_staging");
    expect(headers.get("authorization")).toBe("Bearer service");
  });
});
