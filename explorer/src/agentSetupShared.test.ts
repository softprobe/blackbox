import { describe, expect, it } from "vitest";
import { agentIdFromName, environmentLabel } from "./agentSetupShared";

describe("agentIdFromName", () => {
  it("slugifies display names", () => {
    expect(agentIdFromName("Support Refund Agent")).toBe("support-refund-agent");
  });

  it("falls back when empty", () => {
    expect(agentIdFromName("!!!")).toBe("new-agent");
  });
});

describe("environmentLabel", () => {
  it("labels known environments", () => {
    expect(environmentLabel("production")).toBe("Production");
    expect(environmentLabel("staging")).toBe("Staging");
    expect(environmentLabel("development")).toBe("Development");
  });

  it("passes through unknown values", () => {
    expect(environmentLabel("custom")).toBe("custom");
  });
});
