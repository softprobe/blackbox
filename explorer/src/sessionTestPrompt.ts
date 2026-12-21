import { validateRawSessionId } from "./payloadNormalizer";

export type TestAuthoringPlatform = "web" | "ios" | "android";
export type SessionTestPlatform = TestAuthoringPlatform;
export type TestAuthoringFlow = "spec" | "session" | "regression";

export interface SessionTestPromptInput {
  sessionId?: string;
  traceId?: string;
  workspaceId?: string;
  platform?: TestAuthoringPlatform;
  goal?: string;
  targetUrl?: string;
}

export function resolveTestAuthoringFlow(
  input: Pick<SessionTestPromptInput, "sessionId" | "traceId">,
): TestAuthoringFlow {
  if (validateRawSessionId(input.sessionId) !== null) return "session";
  if (input.traceId?.trim()) return "regression";
  return "spec";
}

export function buildSessionTestPrompt(input: SessionTestPromptInput): string {
  const sessionId = validateRawSessionId(input.sessionId) ?? undefined;
  const traceId = input.traceId?.trim() || undefined;
  const workspaceId = input.workspaceId?.trim() || undefined;
  const goal = input.goal?.trim() || undefined;
  const targetUrl = input.targetUrl?.trim() || undefined;
  const platform: TestAuthoringPlatform = input.platform ?? "web";
  const flow = resolveTestAuthoringFlow({ sessionId, traceId });

  const lead =
    flow === "session"
      ? `Author and verify a ${platform} E2E test from Softprobe session \`${sessionId}\`.`
      : flow === "regression"
        ? `Author and verify a ${platform} regression test from failing trace \`${traceId}\`.`
        : `Author and verify a ${platform} E2E test${goal ? `: ${goal}` : "."}`;

  const context = [
    ...(workspaceId ? [`Workspace: ${workspaceId}`] : []),
    ...(sessionId && traceId ? [`Focus trace: ${traceId}`] : []),
    ...(targetUrl ? [`Target URL: ${targetUrl}`] : []),
    ...(flow !== "spec" && goal ? [`Goal: ${goal}`] : []),
  ];

  return [
    lead,
    ...context,
    "Use the Softprobe `ui-testing` skill with Blackbox MCP, and run the generated test locally until it passes.",
  ].join("\n");
}
