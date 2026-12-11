/** Shared constants/helpers for Create Agent + Connect Agent steps. */

export const AGENT_SETUP_ENVIRONMENTS = ["production", "staging", "development"] as const;

export const VERIFY_POLL_MS = 3000;
export const VERIFY_TIMEOUT_MS = 90_000;

export type VerifyStatus = "ready" | "checking" | "verified";

export function agentIdFromName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "new-agent";
}

export function environmentLabel(value: string): string {
  if (value === "production") return "Production";
  if (value === "staging") return "Staging";
  if (value === "development") return "Development";
  return value;
}
