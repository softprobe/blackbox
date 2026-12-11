import { describe, expect, it } from "vitest";
import {
  buildSessionTestPrompt,
  resolveTestAuthoringFlow,
} from "./sessionTestPrompt";

describe("resolveTestAuthoringFlow", () => {
  it("routes sessionId to session, traceId-only to regression, and neither to spec", () => {
    expect(resolveTestAuthoringFlow({ sessionId: "sess_1" })).toBe("session");
    expect(resolveTestAuthoringFlow({ sessionId: "sess_1", traceId: "tr_1" })).toBe("session");
    expect(resolveTestAuthoringFlow({ traceId: "tr_1" })).toBe("regression");
    expect(resolveTestAuthoringFlow({})).toBe("spec");
  });
});

describe("buildSessionTestPrompt", () => {
  it("returns one concise prompt for recorded sessions and points to the blackbox skill", () => {
    const prompt = buildSessionTestPrompt({
      sessionId: "sess_123",
      workspaceId: "ws-1",
      traceId: "tr-9",
      platform: "web",
      goal: "Verify booking confirmation",
    });

    expect(prompt).toContain("Softprobe session `sess_123`");
    expect(prompt).toContain("Workspace: ws-1");
    expect(prompt).toContain("Focus trace: tr-9");
    expect(prompt).toContain("Goal: Verify booking confirmation");
    expect(prompt).toContain("`ui-testing` skill");
    expect(prompt).not.toContain("get_session_semantic_actions");
    expect(prompt).not.toContain("get_trace");
    expect(prompt).not.toContain("[non-interactive]");
    expect(prompt).not.toContain("SP_SECRET_");
  });

  it("supports plain-English spec authoring without sessionId", () => {
    const prompt = buildSessionTestPrompt({
      goal: "Verify flight checkout confirms email",
      targetUrl: "http://127.0.0.1:8080",
      platform: "web",
    });

    expect(prompt).toContain("web E2E test: Verify flight checkout confirms email");
    expect(prompt).toContain("Target URL: http://127.0.0.1:8080");
    expect(prompt).toContain("`ui-testing` skill");
  });

  it("supports regression authoring from traceId without sessionId", () => {
    const prompt = buildSessionTestPrompt({
      traceId: "trace_fail_42",
      goal: "Catch dropped webhook",
      platform: "android",
    });

    expect(prompt).toContain("android regression test from failing trace `trace_fail_42`");
    expect(prompt).toContain("Goal: Catch dropped webhook");
    expect(prompt).toContain("`ui-testing` skill");
  });
});
