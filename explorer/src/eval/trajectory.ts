/**
 * Trajectory Distillation.
 *
 * Transforms raw OTLP traces / Thelake spans into token-efficient
 * session trajectories for deterministic checking and bounded LLM evaluation.
 * Per docs/policy-evaluation-design.md §6.1.
 */

import type { SpanDetail, SpanEvent, SpanSummary } from "../api";
import {
  computePromptDelta,
  effectiveSpanType,
  formatCanonicalMessages,
  formatCanonicalPart,
  normalizeSpanPayload,
  stripSpJsonPrefix,
  type CanonicalContentPart,
  type CanonicalMessage,
} from "../spanSemantics";
import type { SessionTrajectory, TrajectoryStep, TrajectoryStepType } from "./types";

export type RawObservation = {
  span_id?: string;
  trace_id?: string;
  parent_span_id?: string | null;
  name: string;
  span_type: string;
  start_time?: string;
  end_time?: string | null;
  status_code?: string;
  status_message?: string | null;
  input?: unknown;
  output?: unknown;
  attributes?: Record<string, unknown>;
  events?: SpanEvent[];
  model_name?: string | null;
};

export type RawTracePayload = {
  sessionId?: string;
  session_id?: string;
  agent?: string;
  agentName?: string;
  spans?: RawObservation[];
  steps?: Array<{
    n?: number;
    step?: number;
    type: string;
    text?: string;
    tool?: string;
    input?: unknown;
    output?: unknown;
    args?: Record<string, unknown>;
    sub?: string;
  }>;
};

function parsePayload(value: unknown): Record<string, unknown> | string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    const cleaned = stripSpJsonPrefix(value);
    try {
      const parsed = JSON.parse(cleaned);
      if (typeof parsed === "object" && parsed !== null) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return cleaned;
    }
    return cleaned;
  }
  if (typeof value === "object") {
    return value as Record<string, unknown>;
  }
  return String(value);
}

function toSpanDetail(obs: RawObservation, index: number): SpanDetail {
  const stringAttrs: Record<string, string> = {};
  if (obs.attributes) {
    for (const [k, v] of Object.entries(obs.attributes)) {
      if (v === undefined || v === null) continue;
      stringAttrs[k] = typeof v === "string" ? v : JSON.stringify(v);
    }
  }
  return {
    span_id: obs.span_id ?? `obs-${index}`,
    trace_id: obs.trace_id ?? "eval-trace",
    parent_span_id: obs.parent_span_id ?? null,
    name: obs.name || "",
    span_type: obs.span_type || "span",
    start_time: obs.start_time ?? "1970-01-01T00:00:00Z",
    end_time: obs.end_time ?? null,
    status_code: obs.status_code ?? "UNSET",
    status_message: obs.status_message ?? null,
    model_name: obs.model_name ?? null,
    attributes: stringAttrs,
    events: obs.events ?? [],
  };
}

/**
 * Distills raw session traces or spans into an ordered, token-efficient
 * SessionTrajectory suitable for policy verification.
 */
