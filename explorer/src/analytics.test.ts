import { beforeEach, describe, expect, it } from "vitest";
import {
  _resetAnalyticsForTests,
  classifyAuthOutcome,
  consumePendingAuthEvent,
  DEFAULT_GA_MEASUREMENT_ID,
  HOSTED_PRODUCTION_HOSTNAME,
  initAnalytics,
  normalizeMeasurementId,
  resolveAnalyticsMeasurementId,
  stashPendingAuthEvent,
  trackAgentCreated,
  trackAuthCompletion,
  trackEvent,
  trackFirstTraceReceived,
  trackWorkspaceCreated,
} from "./analytics";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
}

function createFakeWindow(hostname: string) {
  const appendedScripts: Array<{ src: string; async: boolean; attrs: Record<string, string> }> = [];
  const doc = {
    head: {
      appendChild(node: { src: string; async: boolean; attrs: Record<string, string> }) {
        appendedScripts.push(node);
        return node;
      },
    },
    querySelector(selector: string) {
      return (
        appendedScripts.find((s) =>
          Object.entries(s.attrs).some(([k, v]) => selector === `script[${k}="${v}"]`),
        ) ?? null
      );
    },
    createElement() {
      const attrs: Record<string, string> = {};
      return {
        src: "",
        async: false,
        attrs,
        setAttribute(k: string, v: string) {
          attrs[k] = v;
        },
      };
    },
  } as unknown as Document;

  const win = {
    location: { hostname },
    dataLayer: undefined as unknown[] | undefined,
    gtag: undefined as ((...args: unknown[]) => void) | undefined,
    document: doc,
    localStorage: new MemoryStorage(),
    sessionStorage: new MemoryStorage(),
  };

  return { win, appendedScripts };
}

describe("analytics hostname & measurement ID gating", () => {
  beforeEach(() => {
    _resetAnalyticsForTests();
  });

  it("enables GA4 only on explorer.softprobe.ai", () => {
    expect(resolveAnalyticsMeasurementId({ hostname: HOSTED_PRODUCTION_HOSTNAME })).toBe(
      DEFAULT_GA_MEASUREMENT_ID,
    );
    expect(resolveAnalyticsMeasurementId({ hostname: "explorer-staging.softprobe.ai" })).toBeNull();
    expect(resolveAnalyticsMeasurementId({ hostname: "localhost" })).toBeNull();
    expect(resolveAnalyticsMeasurementId({ hostname: "127.0.0.1" })).toBeNull();
    expect(resolveAnalyticsMeasurementId({ hostname: "blackbox.internal.corp" })).toBeNull();
    expect(resolveAnalyticsMeasurementId({ hostname: "" })).toBeNull();
  });

  it("supports explicit disable and valid overrides via VITE_GA_MEASUREMENT_ID", () => {
    expect(normalizeMeasurementId(undefined)).toBe(DEFAULT_GA_MEASUREMENT_ID);
    expect(normalizeMeasurementId("")).toBeNull();
    expect(normalizeMeasurementId("off")).toBeNull();
    expect(normalizeMeasurementId("false")).toBeNull();
    expect(normalizeMeasurementId("not-a-ga-id")).toBeNull();
    expect(normalizeMeasurementId("G-TEST123456")).toBe("G-TEST123456");
    expect(
      resolveAnalyticsMeasurementId({
        hostname: HOSTED_PRODUCTION_HOSTNAME,
        measurementId: "off",
      }),
    ).toBeNull();
  });

  it("never injects scripts or pushes dataLayer events off hosted production", () => {
    const { win, appendedScripts } = createFakeWindow("explorer-staging.softprobe.ai");
    expect(initAnalytics({ win })).toBe(false);
    expect(trackWorkspaceCreated({ win })).toBe(false);
    expect(appendedScripts).toHaveLength(0);
    expect(win.dataLayer).toBeUndefined();
  });

  it("injects gtag.js once and configures cookie_domain auto on hosted production", () => {
    const { win, appendedScripts } = createFakeWindow(HOSTED_PRODUCTION_HOSTNAME);
    expect(initAnalytics({ win })).toBe(true);
    expect(initAnalytics({ win })).toBe(true);
    expect(appendedScripts).toHaveLength(1);
    expect(appendedScripts[0].src).toBe(
      `https://www.googletagmanager.com/gtag/js?id=${DEFAULT_GA_MEASUREMENT_ID}`,
    );
    expect(win.dataLayer).toHaveLength(2);
    expect(Object.prototype.toString.call(win.dataLayer?.[1])).toBe("[object Arguments]");
    expect(Array.from(win.dataLayer?.[1] as ArrayLike<unknown>)).toEqual([
      "config",
      DEFAULT_GA_MEASUREMENT_ID,
      { cookie_domain: "auto", send_page_view: true },
    ]);
  });
});

