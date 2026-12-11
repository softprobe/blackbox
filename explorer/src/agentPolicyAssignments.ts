import type { AgentRecord, PolicyRecord } from "./productData";

export function policyAppliesToAgent(policy: PolicyRecord, agent: AgentRecord): boolean {
  return policy.agents.length === 0 || policy.agents.some((id) => id === agent.id || id === agent.name);
}

/** Preserve other assignments and use stable IDs for newly assigned Agents. */
export function planAgentPolicyChanges(policies: PolicyRecord[], agent: AgentRecord, selected: Set<string>) {
  return policies.flatMap((policy) => {
    if (policy.agents.length === 0 || policy.status === "archived") return [];
    const assigned = policyAppliesToAgent(policy, agent);
    if (assigned === selected.has(policy.id)) return [];
    const agents = selected.has(policy.id)
      ? [...policy.agents, agent.id]
      : policy.agents.filter((id) => id !== agent.id && id !== agent.name);
    if (agents.length === 0) throw new Error(`${policy.name} must retain at least one assigned Agent.`);
    return [{ policy, agents }];
  });
}
