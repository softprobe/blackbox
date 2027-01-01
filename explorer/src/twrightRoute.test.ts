// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyRouteToSearchParams, defaultFilters, routeFromSearchParams, writeExplorerUrl } from "./api";
import { currentTwrightUrl, rememberTwrightRun, takeTwrightRun, twrightUrl } from "./twrightRoute";
import { twrightRequest } from "./TwrightRuns";

vi.mock("./auth/workspaces", () => ({ workerAuthBearer: async () => "session-token" }));
afterEach(() => {
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

describe("Twright in Explorer", () => {
  const run = "a".repeat(32);
  it("keeps a run selection across page boot and one Google callback", () => {
    const path = twrightUrl(run, "#case=3&tab=generated+code&file=injection");
    history.replaceState(null, "", path);
    const route = routeFromSearchParams(new URLSearchParams(location.search));
    expect(route).toEqual({ kind: "tab", tab: "twright" });
    writeExplorerUrl(defaultFilters(), route);
    expect(currentTwrightUrl()).toBe(path);
    rememberTwrightRun();
    history.replaceState(null, "", "/auth/callback#access_token=x");
    expect(takeTwrightRun()).toBe(path);
    expect(takeTwrightRun()).toBeNull();
    const other = applyRouteToSearchParams(new URL(path, location.origin).searchParams, { kind: "tab", tab: "traces" });
    expect(other.toString()).toBe("tab=traces");
  });
  it("keeps a nested Git selection through login without leaking it into telemetry", () => {
    const path="/explorer?twright=flows&repo=team%2Frepo&ref=tests%2Fdraft&path=orders%2Fone.flow.md";
    history.replaceState(null,"",path+"&access_token=secret");
    const route=routeFromSearchParams(new URLSearchParams(location.search));
    expect(route).toEqual({kind:"tab",tab:"twright"});
    rememberTwrightRun();
    expect(takeTwrightRun()).toBe(path);
    const next=applyRouteToSearchParams(new URL(path,location.origin).searchParams,{kind:"tab",tab:"traces"});
    expect(next.toString()).toBe("tab=traces");
  });
  it("never reflects arbitrary redirects or auth fragments", () => {
    expect(twrightUrl("//example.com", "#access_token=x&attempt=2")).toBe("/explorer?twright=runs#attempt=2");
    expect(twrightUrl(null, "#live=abcd-1234")).toBe("/explorer?twright=runs#live=abcd-1234");
  });
  it("sends only the current user and workspace to the same-origin API", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const { signal } = new AbortController();
    for (const path of ["https://untrusted.example", "/session", "/api/runs/../qa", "/api/runs?jwt=bad", "/api/qa/start"]) {
      await expect(twrightRequest("w", path, {}, signal)).rejects.toThrow();
    }
    await expect(twrightRequest("w", "/api/runs", { method: "POST" }, signal)).rejects.toThrow();
    await twrightRequest("w", "/api/qa/start", { method: "POST", body: "{}", headers: { Authorization: "forged" } }, signal);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith("/qa/workspace/api/qa/start", expect.objectContaining({
      body: "{}", method: "POST", signal, credentials: "omit", redirect: "error",
      headers: { Authorization: "Bearer session-token", "X-Workspace-Id": "w", "Content-Type": "application/json" },
    }));
  });
});
