import type { SpanDetail, SpanSummary } from "./api";
import {
  isArexReplaySpan,
  resolveTraceEffectiveParents,
} from "./spUnifiedTrace";
import {
  completionOf,
  deriveRounds,
  isThought,
  parseJsonAttr,
  plainText,
  splitTurns,
  type ChildTurn,
  type Round,
} from "./derive";
import {
  formatDuration,
  formatTokens,
  isSkillToolName,
  skillNameFromDetail,
} from "./productSessionMap";
import {
  describePayloadFieldStatus,
  formatDomainInputPayload,
  formatDomainOutputPayload,
  hasHttpProtocolContext,
  normalizeSpanPayloads,
} from "./payloadNormalizer";
import {
  computePromptDelta,
  computeSessionPromptDeltas,
  effectiveSpanType,
  formatCanonicalMessages,
  formatCanonicalPart,
  formatStructuredValue,
  nearestAgentAncestor,
  normalizeSpanPayload,
  type NormalizeSpanContext,
  type PromptDeltaResult,
  type RetrievedDocument,
} from "./spanSemantics";

export type SessionViewMode = "trajectory" | "trace" | "evidence" | "e2e" | "replay" | "labels";

export const SESSION_VIEW_MODES: SessionViewMode[] = [
  "trajectory",
  "trace",
  "evidence",
  "e2e",
  "replay",
  "labels",
];

export function parseSessionViewMode(raw: string | null | undefined): SessionViewMode {
  if (
    raw === "trace" ||
    raw === "evidence" ||
    raw === "trajectory" ||
    raw === "e2e" ||
    raw === "replay" ||
    raw === "labels"
  ) {
    return raw;
  }
  return "trajectory";
}

/**
 * Pure web + OBI sessions contain HTTP spans without LLM generation spans.
 * Defaulting those sessions to Graph ("e2e") avoids landing on an empty
 * Trajectory pane while preserving Trajectory as the default whenever any
 * generation span exists or the caller passed an explicit URL view.
 */
export function preferredSessionViewMode(
  spans: ReadonlyArray<{
    span_type?: string | null;
    attributes?: Record<string, string> | undefined;
  }>,
  explicitView?: SessionViewMode,
): SessionViewMode {
  if (explicitView !== undefined) return explicitView;
  if (spans.length === 0) return "trajectory";
  const hasGeneration = spans.some(
    (s) =>
      s.span_type === "generation" ||
      s.attributes?.["sp.observation.type"] === "generation",
  );
  if (hasGeneration) return "trajectory";
  const hasHttp = spans.some(
    (s) =>
      (s.span_type ?? "").toLowerCase().includes("http") ||
      Boolean(
        s.attributes?.["http.request.method"] ||
          s.attributes?.["http.method"] ||
          s.attributes?.["url.path"],
      ),
  );
  return hasHttp ? "e2e" : "trajectory";
}

export type TrajectoryNodeKind =
  | "user"
  | "assistant"
  | "thought"
  | "tool"
  | "skill"
  | "retriever"
  | "round"
  | "turn"
  | "system"
  | "error";

export type TrajectoryNode = {
  id: string;
  kind: TrajectoryNodeKind;
  label: string;
  preview?: string;
  childSummary?: string;
  status?: "Failed";
  duration?: string;
  turnIndex?: number;
  roundIndex?: number;
  tokens?: string;
  model?: string;
  depth?: number;
  children?: TrajectoryNode[];
  input?: string;
  output?: string;
  systemText?: string;
  priorHistoryCount?: number;
  priorHistoryText?: string;
  toolCalls?: Array<{ id?: string; name: string; arguments: unknown }>;
  reasoningText?: string;
  retrievedDocuments?: RetrievedDocument[];
  errorText?: string;
};

export type TrajectoryTurn = {
  id: string;
  index: number;
  label: string;
  preview?: string;
  status?: "Failed";
  duration?: string;
  tokens?: string;
  inputPreview?: string;
  outputPreview?: string;
  rounds: TrajectoryNode[];
  nested?: TrajectoryTurn[];
};

export type SessionTrajectory = {
  turns: TrajectoryTurn[];
  narrative: TrajectoryNode[];
  traceRoots: TrajectoryNode[];
  byId: Map<string, TrajectoryNode>;
  roundCount: number;
};

