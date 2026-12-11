import { describe, expect, it, vi, afterEach } from "vitest";
import { mintSoftprobeAssertion, ASSERTION_HEADER, DEV_ASSERTION_SECRET } from "./assertionAuth";
import { FIXTURE_WORKSPACE_ID } from "./devFixture";
import {
  forwardThelakeRoute,
  isThelakeProxyPath,
  thelakeUpstreamPath,
} from "./thelakeProxy";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function error(message: string, status = 400): Response {
  return json({ message }, status);
}

describe("thelakeProxy paths", () => {
  it("maps both canonical /v1/* or /api/* and legacy /api/thelake/* paths", () => {
    expect(isThelakeProxyPath("/api/thelake/v1/llm/sessions/search")).toBe(true);
    expect(isThelakeProxyPath("/v1/sessions/search")).toBe(true);
    expect(isThelakeProxyPath("/api/search")).toBe(true);
    expect(isThelakeProxyPath("/api/v2/traces/abc")).toBe(true);
    expect(thelakeUpstreamPath("/api/thelake/v1/llm/sessions/search")).toBe(
      "/v1/sessions/search",
    );
    expect(thelakeUpstreamPath("/api/thelake/v1/sessions/search")).toBe(
      "/v1/sessions/search",
    );
    expect(thelakeUpstreamPath("/v1/sessions/search")).toBe("/v1/sessions/search");
    expect(thelakeUpstreamPath("/api/search")).toBe("/api/search");
    expect(thelakeUpstreamPath("/api/v2/traces/abc")).toBe("/api/v2/traces/abc");
    expect(thelakeUpstreamPath("/api/agents")).toBeNull();
  });
});

