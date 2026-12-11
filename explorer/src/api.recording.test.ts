import { describe, expect, it, vi, afterEach } from "vitest";
vi.mock("./auth/supabaseBrowser", () => ({
  getSession: vi.fn(async () => ({ access_token: "session-tok" })),
}));
import { getSessionRecording, type ExplorerConfig } from "./api";

describe("getSessionRecording", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("GETs /v1/sessions/{id}/recording with limit only", async () => {
    const calls: Array<{ url: string; method: string; headers: HeadersInit }> =
      [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({
          url: String(url),
          method: String(init?.method ?? "GET"),
          headers: init?.headers as HeadersInit,
        });
        return new Response(
          JSON.stringify({
            session_id: "ses_1",
            from: "2024-01-01T00:00:00Z",
            to: "2024-01-02T00:00:00Z",
            batches: [],
            events: [{ type: 4, timestamp: 1 }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );

    const config: ExplorerConfig = {
      baseUrl: "http://thelake.test",
      softprobeApiKey: "tok",
    };
    const result = await getSessionRecording(config, "ses_1");

    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.url).toBe(
      "/v1/sessions/ses_1/recording?limit=200",
    );
    expect(calls[0]?.url).not.toContain("from=");
    expect(calls[0]?.url).not.toContain("to=");
    expect(calls[0]?.headers).toMatchObject({
      Authorization: "Bearer session-tok",
    });
    expect(result.events).toHaveLength(1);
  });
});
