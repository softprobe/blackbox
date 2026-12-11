import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getSession,
  type ExplorerConfig,
} from "./api";

const config: ExplorerConfig = {
  baseUrl: "http://thelake.test",
  softprobeApiKey: "configured-key",
};

describe("session detail clients (D7 — no list-range from/to)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("loads a complete session and its spans in one request", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(String(url));
        return new Response(
          JSON.stringify({
            session_id: "ses_1",
            from: "2024-01-01T00:00:00Z",
            to: "2024-01-01T01:00:00Z",
            trace_count: 0,
            span_count: 0,
            spans: [],
            scores: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );

    const detail = await getSession(config, "ses_1");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe("/v1/sessions/ses_1");
    expect(calls[0]).not.toContain("cursor=");
    expect(calls[0]).not.toContain("from=");
    expect(calls[0]).not.toContain("to=");
    expect(detail.spans).toEqual([]);
  });
});