function truncate(s: string, max = 160): string {
  const t = s.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1)}…`;
}

function attrText(detail: SpanDetail | undefined, key: string): string {
  if (!detail?.attributes) return "";
  const raw = detail.attributes[key];
  if (!raw) return "";
  const parsed = parseJsonAttr<unknown>(raw);
  return plainText(parsed ?? raw).trim();
}

function spanDuration(obs: SpanSummary): string | undefined {
  if (!obs.end_time) return undefined;
  const label = formatDuration(obs.start_time, obs.end_time);
  return label === "—" ? undefined : label;
}

function spanTotalTokens(obs: SpanSummary): number {
  if (obs.total_tokens != null && obs.total_tokens > 0) return obs.total_tokens;
  if (obs.input_tokens != null || obs.output_tokens != null) {
    return (obs.input_tokens ?? 0) + (obs.output_tokens ?? 0);
  }
  return 0;
}

function generationBodyText(detail: SpanDetail | undefined): string {
  const completion = completionOf(detail);
  if (completion.text) return completion.text;
  const normalized = detail ? normalizeSpanPayload(detail, detail) : null;
  if (normalized) {
    const textParts = normalized.outputMessages.flatMap((m) =>
      m.parts.filter((p): p is { type: "text"; text: string } => p.type === "text" && p.text.trim().length > 0),
    );
    if (textParts.length > 0) {
      return textParts.map((p) => p.text).join("\n\n");
    }
  }
  return "";
}

export function promptTextFromDetail(
  detail: SpanDetail | undefined,
  delta?: PromptDeltaResult,
): string {
  if (!detail) return "";
  if (delta && delta.addedMessages.length > 0) {
    const addedUsers = delta.addedMessages.filter((m) => m.role === "user");
    const picked = addedUsers.length > 0 ? addedUsers : delta.addedMessages;
    const text = formatCanonicalMessages(picked, { includeRoles: false }).trim();
    if (text) return text;
  }
  const normalized = normalizeSpanPayload(detail, detail);
  if (normalized.inputMessages.length > 0) {
    const users = normalized.inputMessages.filter((m) => m.role === "user");
    // In multi-turn sessions where each turn replays full chat history, the
    // latest user message is the prompt that initiated this turn.
    const picked = users.length > 0 ? [users[users.length - 1]!] : normalized.inputMessages;
    const text = formatCanonicalMessages(picked, { includeRoles: false }).trim();
    if (text) return text;
  }
  return attrText(detail, "sp.input");
}

function isUserEvent(obs: SpanSummary): boolean {
  if (obs.span_type !== "event") return false;
  return /(^|[.\-_])(user|human|customer)([.\-_]|$)/i.test(obs.name);
}

function syntheticUserFromGenerations(
  spans: SpanSummary[],
  details: Map<string, SpanDetail>,
  turnIndex?: number,
  promptDeltas?: Map<string, PromptDeltaResult>,
): TrajectoryNode | null {
  const gens = spans
    .filter((s) => effectiveSpanType(s, details.get(s.span_id) ?? (s as SpanDetail)) === "generation")
    .sort((a, b) => Date.parse(a.start_time) - Date.parse(b.start_time));
  for (const gen of gens) {
    const detail = details.get(gen.span_id) ?? (gen as SpanDetail);
    const delta = promptDeltas?.get(gen.span_id);
    const body = promptTextFromDetail(detail, delta);
    if (!body.trim()) continue;
    return {
      id: `${gen.span_id}:user-prompt`,
      kind: "user",
      label: "User",
      preview: truncate(body, 140),
      duration: undefined,
      turnIndex,
      output: body,
      input: body,
    };
  }
  return null;
}

function thoughtOutput(act: SpanSummary, detail: SpanDetail | undefined): string {
  if (detail) {
    const normalized = normalizeSpanPayload(act, detail);
    if (normalized.reasoningBlocks.length > 0) {
      return normalized.reasoningBlocks.join("\n\n").trim();
    }
  }
  return attrText(detail, "sp.output");
}

export function humanizeToolPayload(raw: string | undefined): {
  title?: string;
  summary?: string;
} {
  if (!raw?.trim()) return {};
  const parsed = parseJsonAttr<{ title?: unknown; output?: unknown; text?: unknown }>(raw);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const title =
      typeof parsed.title === "string" && parsed.title.trim()
        ? parsed.title.trim()
        : undefined;
    const body =
      (typeof parsed.output === "string" && parsed.output) ||
      (typeof parsed.text === "string" && parsed.text) ||
      undefined;
    if (title || body) {
      return {
        title,
        summary: body ? truncate(plainText(body), 100) : undefined,
      };
    }
  }
  const t = raw.trim();
  return { summary: truncate(t, 100) };
}

function toolListLabel(toolName: string): string {
  return toolName;
}

function toolListPreview(output?: string, failed?: boolean): string | undefined {
  const { summary } = humanizeToolPayload(output);
  if (!summary) return failed ? "failed" : undefined;
  return summary;
}

function formatRetrievedDocsText(docs: RetrievedDocument[]): string {
  return docs
    .map((doc, idx) => {
      const headerBits = [
        doc.id ? `[${doc.id}]` : `[Document ${idx + 1}]`,
        doc.score !== undefined ? `score=${doc.score}` : null,
      ].filter(Boolean);
      return `${headerBits.join(" ")}\n${doc.content}`;
    })
    .join("\n\n");
}

export function foldRoundActs(
  acts: SpanSummary[],
  details: Map<string, SpanDetail>,
): { thought: TrajectoryNode | null; tools: TrajectoryNode[] } {
  const seenThought = new Set<string>();
  const thoughtParts: string[] = [];
  let thoughtId: string | null = null;
  let thoughtFailed = false;
  const tools: TrajectoryNode[] = [];

  const sorted = [...acts].sort(
    (a, b) => Date.parse(a.start_time) - Date.parse(b.start_time),
  );

  for (const act of sorted) {
    const detail = details.get(act.span_id) ?? (act as SpanDetail);
    const effType = effectiveSpanType(act, detail);

    if (isThought(act)) {
      const txt = thoughtOutput(act, detail);
      const key = txt || act.span_id;
      if (seenThought.has(key)) continue;
      seenThought.add(key);
      if (!thoughtId) thoughtId = act.span_id;
      if (txt) thoughtParts.push(txt);
      if (act.status_code === "ERROR") thoughtFailed = true;
      continue;
    }

    if (effType === "retriever") {
      const normalized = normalizeSpanPayload(act, detail);
      const label = normalized.toolName || act.name;
      const input =
        formatStructuredValue(normalized.toolInput) ||
        formatCanonicalMessages(normalized.inputMessages) ||
        attrText(detail, "sp.input") ||
        undefined;
      const docs = normalized.retrievedDocuments;
      const output =
        (docs.length > 0 ? formatRetrievedDocsText(docs) : "") ||
        formatStructuredValue(normalized.toolOutput) ||
        attrText(detail, "sp.output") ||
        undefined;
      const failed = act.status_code === "ERROR";
      tools.push({
        id: act.span_id,
        kind: "retriever",
        label,
        preview:
          docs.length > 0
            ? `${docs.length} document${docs.length === 1 ? "" : "s"}`
            : toolListPreview(output, failed),
        status: failed ? "Failed" : undefined,
        duration: spanDuration(act),
        input,
        output,
        retrievedDocuments: docs.length > 0 ? docs : undefined,
        errorText: normalized.errorText ?? undefined,
      });
      continue;
    }

    if (effType === "tool" || effType === "guardrail") {
      const normalized = normalizeSpanPayload(act, detail);
      const toolName = normalized.toolName || act.name;
      const input =
        formatStructuredValue(normalized.toolInput) ||
        attrText(detail, "sp.input") ||
        undefined;
      const rawOut =
        formatStructuredValue(normalized.toolOutput) ||
        attrText(detail, "sp.output") ||
        undefined;
      const failed = act.status_code === "ERROR";
      const errText = normalized.errorText ?? undefined;
      const output =
        failed && errText
          ? rawOut && rawOut !== errText
            ? `${errText}\n\n${rawOut}`
            : errText
          : rawOut;
      const previewRaw = detail.attributes?.["sp.output"] ?? output;

      if (isSkillToolName(toolName)) {
        const skillFromInput =
          normalized.toolInput &&
          typeof normalized.toolInput === "object" &&
          !Array.isArray(normalized.toolInput) &&
          typeof (normalized.toolInput as { name?: unknown }).name === "string"
            ? ((normalized.toolInput as { name: string }).name.trim() || undefined)
            : undefined;
        const skillName = skillNameFromDetail(detail) ?? skillFromInput;
        tools.push({
          id: act.span_id,
          kind: "skill",
          label: skillName ?? toolName,
          preview: toolListPreview(previewRaw, failed),
          status: failed ? "Failed" : undefined,
          duration: spanDuration(act),
          input,
          output,
          errorText: errText,
        });
      } else {
        tools.push({
          id: act.span_id,
          kind: "tool",
          label: toolListLabel(toolName),
          preview: toolListPreview(previewRaw, failed),
          status: failed ? "Failed" : undefined,
          duration: spanDuration(act),
          input,
          output,
          errorText: errText,
        });
      }
      continue;
    }

    const normalized = normalizeSpanPayload(act, detail);
    const canonicalPayloads = normalizeSpanPayloads(detail);
    const isHttpDetail = hasHttpProtocolContext(detail);
    const httpCanonicalIn: string | null =
      canonicalPayloads.http.requestBody.status === "present"
        ? canonicalPayloads.http.requestBody.value
        : isHttpDetail
          ? describePayloadFieldStatus(canonicalPayloads.http.requestBody, "Request body")
          : null;
    const httpCanonicalOut: string | null =
      canonicalPayloads.http.responseBody.status === "present"
        ? canonicalPayloads.http.responseBody.value
        : isHttpDetail
          ? describePayloadFieldStatus(canonicalPayloads.http.responseBody, "Response body")
          : null;
    const canonicalIn: string | null =
      httpCanonicalIn ?? formatDomainInputPayload(canonicalPayloads);
    const canonicalOut: string | null =
      httpCanonicalOut ?? formatDomainOutputPayload(canonicalPayloads);
    const spIn = attrText(detail, "sp.input");
    const normIn = formatCanonicalMessages(normalized.inputMessages);
    const resolvedInput =
      httpCanonicalIn !== null
        ? httpCanonicalIn
        : spIn || normIn || (canonicalIn !== null ? canonicalIn : undefined);
    const spOut = attrText(detail, "sp.output");
    const normOut = formatCanonicalMessages(normalized.outputMessages);
    const resolvedOutput =
      httpCanonicalOut !== null
        ? httpCanonicalOut
        : spOut ||
          normOut ||
          (canonicalOut !== null ? canonicalOut : normalized.errorText || undefined);
    const previewSource = resolvedOutput ?? "";
    tools.push({
      id: act.span_id,
      kind: act.status_code === "ERROR" ? "error" : "system",
      label: act.name,
      preview: previewSource
        ? truncate(humanizeToolPayload(previewSource).summary ?? previewSource, 80)
        : undefined,
      status: act.status_code === "ERROR" ? "Failed" : undefined,
      duration: spanDuration(act),
      input: resolvedInput,
      output: resolvedOutput,
      errorText: normalized.errorText ?? undefined,
    });
  }

  if (!thoughtId || thoughtParts.length === 0) {
    return { thought: null, tools };
  }

  const combined = thoughtParts.join("\n\n");
  return {
    thought: {
      id: thoughtId,
      kind: "thought",
      label: "Thought",
      preview: truncate(combined, 120),
      status: thoughtFailed ? "Failed" : undefined,
      output: combined,
    },
    tools,
  };
}

export function roundToNode(
  round: Round,
  details: Map<string, SpanDetail>,
  turnIndex: number,
  promptDeltas?: Map<string, PromptDeltaResult>,
  turnContext?: NormalizeSpanContext,
): TrajectoryNode {
  const gen = round.gen;
  const detail = details.get(gen.span_id) ?? (gen as SpanDetail);
  const normalized = normalizeSpanPayload(gen, detail, turnContext);
  const delta =
    promptDeltas?.get(gen.span_id) ??
    computePromptDelta(normalized.inputMessages, normalized.systemInstructions, null);

  const body = generationBodyText(detail);
  const { thought, tools } = foldRoundActs(round.acts, details);
  const failed = gen.status_code === "ERROR";
  const children: TrajectoryNode[] = [];
  if (thought) {
    children.push({ ...thought, turnIndex, roundIndex: round.index });
  }
  for (const t of tools) {
    children.push({ ...t, turnIndex, roundIndex: round.index });
  }
  if (body.trim()) {
    children.push({
      id: `${gen.span_id}:assistant`,
      kind: "assistant",
      label: "Assistant",
      preview: truncate(body, 120),
      turnIndex,
      roundIndex: round.index,
      output: body,
    });
  }

  const inlineReasoning =
    normalized.reasoningBlocks.length > 0
      ? normalized.reasoningBlocks.join("\n\n").trim()
      : undefined;
  const reasoningText = thought?.output || inlineReasoning || undefined;

  const toolCalls = normalized.toolCalls.length > 0 ? normalized.toolCalls : undefined;
  const formattedToolCalls = toolCalls
    ? toolCalls
        .map((tc) => formatCanonicalPart({ type: "tool_call", ...tc }))
        .join("\n\n")
    : "";

  const deltaInputText = formatCanonicalMessages(delta.addedMessages).trim();
  const fullInputText = formatCanonicalMessages(normalized.inputMessages).trim();
  const inputText =
    deltaInputText || fullInputText || attrText(detail, "sp.input") || undefined;

  const priorHistoryText =
    delta.priorMessages.length > 0
      ? formatCanonicalMessages(delta.priorMessages, { includeRoles: true })
      : undefined;
  const systemText =
    delta.systemInstructions.length > 0
      ? delta.systemInstructions.map(formatCanonicalPart).filter(Boolean).join("\n\n")
      : undefined;

  const primaryOutput =
    body.trim() ||
    formattedToolCalls ||
    reasoningText ||
    normalized.errorText ||
    undefined;

  const previewSource =
    body.trim() ||
    thought?.preview ||
    (inlineReasoning ? truncate(inlineReasoning, 120) : "") ||
    (tools[0] ? `${tools[0].label}${tools[0].preview ? ` — ${tools[0].preview}` : ""}` : "") ||
    (toolCalls?.[0] ? `tool_call · ${toolCalls[0].name}` : "") ||
    (gen.model_name ? `LLM · ${gen.model_name}` : "LLM call");

  const totalTok = spanTotalTokens(gen);
  const tok = totalTok > 0 ? formatTokens(totalTok) : undefined;
  const childSummary = summarizeActs(children);

  return {
    id: gen.span_id,
    kind: "round",
    label: "LLM call",
    preview: truncate(previewSource, 140),
    childSummary: childSummary || undefined,
    status: failed ? "Failed" : undefined,
    duration: spanDuration(gen),
    turnIndex,
    roundIndex: round.index,
    tokens: tok,
    model: gen.model_name ?? detail.attributes?.["gen_ai.request.model"] ?? undefined,
    input: inputText,
    output: primaryOutput,
    systemText,
    priorHistoryCount: delta.priorHistoryCount,
    priorHistoryText,
    toolCalls,
    reasoningText,
    errorText: normalized.errorText ?? undefined,
    children: children.length ? children : undefined,
  };
}

function summarizeActs(children: TrajectoryNode[]): string {
  const thoughts = children.filter((c) => c.kind === "thought").length;
  const toolN = children.filter(
    (c) => c.kind === "tool" || c.kind === "skill" || c.kind === "retriever",
  ).length;
  const assistants = children.filter((c) => c.kind === "assistant").length;
  const failed = children.filter((c) => c.status === "Failed").length;
  const bits: string[] = [];
  if (thoughts) bits.push("thought");
  if (toolN) bits.push(`${toolN} tool${toolN === 1 ? "" : "s"}`);
  if (assistants) bits.push("reply");
  if (failed) bits.push(`${failed} failed`);
  return bits.join(" · ");
}

export function nodeChildSummary(node: TrajectoryNode): string {
  if (node.childSummary) return node.childSummary;
  if (!node.children?.length) return "";
  return summarizeActs(node.children);
}

function userNode(
  obs: SpanSummary,
  details: Map<string, SpanDetail>,
  turnIndex?: number,
): TrajectoryNode {
  const detail = details.get(obs.span_id) ?? (obs as SpanDetail);
  const normalized = normalizeSpanPayload(obs, detail);
  const body =
    attrText(detail, "sp.output") ||
    attrText(detail, "sp.input") ||
    formatCanonicalMessages(normalized.inputMessages, { includeRoles: false }) ||
    obs.name;
  return {
    id: obs.span_id,
    kind: "user",
    label: "User",
    preview: truncate(body, 140),
    duration: spanDuration(obs),
    turnIndex,
    output: body,
    input: attrText(detail, "sp.input") || undefined,
  };
}

function indexNode(byId: Map<string, TrajectoryNode>, node: TrajectoryNode): void {
  byId.set(node.id, node);
  for (const c of node.children ?? []) indexNode(byId, c);
}

export function selectionSpanId(nodeId: string): string {
  if (nodeId.endsWith(":assistant")) return nodeId.slice(0, -":assistant".length);
  return nodeId;
}

function collectTrueSubtreeSpans(
  rootSpan: SpanSummary,
  spans: SpanSummary[],
): SpanSummary[] {
  const byParent = new Map<string, SpanSummary[]>();
  for (const s of spans) {
    if (!s.parent_span_id) continue;
    const list = byParent.get(s.parent_span_id);
    if (list) list.push(s);
    else byParent.set(s.parent_span_id, [s]);
  }
  const visited = new Set<string>([rootSpan.span_id]);
  const out: SpanSummary[] = [rootSpan];
  const queue: SpanSummary[] = [rootSpan];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const child of byParent.get(cur.span_id) ?? []) {
      if (visited.has(child.span_id)) continue;
      visited.add(child.span_id);
      out.push(child);
      queue.push(child);
    }
  }
  return out;
}

function hasUnrecoveredToolFailureInRounds(rounds: TrajectoryNode[]): boolean {
  const acts: TrajectoryNode[] = [];
  for (const r of rounds) {
    for (const c of r.children ?? []) {
      if (c.kind === "tool" || c.kind === "skill" || c.kind === "retriever" || c.kind === "error") {
        acts.push(c);
      }
    }
  }
  for (let i = 0; i < acts.length; i++) {
    const act = acts[i]!;
    if (act.status !== "Failed") continue;
    const recoveredLater = acts
      .slice(i + 1)
      .some((later) => later.label === act.label && later.status !== "Failed");
    if (!recoveredLater) return true;
  }
  return false;
}

function buildTurnFromSpans(
  turnId: string,
  turnIndex: number,
  label: string,
  spans: SpanSummary[],
  details: Map<string, SpanDetail>,
  nestedByDispatch: Map<string, TrajectoryTurn>,
  promptDeltas?: Map<string, PromptDeltaResult>,
): TrajectoryTurn {
  const rootSpan = spans.find((s) => s.span_id === turnId);
  const rootDetail = rootSpan ? (details.get(rootSpan.span_id) ?? (rootSpan as SpanDetail)) : null;
  const users = spans
    .filter(isUserEvent)
    .sort((a, b) => Date.parse(a.start_time) - Date.parse(b.start_time));
  const userSpansCtx = users.map((u) => ({
    span: u,
    detail: details.get(u.span_id) ?? (u as SpanDetail),
  }));

  const roundsRaw = deriveRounds(spans, details) ?? [];
  const rounds = roundsRaw.map((r, idx) =>
    roundToNode(r, details, turnIndex, promptDeltas, {
      parentTurnSpan: rootSpan,
      parentTurnDetail: rootDetail,
      userMessageSpans: userSpansCtx,
      isFirstGenerationInTurn: idx === 0,
    }),
  );

  const nested: TrajectoryTurn[] = [];
  const seenNest = new Set<string>();
  for (const round of rounds) {
    for (const child of round.children ?? []) {
      const nest = nestedByDispatch.get(child.id);
      if (nest && !seenNest.has(nest.id)) {
        seenNest.add(nest.id);
        nested.push(nest);
      }
    }
  }

  const firstUser =
    (users[0] ? userNode(users[0], details, turnIndex) : null) ??
    syntheticUserFromGenerations(spans, details, turnIndex, promptDeltas);

  const rootFailed = rootSpan?.status_code === "ERROR";
  const failed =
    rootFailed ||
    rounds.some((r) => r.status === "Failed") ||
    hasUnrecoveredToolFailureInRounds(rounds);
  const lastRound = rounds[rounds.length - 1];

  let tokenSum = 0;
  for (const r of rounds) {
    const gen = spans.find((s) => s.span_id === r.id);
    if (gen) tokenSum += spanTotalTokens(gen);
  }
  if (tokenSum === 0 && rootSpan) {
    tokenSum = spanTotalTokens(rootSpan);
  }

  // Bound Turn duration to the agent span's subtree so outer HTTP/browser
  // wrapper spans or pre-turn user events never inflate Turn execution time.
  const durationPool =
    rootSpan &&
    effectiveSpanType(rootSpan, rootDetail) === "agent"
      ? collectTrueSubtreeSpans(rootSpan, spans)
      : spans;

  const start = durationPool[0]
    ? durationPool.reduce(
        (min, s) => (Date.parse(s.start_time) < Date.parse(min) ? s.start_time : min),
        durationPool[0].start_time,
      )
    : "";
  const end = durationPool[0]
    ? durationPool.reduce((max, s) => {
        const e = s.end_time ?? s.start_time;
        return Date.parse(e) > Date.parse(max) ? e : max;
      }, durationPool[0].end_time ?? durationPool[0].start_time)
    : "";

  const rootNormalized =
    rootSpan && rootDetail ? normalizeSpanPayload(rootSpan, rootDetail) : null;
  const rootInputFallback =
    rootNormalized && rootNormalized.inputMessages.length > 0
      ? promptTextFromDetail(rootDetail ?? undefined)
      : undefined;
  const rootOutputFallback =
    rootNormalized && rootNormalized.outputMessages.length > 0
      ? formatCanonicalMessages(rootNormalized.outputMessages, { includeRoles: false })
      : undefined;

  return {
    id: turnId,
    index: turnIndex,
    label,
    preview: lastRound?.preview ?? firstUser?.preview,
    status: failed ? "Failed" : undefined,
    duration: start && end ? formatDuration(start, end) : undefined,
    tokens: tokenSum > 0 ? formatTokens(tokenSum) : undefined,
    inputPreview: firstUser?.output || firstUser?.input || rootInputFallback,
    outputPreview: lastRound?.output || rootOutputFallback,
    rounds,
    nested: nested.length ? nested : undefined,
  };
}

function turnToTraceNode(turn: TrajectoryTurn): TrajectoryNode {
  const children: TrajectoryNode[] = turn.rounds.map((r) => ({
    ...r,
    depth: 1,
    children: r.children?.map((c) => ({ ...c, depth: 2 })),
  }));
  for (const nest of turn.nested ?? []) {
    children.push({ ...turnToTraceNode(nest), depth: 1 });
  }
  const toolN = turn.rounds.reduce(
    (n, r) =>
      n +
      (r.children?.filter(
        (c) => c.kind === "tool" || c.kind === "skill" || c.kind === "retriever",
      ).length ?? 0),
    0,
  );
  const failedN = turn.rounds.reduce(
    (n, r) =>
      n +
      (r.status === "Failed" ? 1 : 0) +
      (r.children?.filter((c) => c.status === "Failed").length ?? 0),
    0,
  );
  const bits = [
    `${turn.rounds.length} LLM call${turn.rounds.length === 1 ? "" : "s"}`,
    toolN ? `${toolN} tool${toolN === 1 ? "" : "s"}` : null,
    failedN ? `${failedN} failed` : null,
  ].filter(Boolean);
  return {
    id: turn.id,
    kind: "turn",
    label: turn.label,
    preview: turn.inputPreview
      ? truncate(turn.inputPreview, 120)
      : turn.preview,
    childSummary: bits.join(" · "),
    status: turn.status,
    duration: turn.duration,
    turnIndex: turn.index,
    tokens: turn.tokens,
    depth: 0,
    children: children.length ? children : undefined,
    input: turn.inputPreview,
    output: turn.outputPreview,
  };
}

export function nodeDetailContent(
  node: TrajectoryNode,
  detail?: SpanDetail | SpanSummary,
): { input: string; output: string } {
  const d = detail as SpanDetail | undefined;
  const fromAttr = (key: string): string => {
    if (!d?.attributes?.[key]) return "";
    const raw = d.attributes[key]!;
    const parsed = parseJsonAttr<unknown>(raw);
    return plainText(parsed ?? raw).trim();
  };
  const normalized = d ? normalizeSpanPayload(d, d) : null;

  if (node.kind === "retriever") {
    const input =
      (normalized?.toolInput != null ? formatStructuredValue(normalized.toolInput) : "") ||
      (normalized ? formatCanonicalMessages(normalized.inputMessages) : "") ||
      fromAttr("sp.input") ||
      node.input ||
      "";
    const docsText =
      normalized && normalized.retrievedDocuments.length > 0
        ? formatRetrievedDocsText(normalized.retrievedDocuments)
        : "";
    const output =
      docsText ||
      (normalized?.toolOutput != null ? formatStructuredValue(normalized.toolOutput) : "") ||
      fromAttr("sp.output") ||
      node.output ||
      "";
    return { input, output };
  }

  if (node.kind === "tool" || node.kind === "skill" || node.kind === "error") {
    const input =
      (normalized?.toolInput != null ? formatStructuredValue(normalized.toolInput) : "") ||
      fromAttr("sp.input") ||
      node.input ||
      "";
    const rawOut =
      (normalized?.toolOutput != null ? formatStructuredValue(normalized.toolOutput) : "") ||
      fromAttr("sp.output");
    const errText = normalized?.errorText || node.errorText || "";
    const isErr = d?.status_code === "ERROR" || node.status === "Failed";
    const output =
      isErr && errText
        ? rawOut && rawOut !== errText
          ? `${errText}\n\n${rawOut}`
          : errText
        : rawOut || errText || node.output || "";
    return { input, output };
  }

  if (node.kind === "user") {
    const full =
      fromAttr("sp.output") ||
      fromAttr("sp.input") ||
      (normalized ? formatCanonicalMessages(normalized.inputMessages, { includeRoles: false }) : "") ||
      node.output ||
      node.input ||
      "";
    return {
      input: fromAttr("sp.input") || node.input || "",
      output: full,
    };
  }

  if (node.kind === "thought") {
    const reasoning =
      normalized && normalized.reasoningBlocks.length > 0
        ? normalized.reasoningBlocks.join("\n\n")
        : "";
    return {
      input: "",
      output: reasoning || fromAttr("sp.output") || node.output || "",
    };
  }

  if (node.kind === "assistant" || node.kind === "round") {
    const body = generationBodyText(d);
    const toolCallsText =
      normalized && normalized.toolCalls.length > 0
        ? normalized.toolCalls
            .map((tc) => formatCanonicalPart({ type: "tool_call", ...tc }))
            .join("\n\n")
        : "";
    const prompt =
      node.kind === "round" && node.priorHistoryCount !== undefined && node.input
        ? node.input
        : promptTextFromDetail(d);
    const output =
      [body, toolCallsText].filter(Boolean).join("\n\n") ||
      fromAttr("sp.output") ||
      normalized?.errorText ||
      node.output ||
      "";
    return {
      input: prompt || fromAttr("sp.input") || node.input || "",
      output,
    };
  }

  if (node.kind === "turn") {
    const turnIn =
      fromAttr("sp.input") ||
      (normalized && normalized.inputMessages.length > 0
        ? promptTextFromDetail(d)
        : "") ||
      node.input ||
      "";
    const turnOut =
      fromAttr("sp.output") ||
      (normalized && normalized.outputMessages.length > 0
        ? formatCanonicalMessages(normalized.outputMessages, { includeRoles: false })
        : "") ||
      node.output ||
      "";
    return { input: turnIn, output: turnOut };
  }

  const canonicalPayloads = d ? normalizeSpanPayloads(d) : null;
  const isHttpDetail = d ? hasHttpProtocolContext(d) : false;
  const httpCanonicalIn: string | null = canonicalPayloads
    ? canonicalPayloads.http.requestBody.status === "present"
      ? canonicalPayloads.http.requestBody.value
      : isHttpDetail
        ? describePayloadFieldStatus(canonicalPayloads.http.requestBody, "Request body")
        : null
    : null;
  const httpCanonicalOut: string | null = canonicalPayloads
    ? canonicalPayloads.http.responseBody.status === "present"
      ? canonicalPayloads.http.responseBody.value
      : isHttpDetail
        ? describePayloadFieldStatus(canonicalPayloads.http.responseBody, "Response body")
        : null
    : null;
  const canonicalFallbackInput: string | null =
    httpCanonicalIn ?? (canonicalPayloads ? formatDomainInputPayload(canonicalPayloads) : null);
  const canonicalFallbackOutput: string | null =
    httpCanonicalOut ?? (canonicalPayloads ? formatDomainOutputPayload(canonicalPayloads) : null);

  const spInput = fromAttr("sp.input");
  const spOutput = fromAttr("sp.output");
  return {
    input:
      httpCanonicalIn !== null
        ? httpCanonicalIn
        : spInput || (canonicalFallbackInput !== null ? canonicalFallbackInput : node.input ?? ""),
    output:
      httpCanonicalOut !== null
        ? httpCanonicalOut
        : spOutput || (canonicalFallbackOutput !== null ? canonicalFallbackOutput : node.output ?? ""),
  };
}

export function trajectoryForest(narrative: TrajectoryNode[]): TrajectoryNode[] {
  const walk = (nodes: TrajectoryNode[], depth: number): TrajectoryNode[] =>
    nodes.map((n) => {
      const base =
        n.kind === "round" && n.children?.length
          ? { ...n, preview: undefined, childSummary: undefined }
          : n;
      return {
        ...base,
        depth,
        children: base.children?.length
          ? walk(base.children, depth + 1)
          : undefined,
      };
    });
  return walk(narrative, 0);
}

export function collectExpandableIds(
  nodes: TrajectoryNode[],
  into: Set<string> = new Set(),
): Set<string> {
  for (const n of nodes) {
    if (n.children?.length) {
      into.add(n.id);
      collectExpandableIds(n.children, into);
    }
  }
  return into;
}

export function filterTrajectoryTree(
  nodes: TrajectoryNode[],
  pred: (n: TrajectoryNode) => boolean,
): TrajectoryNode[] {
  const out: TrajectoryNode[] = [];
  for (const n of nodes) {
    const kids = n.children?.length ? filterTrajectoryTree(n.children, pred) : [];
    if (pred(n) || kids.length) {
      out.push({
        ...n,
        children: kids.length ? kids : undefined,
      });
    }
  }
  return out;
}

export function matchesSessionListFilter(
  n: TrajectoryNode,
  opts: {
    relevantOnly: boolean;
    evidenceIds: Set<string>;
    search: string;
  },
): boolean {
  if (
    opts.relevantOnly &&
    !opts.evidenceIds.has(selectionSpanId(n.id)) &&
    n.status !== "Failed"
  ) {
    return false;
  }
  const q = opts.search.trim().toLowerCase();
  if (!q) return true;
  return `${nodeKindLabel(n.kind)} ${n.label} ${n.preview || ""}`
    .toLowerCase()
    .includes(q);
}

export function flattenTrajectoryList(narrative: TrajectoryNode[]): TrajectoryNode[] {
  const forest = trajectoryForest(narrative);
  return flattenVisibleNodes(forest, collectExpandableIds(forest));
}

export function treeRailKind(
  nodes: Array<{ depth?: number }>,
  index: number,
  level: number,
): "line" | "branch" | "end" | "blank" {
  const depth = nodes[index]?.depth ?? 0;
  if (level < 0 || level >= depth) return "blank";
  const target = level + 1;
  let continues = false;
  for (let j = index + 1; j < nodes.length; j++) {
    const dj = nodes[j]?.depth ?? 0;
    if (dj < target) break;
    if (dj === target) {
      continues = true;
      break;
    }
  }
  if (level === depth - 1) return continues ? "branch" : "end";
  return continues ? "line" : "blank";
}

export function traceTree(traceRoots: TrajectoryNode[]): TrajectoryNode[] {
  const walk = (nodes: TrajectoryNode[], depth: number): TrajectoryNode[] =>
    nodes.map((n) => ({
      ...n,
      depth,
      children: n.children?.length ? walk(n.children, depth + 1) : undefined,
    }));
  return walk(traceRoots, 0);
}

function ownSpansForTop(
  root: SpanSummary,
  spans: SpanSummary[],
  details: Map<string, SpanDetail>,
  children: Map<string, ChildTurn>,
  top: SpanSummary[],
): SpanSummary[] {
  const bySpan = new Map(spans.map((o) => [o.span_id, o]));
  const nestedIds = new Set<string>();
  for (const child of children.values()) {
    for (const id of child.subtreeIds) nestedIds.add(id);
  }

  // Outer transport/browser spans that wrap an `agent` span belong to E2E/Graph
  // topology, never inside an agent turn's narrative or duration pool.
  const outerWrapperIds = new Set<string>();
  for (const t of top) {
    const seen = new Set<string>([t.span_id]);
    let cur = t.parent_span_id ? bySpan.get(t.parent_span_id) : undefined;
    while (cur && !seen.has(cur.span_id)) {
      seen.add(cur.span_id);
      if (effectiveSpanType(cur, details.get(cur.span_id)) !== "agent") {
        outerWrapperIds.add(cur.span_id);
      }
      cur = cur.parent_span_id ? bySpan.get(cur.parent_span_id) : undefined;
    }
  }

  const pickOrphanOwner = (s: SpanSummary): SpanSummary | null => {
    const eff = effectiveSpanType(s, details.get(s.span_id));
    const isNarrativeOrphan =
      isUserEvent(s) ||
      isThought(s) ||
      eff === "generation" ||
      eff === "tool" ||
      eff === "retriever" ||
      eff === "guardrail";
    if (!isNarrativeOrphan) return null;

    const candidates = top.filter((t) => t.trace_id === s.trace_id);
    const pool = candidates.length > 0 ? candidates : top;
    if (pool.length === 0) return null;

    const ts = Date.parse(s.start_time);
    let best = pool[0]!;
    let bestDist = Infinity;
    for (const cand of pool) {
      const cStart = Date.parse(cand.start_time);
      const cEnd = Date.parse(cand.end_time ?? cand.start_time);
      const dist = ts >= cStart && ts <= cEnd ? 0 : Math.min(Math.abs(ts - cStart), Math.abs(ts - cEnd));
      if (dist < bestDist) {
        bestDist = dist;
        best = cand;
      }
    }
    return best;
  };

  return spans.filter((s) => {
    if (nestedIds.has(s.span_id) || outerWrapperIds.has(s.span_id)) return false;
    if (s.span_id === root.span_id) return true;
    if (effectiveSpanType(s, details.get(s.span_id)) === "agent") return false;
    const owner = nearestAgentAncestor(s, bySpan, details);
    if (owner) return owner.span_id === root.span_id;
    const orphanOwner = pickOrphanOwner(s);
    return orphanOwner?.span_id === root.span_id;
  });
}

function narrativeForTurn(
  turn: TrajectoryTurn,
  spans: SpanSummary[],
  details: Map<string, SpanDetail>,
  promptDeltas?: Map<string, PromptDeltaResult>,
): TrajectoryNode[] {
  const items: Array<{ t: number; node: TrajectoryNode }> = [];

  for (const u of spans.filter(isUserEvent)) {
    items.push({
      t: Date.parse(u.start_time),
      node: userNode(u, details, turn.index),
    });
  }
  if (!items.some((i) => i.node.kind === "user")) {
    const synth = syntheticUserFromGenerations(spans, details, turn.index, promptDeltas);
    if (synth) {
      const earliestGen = spans
        .filter((s) => effectiveSpanType(s, details.get(s.span_id)) === "generation")
        .sort((a, b) => Date.parse(a.start_time) - Date.parse(b.start_time))[0];
      items.push({
        t: earliestGen ? Date.parse(earliestGen.start_time) - 1 : 0,
        node: synth,
      });
    }
  }
  for (const r of turn.rounds) {
    const gen = spans.find((o) => o.span_id === r.id);
    items.push({
      t: gen ? Date.parse(gen.start_time) : 0,
      node: r,
    });
  }
  items.sort((a, b) => a.t - b.t);
  return items.map((i) => i.node);
}

export type BuildSessionTrajectoryOptions = {
  includeReplaySpans?: boolean;
};

function compareSessionSpansChronologically(a: SpanSummary, b: SpanSummary): number {
  const ta = Date.parse(a.start_time);
  const tb = Date.parse(b.start_time);
  const aValid = Number.isFinite(ta);
  const bValid = Number.isFinite(tb);
  if (aValid && bValid && ta !== tb) return ta - tb;
  if (aValid !== bValid) return aValid ? -1 : 1;
  return a.span_id.localeCompare(b.span_id);
}

export function buildSessionTrajectory(
  spans: SpanSummary[],
  details: Map<string, SpanDetail> = new Map(),
  options?: BuildSessionTrajectoryOptions,
): SessionTrajectory {
  const byId = new Map<string, TrajectoryNode>();
  if (spans.length === 0) {
    return { turns: [], narrative: [], traceRoots: [], byId, roundCount: 0 };
  }

  const rawChronological = [...spans].sort(
    (a, b) => Date.parse(a.start_time) - Date.parse(b.start_time),
  );

  const rawDetails = new Map<string, SpanDetail>(details);
  for (const s of rawChronological) {
    if (!rawDetails.has(s.span_id)) {
      const inline = s as Partial<SpanDetail>;
      if (inline.attributes || inline.events) {
        rawDetails.set(s.span_id, {
          ...s,
          attributes: inline.attributes ?? {},
          events: inline.events ?? [],
        });
      }
    }
  }

  const includeReplay = Boolean(options?.includeReplaySpans);
  const replayKeys = new Set<string>();
  const addReplayKey = (traceId: string, spanId: string) => {
    replayKeys.add(`${traceId}:${spanId}`);
    if (/^[0-9a-fA-F]{16}$/.test(spanId)) {
      replayKeys.add(`${traceId}:${spanId.toLowerCase()}`);
    }
  };
  const hasReplayKey = (traceId: string, spanId: string) => {
    const trimmed = spanId.trim();
    if (!trimmed) return false;
    if (replayKeys.has(`${traceId}:${trimmed}`)) return true;
    return /^[0-9a-fA-F]{16}$/.test(trimmed) && replayKeys.has(`${traceId}:${trimmed.toLowerCase()}`);
  };
  if (!includeReplay) {
    for (const s of rawChronological) {
      if (isArexReplaySpan(s as Partial<SpanDetail>, rawDetails.get(s.span_id))) {
        addReplayKey(s.trace_id, s.span_id);
      }
    }
  }
  const filteredChronological = includeReplay
    ? rawChronological
    : rawChronological.filter((s) => {
        if (hasReplayKey(s.trace_id, s.span_id)) return false;
        if (
          effectiveSpanType(s, rawDetails.get(s.span_id)) === "http_body" &&
          s.parent_span_id &&
          hasReplayKey(s.trace_id, s.parent_span_id)
        ) {
          return false;
        }
        return true;
      });
  if (filteredChronological.length === 0) {
    return { turns: [], narrative: [], traceRoots: [], byId, roundCount: 0 };
  }

  // Stitch cross-language parent links (sp.upstream.sid / sp.upstream.span_id) per trace
  // on shallow copies so downstream turn/round/ancestor walks stay consistent without mutating inputs.
  const spansByTrace = new Map<string, SpanSummary[]>();
  const tracesBySpanId = new Map<string, Set<string>>();
  for (const s of filteredChronological) {
    const list = spansByTrace.get(s.trace_id) ?? [];
    list.push(s);
    spansByTrace.set(s.trace_id, list);
    const tset = tracesBySpanId.get(s.span_id) ?? new Set<string>();
    tset.add(s.trace_id);
    tracesBySpanId.set(s.span_id, tset);
  }
  const stitchedParentByKey = new Map<string, string | null>();
  for (const [traceId, traceSpans] of spansByTrace.entries()) {
    const idsInTrace = new Set(traceSpans.map((s) => s.span_id));
    const resolved = resolveTraceEffectiveParents(traceSpans, {
      getId: (s) => s.span_id,
      getParentId: (s) => s.parent_span_id,
      getAttributes: (s) =>
        rawDetails.get(s.span_id)?.attributes ??
        (s as Partial<SpanDetail>).attributes,
      compareChronologically: compareSessionSpansChronologically,
    });
    for (const s of traceSpans) {
      const hit = resolved.get(s.span_id);
      const rawParent = s.parent_span_id ?? null;
      if (hit) {
        if (hit.parentId !== rawParent) {
          stitchedParentByKey.set(`${traceId}:${s.span_id}`, hit.parentId);
        }
      } else if (rawParent !== null) {
        const trimmed = rawParent.trim();
        const isInvalidOrCycleBroken =
          !trimmed ||
          /^0{16}$/.test(trimmed) ||
          trimmed === s.span_id ||
          idsInTrace.has(trimmed) ||
          tracesBySpanId.has(trimmed);
        if (isInvalidOrCycleBroken) {
          stitchedParentByKey.set(`${traceId}:${s.span_id}`, null);
        }
      }
    }
  }

  const chronological = filteredChronological.map((s) => {
    const stitched = stitchedParentByKey.get(`${s.trace_id}:${s.span_id}`);
    return stitched !== undefined ? { ...s, parent_span_id: stitched } : s;
  });

  const mergedDetails = new Map<string, SpanDetail>(rawDetails);
  for (const s of chronological) {
    const stitched = stitchedParentByKey.get(`${s.trace_id}:${s.span_id}`);
    if (stitched !== undefined) {
      const existing = mergedDetails.get(s.span_id);
      if (existing) {
        mergedDetails.set(s.span_id, { ...existing, parent_span_id: stitched });
      }
    }
  }

  const promptDeltas = computeSessionPromptDeltas(chronological, mergedDetails);
  const split = splitTurns(chronological, mergedDetails);
  const nestedByDispatch = new Map<string, TrajectoryTurn>();

  let nestIndex = 1000;
  for (const [dispatchId, child] of split.children) {
    const dispatchAttrs = mergedDetails.get(child.dispatch.span_id)?.attributes;
    const subType = parseJsonAttr<{ subagent_type?: string }>(
      dispatchAttrs?.["sp.input"] ?? dispatchAttrs?.["gen_ai.tool.call.arguments"],
    )?.subagent_type;
    nestedByDispatch.set(
      dispatchId,
      buildTurnFromSpans(
        child.root.span_id,
        nestIndex++,
        subType ? `@${subType}` : child.root.name,
        child.spans,
        mergedDetails,
        new Map(),
        promptDeltas,
      ),
    );
  }

  const turns: TrajectoryTurn[] = [];
  const narrative: TrajectoryNode[] = [];

  if (split.top.length === 0) {
    const turn = buildTurnFromSpans(
      chronological[0]!.span_id,
      1,
      "Turn 1",
      chronological,
      mergedDetails,
      nestedByDispatch,
      promptDeltas,
    );
    turns.push(turn);
    narrative.push(...narrativeForTurn(turn, chronological, mergedDetails, promptDeltas));
  } else {
    split.top.forEach((root, i) => {
      const owned = ownSpansForTop(root, chronological, mergedDetails, split.children, split.top);
      const turn = buildTurnFromSpans(
        root.span_id,
        i + 1,
        `Turn ${i + 1}`,
        owned,
        mergedDetails,
        nestedByDispatch,
        promptDeltas,
      );
      turns.push(turn);
      narrative.push(...narrativeForTurn(turn, owned, mergedDetails, promptDeltas));
    });
  }

  const traceRoots = turns.map(turnToTraceNode);

  let roundCount = 0;
  for (const turn of turns) {
    roundCount += turn.rounds.length;
    for (const nest of turn.nested ?? []) roundCount += nest.rounds.length;
  }

  for (const n of narrative) indexNode(byId, n);
  for (const t of traceRoots) indexNode(byId, t);
  for (const turn of turns) {
    for (const nest of turn.nested ?? []) {
      for (const r of nest.rounds) indexNode(byId, r);
    }
  }

  return { turns, narrative, traceRoots, byId, roundCount };
}

export function flattenVisibleNodes(
  roots: TrajectoryNode[],
  expanded: Set<string>,
): TrajectoryNode[] {
  const out: TrajectoryNode[] = [];
  const walk = (nodes: TrajectoryNode[], parentDepth: number) => {
    for (const n of nodes) {
      const depth = n.depth ?? parentDepth;
      out.push({ ...n, depth });
      if (n.children?.length && expanded.has(n.id)) {
        walk(n.children, depth + 1);
      }
    }
  };
  walk(roots, 0);
  return out;
}

export function evidenceNodes(
  trajectory: SessionTrajectory,
  evidenceIds: Set<string>,
): TrajectoryNode[] {
  const out: TrajectoryNode[] = [];
  const seen = new Set<string>();

  const matches = (n: TrajectoryNode): boolean => {
    const span = selectionSpanId(n.id);
    if (evidenceIds.has(n.id) || evidenceIds.has(span) || n.status === "Failed") {
      return true;
    }
    return (n.children ?? []).some(matches);
  };

  const collect = (n: TrajectoryNode) => {
    if (!matches(n)) return;
    if (seen.has(n.id)) return;
    seen.add(n.id);
    out.push(n);
  };

  for (const n of trajectory.narrative) collect(n);
  for (const root of trajectory.traceRoots) {
    const walk = (n: TrajectoryNode) => {
      collect(n);
      for (const c of n.children ?? []) walk(c);
    };
    walk(root);
  }
  return out;
}

export function nodeKindLabel(kind: TrajectoryNodeKind): string {
  switch (kind) {
    case "user":
      return "User";
    case "assistant":
      return "Assistant";
    case "thought":
      return "Thought";
    case "tool":
      return "Tool";
    case "skill":
      return "Skill";
    case "retriever":
      return "Retriever";
    case "round":
      return "LLM call";
    case "turn":
      return "Turn";
    case "error":
      return "Error";
    default:
      return "System";
  }
}

export function nodeListTitle(node: TrajectoryNode): string {
  if (node.kind === "tool" || node.kind === "skill" || node.kind === "retriever") {
    return node.label;
  }
  if (node.kind === "round") {
    return node.label;
  }
  if (node.kind === "turn") {
    return node.preview || node.label;
  }
  return node.preview || node.label;
}

export function allEvidenceCandidates(trajectory: SessionTrajectory): TrajectoryNode[] {
  const out: TrajectoryNode[] = [];
  const seen = new Set<string>();
  const walk = (n: TrajectoryNode) => {
    if (n.kind === "turn") {
      for (const c of n.children ?? []) walk(c);
      return;
    }
    if (!seen.has(n.id)) {
      seen.add(n.id);
      out.push(n);
    }
    for (const c of n.children ?? []) walk(c);
  };
  for (const n of trajectory.narrative) walk(n);
  for (const turn of trajectory.turns) {
    for (const nest of turn.nested ?? []) {
      for (const r of nest.rounds) walk(r);
    }
  }
  return out;
}
