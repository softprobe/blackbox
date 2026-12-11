import { describe, expect, it } from "vitest";
import { planAgentPolicyChanges, policyAppliesToAgent } from "./agentPolicyAssignments";
import { INITIAL_POLICIES, type AgentRecord } from "./productData";

const agent: AgentRecord = { id: "agt_1", name: "Refund Agent", framework: "OpenCode", environment: "production", capture: "receiving", lastCapture: null, slack: null };
const policy = (agents: string[]) => ({ ...INITIAL_POLICIES[0], id: "p1", agents });

describe("Agent Policy assignments", () => {
  it("recognizes stable IDs and legacy names without changing tenant-wide policies", () => {
    expect(policyAppliesToAgent(policy([agent.id]), agent)).toBe(true);
    expect(policyAppliesToAgent(policy([agent.name]), agent)).toBe(true);
    expect(planAgentPolicyChanges([policy([])], agent, new Set())).toEqual([]);
  });
  it("preserves peer assignments and adds new assignments by ID", () => {
    expect(planAgentPolicyChanges([policy(["other"])], agent, new Set(["p1"]))[0].agents).toEqual(["other", "agt_1"]);
    expect(planAgentPolicyChanges([policy([agent.id, agent.name, "other"])], agent, new Set())[0].agents).toEqual(["other"]);
  });
  it("does not accidentally turn a last-agent removal into a tenant-wide Policy", () => {
    expect(() => planAgentPolicyChanges([policy([agent.name])], agent, new Set())).toThrow("retain at least one");
  });
});