describe("auth outcome classification and deduplication", () => {
  beforeEach(() => {
    _resetAnalyticsForTests();
  });

  it("classifies freshly created users as sign_up and older users as login", () => {
    const now = Date.parse("2026-12-15T12:00:00Z");
    expect(
      classifyAuthOutcome(
        {
          id: "u1",
          created_at: "2026-12-15T11:59:30Z",
          last_sign_in_at: "2026-12-15T11:59:31Z",
        },
        now,
      ),
    ).toBe("sign_up");

    expect(
      classifyAuthOutcome(
        {
          id: "u2",
          created_at: "2026-10-01T10:00:00Z",
          last_sign_in_at: "2026-12-15T11:59:55Z",
        },
        now,
      ),
    ).toBe("login");
  });

  it("fires sign_up once per user and deduplicates repeated callback runs", () => {
    const { win } = createFakeWindow(HOSTED_PRODUCTION_HOSTNAME);
    const now = Date.parse("2026-12-15T12:00:00Z");

    const first = trackAuthCompletion(
      {
        access_token: "tok-1",
        user: {
          id: "user-123",
          created_at: "2026-12-15T11:59:45Z",
          last_sign_in_at: "2026-12-15T11:59:45Z",
          app_metadata: { provider: "google" },
        },
      },
      { nowMs: now, env: { win } },
    );
    expect(first).toBe("sign_up");

    // StrictMode / duplicate mount with same access_token is ignored
    const duplicateSameToken = trackAuthCompletion(
      {
        access_token: "tok-1",
        user: {
          id: "user-123",
          created_at: "2026-12-15T11:59:45Z",
          last_sign_in_at: "2026-12-15T11:59:45Z",
          app_metadata: { provider: "google" },
        },
      },
      { nowMs: now, env: { win } },
    );
    expect(duplicateSameToken).toBeNull();

    // Subsequent sign-in for the same user within the window downgrades to login
    const secondLogin = trackAuthCompletion(
      {
        access_token: "tok-2",
        user: {
          id: "user-123",
          created_at: "2026-12-15T11:59:45Z",
          last_sign_in_at: "2026-12-15T11:59:50Z",
          app_metadata: { provider: "google" },
        },
      },
      { nowMs: now, env: { win } },
    );
    expect(secondLogin).toBe("login");

    const events = (win.dataLayer ?? [])
      .map((entry) => Array.from(entry as ArrayLike<unknown>))
      .filter((entry) => entry[0] === "event");
    expect(events).toEqual([
      ["event", "sign_up", { method: "google", is_invite: false }],
      ["event", "login", { method: "google", is_invite: false }],
    ]);
  });

  it("consumes stashed email auth outcome across redirect", () => {
    const { win } = createFakeWindow(HOSTED_PRODUCTION_HOSTNAME);
    stashPendingAuthEvent("sign_up", "email", win.sessionStorage);
    const outcome = trackAuthCompletion(
      {
        access_token: "tok-email-1",
        user: {
          id: "user-email-1",
          created_at: "2026-09-01T00:00:00Z",
          last_sign_in_at: "2026-12-15T12:00:00Z",
        },
      },
      { invite: true, env: { win } },
    );
    expect(outcome).toBe("sign_up");
    expect(consumePendingAuthEvent(win.sessionStorage)).toBeNull();
    const events = (win.dataLayer ?? [])
      .map((entry) => Array.from(entry as ArrayLike<unknown>))
      .filter((entry) => entry[0] === "event");
    expect(events).toEqual([["event", "sign_up", { method: "email", is_invite: true }]]);
  });
});

describe("funnel events (non-PII and deduplicated)", () => {
  beforeEach(() => {
    _resetAnalyticsForTests();
  });

  it("tracks workspace_created, agent_created, and deduplicates first_trace_received", () => {
    const { win } = createFakeWindow(HOSTED_PRODUCTION_HOSTNAME);

    expect(trackWorkspaceCreated({ win })).toBe(true);
    expect(
      trackAgentCreated({ framework: "opencode", environment: "production" }, { win }),
    ).toBe(true);
    expect(
      trackFirstTraceReceived(
        { workspaceId: "ws-1", agentId: "ag-1", framework: "opencode", environment: "production" },
        { win },
      ),
    ).toBe(true);
    // Repeated verify for same workspace + agent should not double-count
    expect(
      trackFirstTraceReceived(
        { workspaceId: "ws-1", agentId: "ag-1", framework: "opencode", environment: "production" },
        { win },
      ),
    ).toBe(false);

    const events = (win.dataLayer ?? [])
      .map((entry) => Array.from(entry as ArrayLike<unknown>))
      .filter((entry) => entry[0] === "event");
    expect(events).toEqual([
      ["event", "workspace_created", {}],
      ["event", "agent_created", { framework: "opencode", environment: "production" }],
      ["event", "first_trace_received", { framework: "opencode", environment: "production" }],
    ]);
  });

  it("strips undefined parameters cleanly", () => {
    const { win } = createFakeWindow(HOSTED_PRODUCTION_HOSTNAME);
    trackEvent("custom_check", { kept: "ok", dropped: undefined }, { win });
    const events = (win.dataLayer ?? [])
      .map((entry) => Array.from(entry as ArrayLike<unknown>))
      .filter((entry) => entry[0] === "event");
    expect(events).toEqual([["event", "custom_check", { kept: "ok" }]]);
  });
});