describe("forwardThelakeRoute", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does not allow a capture identity header on ingest preflight", async () => {
    const response = await forwardThelakeRoute(
      new Request("https://explorer.test/api/thelake/v1/traces", {
        method: "OPTIONS",
        headers: { Origin: "http://127.0.0.1:5173" },
      }),
      { DEV_FIXTURES: "true" },
      { json, error },
    );
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5173");
    expect(response.headers.get("vary")).toBe("Origin");
    expect(response.headers.get("access-control-allow-headers"))
      .not.toContain("X-Softprobe-Capture-ID");
    expect(response.headers.get("access-control-allow-headers")).toContain("Baggage");
    expect(response.headers.get("access-control-allow-headers")).toContain("traceparent");
  });

  it("forwards baggage and content-encoding on OTLP trace ingest", async () => {
    const assertion = await mintSoftprobeAssertion(
      { sub: "agent-1", workspace_id: FIXTURE_WORKSPACE_ID, roles: ["ingest"] },
      DEV_ASSERTION_SECRET,
    );
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://thelake.test/v1/traces");
      const headers = new Headers(init?.headers);
      expect(headers.get("baggage")).toBe("sp.session.id=ses_proxy_01");
      expect(headers.get("content-encoding")).toBe("gzip");
      return new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await forwardThelakeRoute(
      new Request("https://explorer.test/api/thelake/v1/traces", {
        method: "POST",
        headers: {
          [ASSERTION_HEADER]: assertion,
          "content-type": "application/x-protobuf",
          "content-encoding": "gzip",
          Baggage: "sp.session.id=ses_proxy_01",
        },
        body: new Uint8Array([0x1f, 0x8b]),
      }),
      {
        THELAKE_URL: "https://thelake.test",
        ASSERTION_HMAC_SECRET: DEV_ASSERTION_SECRET,
      },
      { json, error },
    );
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("rejects the removed capture identity header", async () => {
    const assertion = await mintSoftprobeAssertion(
      { sub: "user-1", workspace_id: FIXTURE_WORKSPACE_ID, roles: ["member"] },
      DEV_ASSERTION_SECRET,
    );
    const response = await forwardThelakeRoute(
      new Request("https://explorer.test/api/thelake/v1/traces", {
        method: "POST",
        headers: { [ASSERTION_HEADER]: assertion, "X-Softprobe-Capture-ID": "legacy" },
        body: "{}",
      }),
      { DEV_FIXTURES: "true" },
      { json, error },
    );
    expect(response.status).toBe(400);
  });

  it("rejects missing assertion", async () => {
    const res = await forwardThelakeRoute(
      new Request("https://explorer.test/api/thelake/v1/llm/sessions/search", { method: "POST" }),
      { DEV_FIXTURES: "true" },
      { json, error },
    );
    expect(res.status).toBe(401);
  });

  it("rejects assertion without workspace_id", async () => {
    const assertion = await mintSoftprobeAssertion(
      { sub: "user-1", tenant_id: 105, roles: ["member"] },
      DEV_ASSERTION_SECRET,
    );
    const res = await forwardThelakeRoute(
      new Request("https://explorer.test/api/thelake/v1/llm/sessions/search", {
        method: "POST",
        headers: { [ASSERTION_HEADER]: assertion },
      }),
      { DEV_FIXTURES: "true" },
      { json, error },
    );
    expect(res.status).toBe(403);
  });

  it("forwards Softprobe assertion and does not send Authorization", async () => {
    const assertion = await mintSoftprobeAssertion(
      {
        sub: "user-1",
        workspace_id: FIXTURE_WORKSPACE_ID,
        roles: ["member"],
      },
      DEV_ASSERTION_SECRET,
    );
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      expect(url).toBe("https://thelake.test/v1/sessions/search");
      const headers = new Headers(init?.headers);
      expect(headers.get(ASSERTION_HEADER)).toBe(assertion);
      expect(headers.get("authorization")).toBeNull();
      expect(headers.get("origin")).toBeNull();
      return new Response(JSON.stringify({ items: [{ session_id: "s1" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await forwardThelakeRoute(
      new Request("https://explorer.test/api/thelake/v1/llm/sessions/search", {
        method: "POST",
        headers: {
          [ASSERTION_HEADER]: assertion,
          Authorization: "Bearer client-session-token",
          "content-type": "application/json",
          Origin: "http://127.0.0.1:5173",
        },
        body: JSON.stringify({ limit: 1 }),
      }),
      {
        THELAKE_URL: "https://thelake.test",
        ASSERTION_HMAC_SECRET: DEV_ASSERTION_SECRET,
      },
      { json, error },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5173");
    expect(res.headers.get("vary")).toBe("Origin");
    const body = (await res.json()) as { items: unknown[] };
    expect(body.items).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("forwards a read key to TheLake for session lookup", async () => {
    const readKey = "softprobe-read-key";
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://thelake.test/v1/sessions/sess_read_01");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe(`Bearer ${readKey}`);
      expect(headers.get(ASSERTION_HEADER)).toBeNull();
      return new Response(JSON.stringify({ session_id: "sess_read_01" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await forwardThelakeRoute(
      new Request("https://explorer.test/api/thelake/v1/llm/sessions/sess_read_01", {
        method: "GET",
        headers: { Authorization: `Bearer ${readKey}` },
      }),
      { THELAKE_URL: "https://thelake.test", ASSERTION_HMAC_SECRET: DEV_ASSERTION_SECRET },
      { json, error },
    );

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("forwards request.signal to upstream fetch so client disconnects cancel TheLake queries", async () => {
    const assertion = await mintSoftprobeAssertion(
      {
        sub: "user-1",
        workspace_id: FIXTURE_WORKSPACE_ID,
        roles: ["member"],
      },
      DEV_ASSERTION_SECRET,
    );
    const clientAbort = new AbortController();
    let upstreamSignal: AbortSignal | null | undefined;

    const fetchMock = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          upstreamSignal = init?.signal;
          if (!upstreamSignal) {
            reject(new Error("missing upstream AbortSignal"));
            return;
          }
          if (upstreamSignal.aborted) {
            reject(new DOMException("The operation was aborted.", "AbortError"));
            return;
          }
          upstreamSignal.addEventListener(
            "abort",
            () => reject(new DOMException("The operation was aborted.", "AbortError")),
            { once: true },
          );
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const pending = forwardThelakeRoute(
      new Request("https://explorer.test/api/thelake/api/search?q=%7B+status+%3D+error+%7D", {
        method: "GET",
        headers: {
          [ASSERTION_HEADER]: assertion,
          origin: "https://explorer.test",
        },
        signal: clientAbort.signal,
      }),
      {
        THELAKE_URL: "https://thelake.test",
        ASSERTION_HMAC_SECRET: DEV_ASSERTION_SECRET,
      },
      { json, error },
    );

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledOnce();
    });
    expect(upstreamSignal).toBeDefined();
    expect(upstreamSignal?.aborted).toBe(false);

    clientAbort.abort();
    const abortedRes = await pending;
    expect(abortedRes.status).toBe(499);
    expect(abortedRes.headers.get("access-control-allow-origin")).toBe("https://explorer.test");
    expect(abortedRes.headers.get("vary")).toBe("Origin");
    expect(abortedRes.headers.get("cache-control")).toBe("no-store");
    expect(upstreamSignal?.aborted).toBe(true);
  });

  it("rethrows genuine upstream fetch failures when request.signal was not aborted", async () => {
    const assertion = await mintSoftprobeAssertion(
      {
        sub: "user-1",
        workspace_id: FIXTURE_WORKSPACE_ID,
        roles: ["member"],
      },
      DEV_ASSERTION_SECRET,
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("upstream socket reset");
      }),
    );

    await expect(
      forwardThelakeRoute(
        new Request("https://explorer.test/api/thelake/api/search?q=%7B%7D", {
          method: "GET",
          headers: { [ASSERTION_HEADER]: assertion },
        }),
        {
          THELAKE_URL: "https://thelake.test",
          ASSERTION_HMAC_SECRET: DEV_ASSERTION_SECRET,
        },
        { json, error },
      ),
    ).rejects.toThrow("upstream socket reset");
  });
});