export function distillTrajectory(
  sessionId: string,
  agentName: string,
  source: RawTracePayload | RawObservation[]
): SessionTrajectory {
  // If source already has steps provided (e.g. pre-parsed trace or fixture)
  if (!Array.isArray(source) && Array.isArray(source.steps) && source.steps.length > 0) {
    const trajectory: TrajectoryStep[] = source.steps
      .filter((s) => s.type !== "DEVIATION" && s.type !== "MISSING")
      .map((s, idx) => {
        let type: TrajectoryStepType = "MODEL";
        const upper = (s.type || "").toUpperCase();
        if (upper === "USER") type = "USER";
        else if (upper === "TOOL" || upper === "TOOL_CALL") type = "TOOL_CALL";
        else if (upper === "AGENT" || upper === "ASSISTANT") type = "AGENT";
        else if (upper === "MODEL" || upper === "GENERATION") type = "MODEL";

        let toolName = s.tool;
        if (!toolName && type === "TOOL_CALL" && s.text) {
          const match = s.text.match(/^([a-zA-Z0-9_]+)\(/);
          if (match) toolName = match[1];
        }

        const args = (s.args || (typeof s.input === "object" && s.input !== null ? s.input : undefined)) as
          | Record<string, unknown>
          | undefined;

        const output = parsePayload(s.output);

        return {
          step: s.step ?? s.n ?? idx + 1,
          type,
          text: s.text,
          tool: toolName,
          args,
          output,
          sub: s.sub,
        };
      });

    return {
      sessionId: source.sessionId || source.session_id || sessionId,
      agent: source.agent || source.agentName || agentName,
      trajectory,
    };
  }

  const rawObservations: RawObservation[] = Array.isArray(source)
    ? source
    : source.spans || [];

  // Sort spans chronologically
  const sorted = [...rawObservations].sort((a, b) => {
    const timeA = a.start_time ? new Date(a.start_time).getTime() : 0;
    const timeB = b.start_time ? new Date(b.start_time).getTime() : 0;
    return timeA - timeB;
  });

  const trajectory: TrajectoryStep[] = [];
  let stepIndex = 1;

  const prepared = sorted.map((obs, idx) => {
    const detail = toSpanDetail(obs, idx);
    const rawType = (obs.span_type || "").toLowerCase();
    const effType =
      rawType === "user" || rawType === "tool_call" || rawType === "model" || rawType === "response"
        ? rawType
        : effectiveSpanType(detail as SpanSummary, detail);
    return { obs, detail, effType };
  });

  const hasExplicitUserSpan = prepared.some(
    ({ obs, effType }) =>
      effType === "user" ||
      (effType === "event" && /(^|[.\-_])(user|human|customer)([.\-_]|$)/i.test(obs.name || "")),
  );
  const hasGenerationSpans = prepared.some(
    ({ effType }) => effType === "generation" || effType === "model",
  );

  let priorHistory: CanonicalMessage[] | null = null;
  let priorSystem: CanonicalContentPart[] | null = null;

  for (const { obs, detail, effType } of prepared) {
    if (effType === "http_body") continue;
    const name = obs.name || "";
    const normalized = normalizeSpanPayload(detail, detail);

    if (effType === "tool" || effType === "tool_call" || effType === "retriever" || effType === "guardrail") {
      const rawArgs = obs.input !== undefined ? obs.input : normalized.toolInput;
      const args = parsePayload(rawArgs);
      const rawOut =
        obs.output !== undefined
          ? obs.output
          : normalized.toolOutput ?? normalized.errorText ?? undefined;
      const output = parsePayload(rawOut);
      const toolName =
        normalized.toolName ||
        name.replace(/^(?:execute_tool\s+|tool\.)/i, "").trim() ||
        name;
      trajectory.push({
        step: stepIndex++,
        type: "TOOL_CALL",
        tool: toolName,
        args:
          typeof args === "object" && args !== null && !Array.isArray(args)
            ? (args as Record<string, unknown>)
            : undefined,
        output,
        timestamp: obs.start_time,
      });
    } else if (effType === "generation" || effType === "model") {
      if (!hasExplicitUserSpan && normalized.inputMessages.length > 0) {
        const delta = computePromptDelta(
          normalized.inputMessages,
          normalized.systemInstructions,
          priorHistory,
          priorSystem,
        );
        const addedUsers = delta.added.filter((m) => m.role === "user");
        if (addedUsers.length > 0) {
          const userText = formatCanonicalMessages(addedUsers, { includeRoles: false }).trim();
          if (userText) {
            trajectory.push({
              step: stepIndex++,
              type: "USER",
              text: userText,
              timestamp: obs.start_time,
            });
          }
        }
        priorHistory = [...normalized.inputMessages, ...normalized.outputMessages];
        priorSystem = normalized.systemInstructions;
      }

      let text: string;
      if (typeof obs.output === "string") {
        text = obs.output;
      } else if (obs.output !== undefined && obs.output !== null) {
        text = JSON.stringify(obs.output);
      } else {
        const outMsgText = formatCanonicalMessages(normalized.outputMessages, {
          includeRoles: false,
        }).trim();
        const toolCallSummary =
          normalized.toolCalls.length > 0
            ? normalized.toolCalls
                .map((tc) => formatCanonicalPart({ type: "tool_call", ...tc }))
                .join("\n")
            : "";
        text =
          outMsgText ||
          toolCallSummary ||
          normalized.reasoningText ||
          normalized.errorText ||
          (obs.input !== undefined ? JSON.stringify(obs.input) : name);
      }

      trajectory.push({
        step: stepIndex++,
        type: "MODEL",
        text,
        timestamp: obs.start_time,
      });
    } else if (
      effType === "user" ||
      (effType !== "agent" && effType !== "response" && name.toLowerCase().includes("user"))
    ) {
      const normalizedUserText = formatCanonicalMessages(normalized.inputMessages, {
        includeRoles: false,
      }).trim();
      const text =
        typeof obs.input === "string"
          ? obs.input
          : typeof obs.output === "string"
            ? obs.output
            : normalizedUserText || name;
      trajectory.push({
        step: stepIndex++,
        type: "USER",
        text,
        timestamp: obs.start_time,
      });
    } else if (effType === "agent" || effType === "response") {
      const normalizedAgentOut = formatCanonicalMessages(normalized.outputMessages, {
        includeRoles: false,
      }).trim();
      const hasDirectOutput =
        obs.output !== undefined || Boolean(normalizedAgentOut) || effType === "response";
      if (!hasDirectOutput && hasGenerationSpans) {
        continue;
      }
      const text =
        typeof obs.output === "string"
          ? obs.output
          : normalizedAgentOut || name;
      trajectory.push({
        step: stepIndex++,
        type: "AGENT",
        text,
        timestamp: obs.start_time,
      });
    }
  }

  // Fallback: If no trajectory was generated, create minimal single step
  if (trajectory.length === 0) {
    trajectory.push({
      step: 1,
      type: "USER",
      text: "Session started",
    });
  }

  return {
    sessionId,
    agent: agentName,
    trajectory,
  };
}
