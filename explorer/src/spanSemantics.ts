import type { SpanDetail, SpanEvent, SpanSummary } from "./api";
import {
  canFillFieldFromHelper,
  formatDomainInputPayload,
  formatDomainOutputPayload,
  HTTP_BODY_ALIASES,
  HTTP_REQUEST_HEADERS_KEY,
  HTTP_RESPONSE_HEADERS_KEY,
  mergeHelperEventsRespectingParent,
  normalizeSpanPayloads,
  PAYLOAD_CONTROL_KEYS,
  UNAUTHORIZED_TARGET_ATTRIBUTES,
} from "./payloadNormalizer";

export type OtelOperationDomain =
  | "gen_ai"
  | "http"
  | "rpc"
  | "db"
  | "messaging"
  | "mcp"
  | "ui"
  | "internal";

export type UiActionPlatform = "web" | "ios" | "android";

export type UiActionCaptureSource = "web_sdk" | "host_agent" | "otel_sdk";

export type UiActionSemantics = {
  readonly platform: UiActionPlatform;
  readonly captureSource?: UiActionCaptureSource;
  readonly screenshotUrl?: string;
};

export type SpanComponentIdentity = {
  serviceName: string;
  namespaceOrRuntime?: string;
  domain: OtelOperationDomain;
  spanKind: "CLIENT" | "SERVER" | "PRODUCER" | "CONSUMER" | "INTERNAL";
  peerTarget: string | null;
  displayBadge: string;
  uiPlatform?: UiActionPlatform;
  uiCaptureSource?: UiActionCaptureSource;
};

export type CanonicalContentPart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "media"; modality: string; mimeType?: string; uriOrName?: string }
  | { type: "tool_call"; id?: string; name: string; arguments: unknown }
  | { type: "tool_result"; id?: string; name?: string; result: unknown; isError?: boolean };

export type CanonicalMessage = {
  role: "system" | "developer" | "user" | "assistant" | "tool" | string;
  parts: CanonicalContentPart[];
  name?: string;
  toolCallId?: string;
  finishReason?: string;
};

export type RetrievedDocument = {
  id?: string;
  content: string;
  score?: number;
  metadata?: Record<string, unknown>;
};

export type NormalizedSpanPayload = {
  effectiveType: string;
  systemInstructions: CanonicalContentPart[];
  inputMessages: CanonicalMessage[];
  promptDelta: {
    added: CanonicalMessage[];
    priorHistoryCount: number;
    systemChanged: boolean;
  };
  outputMessages: CanonicalMessage[];
  reasoningText: string | null;
  reasoningBlocks: string[];
  toolCalls: Array<{ id?: string; name: string; arguments: unknown }>;
  toolName: string | null;
  toolCallId: string | null;
  toolInput: unknown | null;
  toolOutput: unknown | null;
  retrievedDocuments: RetrievedDocument[];
  rawInput: unknown | null;
  rawOutput: unknown | null;
  errorText: string | null;
};

export type NormalizeSpanContext = {
  parentTurnSpan?: SpanSummary;
  parentTurnDetail?: SpanDetail | null;
  userMessageSpans?: Array<{ span: SpanSummary; detail?: SpanDetail | null }>;
  isFirstGenerationInTurn?: boolean;
  priorInputMessages?: CanonicalMessage[] | null;
  priorSystemInstructions?: CanonicalContentPart[] | null;
};

export type PromptDeltaResult = {
  added: CanonicalMessage[];
  addedMessages: CanonicalMessage[];
  systemInstructions: CanonicalContentPart[];
  systemChanged: boolean;
  priorHistoryCount: number;
  priorMessages: CanonicalMessage[];
  truncated: boolean;
};

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * TheLake serializes non-scalar OTLP attributes with a leading `sp.json:` tag
 * so string columns preserve typed JSON arrays and maps.
 */
export function stripSpJsonPrefix(raw: string): string {
  const trimmedStart = raw.trimStart();
  if (trimmedStart.startsWith("sp.json:")) {
    return trimmedStart.slice("sp.json:".length);
  }
  return raw;
}

export function parseJsonAttr<T = unknown>(raw: unknown): T | null {
  if (raw == null) return null;
  if (typeof raw !== "string") {
    return typeof raw === "object" ? (raw as T) : null;
  }
  const stripped = stripSpJsonPrefix(raw).trim();
  if (!stripped) return null;
  try {
    return JSON.parse(stripped) as T;
  } catch {
    return null;
  }
}

export function unwrapStructuredValue(raw: unknown): unknown {
  if (raw == null) return null;
  if (typeof raw === "string") {
    const stripped = stripSpJsonPrefix(raw);
    const trimmed = stripped.trim();
    if (!trimmed) return "";
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"'))
    ) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return stripped;
      }
    }
    return stripped;
  }
  return raw;
}

type InlineSpanFields = {
  attributes?: Record<string, string>;
  events?: SpanEvent[];
  resource_attributes?: Record<string, string>;
};

function hasInlineSpanFields(
  span: SpanSummary | undefined,
): span is SpanSummary & InlineSpanFields {
  return (
    span !== undefined &&
    ("attributes" in span || "events" in span || "resource_attributes" in span)
  );
}

function mergedAttributes(
  span: SpanSummary,
  detail?: SpanDetail | null,
): Record<string, string> {
  const inlineAttrs = hasInlineSpanFields(span) ? span.attributes : undefined;
  if (!inlineAttrs && !detail?.attributes) return {};
  return {
    ...(inlineAttrs ?? {}),
    ...(detail?.attributes ?? {}),
  };
}

function mergedEvents(
  span: SpanSummary,
  detail?: SpanDetail | null,
): SpanEvent[] {
  const ev = detail?.events ?? (hasInlineSpanFields(span) ? span.events : undefined);
  return Array.isArray(ev) ? ev : [];
}

function mergedResourceAttributes(
  span: SpanSummary,
  detail?: SpanDetail | null,
): Record<string, string> {
  const inlineRes = hasInlineSpanFields(span) ? span.resource_attributes : undefined;
  if (!inlineRes && !detail?.resource_attributes) return {};
  return {
    ...(inlineRes ?? {}),
    ...(detail?.resource_attributes ?? {}),
  };
}

function eventAttrString(
  attrs: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const val = attrs?.[key];
  if (val == null) return undefined;
  return typeof val === "string" ? val : JSON.stringify(val);
}

export function effectiveSpanType(
  span: SpanSummary,
  detail?: SpanDetail | null,
): string {
  const attrs = mergedAttributes(span, detail);
  if (
    span.name === "softprobe.http.body.capture" ||
    span.span_type === "http_body" ||
    attrs["sp.observation.type"] === "http_body" ||
    attrs["observation_type"] === "http_body"
  ) {
    return "http_body";
  }

  if (
    span.name === "softprobe.ui.action" ||
    span.span_type === "ui_action" ||
    attrs["sp.observation.type"] === "ui_action" ||
    attrs["observation_type"] === "ui_action" ||
    Boolean(
      attrs["sp.ui.action.schema"] ||
        attrs["sp.ui.action.verb"] ||
        attrs["sp.ui.action.summary"],
    )
  ) {
    return "ui_action";
  }

  if (span.span_type && span.span_type !== "span") {
    return span.span_type;
  }

  const events = mergedEvents(span, detail);
  const inferenceEvent = events.find(
    (e) => e.name === "gen_ai.client.inference.operation.details",
  );
  const opName = (
    attrs["gen_ai.operation.name"] ??
    attrs["operation_name"] ??
    eventAttrString(inferenceEvent?.attributes, "gen_ai.operation.name") ??
    ""
  )
    .trim()
    .toLowerCase();

  if (opName === "chat" || opName === "generate_content" || opName === "text_completion") {
    return "generation";
  }
  if (opName === "embeddings") return "embedding";
  if (opName === "execute_tool") return "tool";
  if (opName === "invoke_agent" || opName === "create_agent" || opName === "invoke_workflow") {
    return "agent";
  }

  const oiKind = (attrs["openinference.span.kind"] ?? "").trim().toUpperCase();
  if (oiKind === "LLM") return "generation";
  if (oiKind === "EMBEDDING") return "embedding";
  if (oiKind === "TOOL") return "tool";
  if (oiKind === "AGENT") return "agent";
  if (oiKind === "CHAIN") return "chain";
  if (oiKind === "RETRIEVER" || oiKind === "RERANKER") return "retriever";
  if (oiKind === "GUARDRAIL") return "guardrail";
  if (oiKind === "EVALUATOR") return "evaluator";

  const tlKind = (attrs["traceloop.span.kind"] ?? "").trim().toLowerCase();
  if (tlKind === "agent") return "agent";
  if (tlKind === "tool") return "tool";
  if (tlKind === "workflow" || tlKind === "task") return "chain";

  const aiOp = (attrs["ai.operationId"] ?? "").trim();
  if (aiOp === "ai.toolCall") return "tool";
  if (aiOp.startsWith("ai.embed") || aiOp.endsWith(".doEmbed")) return "embedding";
  if (
    aiOp.endsWith(".doStream") ||
    aiOp.endsWith(".doGenerate") ||
    aiOp === "ai.streamText" ||
    aiOp === "ai.generateText" ||
    aiOp === "ai.streamObject" ||
    aiOp === "ai.generateObject"
  ) {
    return "generation";
  }

  const spType = (attrs["sp.observation.type"] ?? attrs["observation_type"] ?? "").trim();
  if (spType && spType !== "span") return spType;

  if (inferenceEvent) return "generation";
  if (
    attrs["gen_ai.input.messages"] ||
    attrs["gen_ai.output.messages"] ||
    attrs["gen_ai.prompt.0.role"] ||
    attrs["gen_ai.completion.0.role"] ||
    attrs["llm.input_messages.0.message.role"] ||
    attrs["llm.output_messages.0.message.role"]
  ) {
    return "generation";
  }
  if (attrs["retrieval.documents.0.document.content"]) {
    return "retriever";
  }

  return "span";
}

function normalizeRole(raw: unknown): CanonicalMessage["role"] {
  const r = String(raw ?? "user").trim().toLowerCase();
  if (r === "system") return "system";
  if (r === "developer") return "developer";
  if (r === "assistant" || r === "ai" || r === "model" || r === "bot") return "assistant";
  if (r === "tool" || r === "function") return "tool";
  return "user";
}

function parseArgumentsValue(raw: unknown): unknown {
  if (raw === undefined) return {};
  return unwrapStructuredValue(raw);
}

function normalizeContentPart(raw: unknown): CanonicalContentPart[] {
  if (raw == null) return [];
  if (typeof raw === "string") {
    return raw.length > 0 ? [{ type: "text", text: raw }] : [];
  }
  if (typeof raw === "number" || typeof raw === "boolean") {
    return [{ type: "text", text: String(raw) }];
  }
  if (Array.isArray(raw)) {
    return raw.flatMap(normalizeContentPart);
  }
  if (!isRecord(raw)) return [];

  if (isRecord(raw.message_content)) {
    return normalizeContentPart(raw.message_content);
  }

  const partType = typeof raw.type === "string" ? raw.type.trim().toLowerCase() : "";

  if (partType === "text" || partType === "input_text" || partType === "output_text") {
    const text =
      typeof raw.text === "string"
        ? raw.text
        : typeof raw.content === "string"
          ? raw.content
          : "";
    return text.length > 0 ? [{ type: "text", text }] : [];
  }

  if (partType === "reasoning" || partType === "thinking") {
    const text =
      typeof raw.content === "string"
        ? raw.content
        : typeof raw.text === "string"
          ? raw.text
          : typeof raw.thinking === "string"
            ? raw.thinking
            : "";
    return text.length > 0 ? [{ type: "reasoning", text }] : [];
  }

  if (partType === "tool_call" || partType === "tool-call" || partType === "tool_use") {
    const fn = isRecord(raw.function) ? raw.function : null;
    const id =
      typeof raw.id === "string"
        ? raw.id
        : typeof raw.toolCallId === "string"
          ? raw.toolCallId
          : typeof raw.call_id === "string"
            ? raw.call_id
            : undefined;
    const name = String(
      raw.name ?? raw.toolName ?? fn?.name ?? "tool",
    );
    const argsSource =
      raw.arguments !== undefined
        ? raw.arguments
        : raw.args !== undefined
          ? raw.args
          : raw.input !== undefined
            ? raw.input
            : fn?.arguments;
    return [
      {
        type: "tool_call",
        ...(id ? { id } : {}),
        name,
        arguments: parseArgumentsValue(argsSource),
      },
    ];
  }

  if (
    partType === "tool_call_response" ||
    partType === "tool-result" ||
    partType === "tool_result"
  ) {
    const id =
      typeof raw.id === "string"
        ? raw.id
        : typeof raw.toolCallId === "string"
          ? raw.toolCallId
          : typeof raw.tool_use_id === "string"
            ? raw.tool_use_id
            : typeof raw.call_id === "string"
              ? raw.call_id
              : undefined;
    const name =
      typeof raw.name === "string"
        ? raw.name
        : typeof raw.toolName === "string"
          ? raw.toolName
          : undefined;
    const respSource =
      raw.response !== undefined
        ? raw.response
        : raw.result !== undefined
          ? raw.result
          : raw.output !== undefined
            ? raw.output
            : raw.content;
    const isError =
      typeof raw.is_error === "boolean"
        ? raw.is_error
        : typeof raw.isError === "boolean"
          ? raw.isError
          : undefined;
    return [
      {
        type: "tool_result",
        ...(id ? { id } : {}),
        ...(name ? { name } : {}),
        result: unwrapStructuredValue(respSource),
        ...(isError !== undefined ? { isError } : {}),
      },
    ];
  }

  if (
    partType === "blob" ||
    partType === "uri" ||
    partType === "image" ||
    partType === "image_url" ||
    partType === "input_image" ||
    partType === "audio" ||
    partType === "input_audio" ||
    partType === "video" ||
    partType === "file"
  ) {
    const modality = typeof raw.modality === "string" ? raw.modality : partType;
    const imageObj = isRecord(raw.image_url)
      ? raw.image_url
      : isRecord(raw.image)
        ? raw.image
        : null;
    const nestedUrl = imageObj && isRecord(imageObj.url) ? imageObj.url.url : imageObj?.url;
    const mimeType =
      typeof raw.mime_type === "string"
        ? raw.mime_type
        : typeof raw.mediaType === "string"
          ? raw.mediaType
          : undefined;
    const uriCandidate =
      raw.uri ??
      raw.url ??
      nestedUrl ??
      raw.name ??
      (typeof raw.image_url === "string" ? raw.image_url : undefined);
    const uriOrName = uriCandidate != null ? String(uriCandidate) : undefined;
    return [
      {
        type: "media",
        modality,
        ...(mimeType ? { mimeType } : {}),
        ...(uriOrName ? { uriOrName } : {}),
      },
    ];
  }

  if (typeof raw.text === "string") {
    return raw.text.length > 0 ? [{ type: "text", text: raw.text }] : [];
  }
  if (typeof raw.content === "string") {
    return raw.content.length > 0 ? [{ type: "text", text: raw.content }] : [];
  }
  if (Array.isArray(raw.parts)) {
    return normalizeContentPart(raw.parts);
  }
  return [{ type: "text", text: JSON.stringify(raw) }];
}

function extractToolCallItem(
  raw: unknown,
): { id?: string; name: string; arguments: unknown } | null {
  if (!isRecord(raw)) return null;
  const toolCallObj = isRecord(raw.tool_call) ? raw.tool_call : raw;
  const fn = isRecord(toolCallObj.function) ? toolCallObj.function : null;
  const name =
    typeof toolCallObj.name === "string"
      ? toolCallObj.name
      : typeof toolCallObj.toolName === "string"
        ? toolCallObj.toolName
        : typeof fn?.name === "string"
          ? fn.name
          : null;
  if (!name) return null;
  const id =
    typeof toolCallObj.id === "string"
      ? toolCallObj.id
      : typeof toolCallObj.toolCallId === "string"
        ? toolCallObj.toolCallId
        : typeof toolCallObj.call_id === "string"
          ? toolCallObj.call_id
          : undefined;
  const argsRaw =
    toolCallObj.arguments !== undefined
      ? toolCallObj.arguments
      : toolCallObj.args !== undefined
        ? toolCallObj.args
        : toolCallObj.input !== undefined
          ? toolCallObj.input
          : fn?.arguments;
  return {
    ...(id ? { id } : {}),
    name,
    arguments: parseArgumentsValue(argsRaw),
  };
}

function unwrapLangChainConstructor(raw: JsonRecord): JsonRecord {
  if (Array.isArray(raw.id) && isRecord(raw.kwargs)) {
    const className = String(raw.id[raw.id.length - 1] ?? "").toLowerCase();
    let inferredRole: string | undefined;
    if (className.includes("system")) inferredRole = "system";
    else if (className.includes("human") || className.includes("user")) inferredRole = "user";
    else if (className.includes("ai") || className.includes("assistant")) inferredRole = "assistant";
    else if (className.includes("tool") || className.includes("function")) inferredRole = "tool";
    return {
      ...(inferredRole ? { role: inferredRole } : {}),
      ...raw.kwargs,
    };
  }
  if (isRecord(raw.message)) {
    return unwrapLangChainConstructor(raw.message);
  }
  return raw;
}

export function normalizeMessage(raw: unknown): CanonicalMessage | null {
  if (raw == null) return null;
  if (typeof raw === "string") {
    const parsed = parseJsonAttr<unknown>(raw);
    if (parsed !== null && typeof parsed === "object") {
      return normalizeMessage(parsed);
    }
    return raw.trim()
      ? { role: "user", parts: [{ type: "text", text: raw }] }
      : null;
  }
  if (!isRecord(raw)) return null;

  const msg = unwrapLangChainConstructor(raw);
  const roleSource = msg.role ?? msg.type;
  const role = normalizeRole(roleSource);
  const name = typeof msg.name === "string" && msg.name ? msg.name : undefined;
  const toolCallId =
    typeof msg.tool_call_id === "string"
      ? msg.tool_call_id
      : typeof msg.toolCallId === "string"
        ? msg.toolCallId
        : undefined;
  const finishReason =
    typeof msg.finish_reason === "string"
      ? msg.finish_reason
      : typeof msg.finishReason === "string"
        ? msg.finishReason
        : undefined;

  const parts: CanonicalContentPart[] = [];

  if (typeof msg.reasoning_content === "string" && msg.reasoning_content.trim()) {
    parts.push({ type: "reasoning", text: msg.reasoning_content });
  } else if (typeof msg.reasoning === "string" && msg.reasoning.trim()) {
    parts.push({ type: "reasoning", text: msg.reasoning });
  }

  if (Array.isArray(msg.parts)) {
    parts.push(...normalizeContentPart(msg.parts));
  } else if (msg.content !== undefined && msg.content !== null) {
    if (role === "tool") {
      parts.push({
        type: "tool_result",
        ...(toolCallId ? { id: toolCallId } : {}),
        ...(name ? { name } : {}),
        result: unwrapStructuredValue(msg.content),
      });
    } else {
      parts.push(...normalizeContentPart(msg.content));
    }
  } else if (typeof msg.text === "string" && msg.text.length > 0) {
    parts.push({ type: "text", text: msg.text });
  }

  const rawToolCalls = Array.isArray(msg.tool_calls)
    ? msg.tool_calls
    : Array.isArray(msg.toolCalls)
      ? msg.toolCalls
      : isRecord(msg.additional_kwargs) && Array.isArray(msg.additional_kwargs.tool_calls)
        ? msg.additional_kwargs.tool_calls
        : [];
  for (const tc of rawToolCalls) {
    const extracted = extractToolCallItem(tc);
    if (!extracted) continue;
    const duplicate = parts.some(
      (p) =>
        p.type === "tool_call" &&
        p.name === extracted.name &&
        (p.id ?? "") === (extracted.id ?? ""),
    );
    if (!duplicate) {
      parts.push({
        type: "tool_call",
        ...(extracted.id ? { id: extracted.id } : {}),
        name: extracted.name,
        arguments: extracted.arguments,
      });
    }
  }

  if (
    isRecord(msg.function_call) &&
    typeof msg.function_call.name === "string" &&
    !parts.some((p) => p.type === "tool_call")
  ) {
    parts.push({
      type: "tool_call",
      name: msg.function_call.name,
      arguments: parseArgumentsValue(msg.function_call.arguments),
    });
  }

  if (parts.length === 0 && msg.content === "" && rawToolCalls.length === 0) {
    parts.push({ type: "text", text: "" });
  }

  if (parts.length === 0) return null;

  return {
    role,
    parts,
    ...(name ? { name } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    ...(finishReason ? { finishReason } : {}),
  };
}

function normalizeMessageList(raw: unknown): CanonicalMessage[] {
  const unwrapped = unwrapStructuredValue(raw);
  if (unwrapped == null) return [];
  if (Array.isArray(unwrapped)) {
    if (unwrapped.length > 0 && Array.isArray(unwrapped[0])) {
      return unwrapped.flatMap((inner) => normalizeMessageList(inner));
    }
    const out: CanonicalMessage[] = [];
    for (const item of unwrapped) {
      const m = normalizeMessage(item);
      if (m) out.push(m);
    }
    return out;
  }
  if (isRecord(unwrapped)) {
    if (Array.isArray(unwrapped.messages)) {
      return normalizeMessageList(unwrapped.messages);
    }
    if (Array.isArray(unwrapped.prompts)) {
      return unwrapped.prompts
        .map((p) =>
          typeof p === "string"
            ? ({ role: "user", parts: [{ type: "text", text: p }] } satisfies CanonicalMessage)
            : normalizeMessage(p),
        )
        .filter((m): m is CanonicalMessage => m !== null);
    }
    if (Array.isArray(unwrapped.generations)) {
      return unwrapped.generations.flatMap((genItem): CanonicalMessage[] => {
        if (Array.isArray(genItem)) {
          return genItem
            .map((g) => {
              if (isRecord(g) && isRecord(g.message)) {
                return normalizeMessage({ role: "assistant", ...unwrapLangChainConstructor(g.message) });
              }
              if (isRecord(g) && typeof g.text === "string") {
                return normalizeMessage({ role: "assistant", content: g.text });
              }
              return normalizeMessage(g);
            })
            .filter((m): m is CanonicalMessage => m !== null);
        }
        if (isRecord(genItem)) {
          return normalizeMessage({ role: "assistant", ...genItem })
            ? [normalizeMessage({ role: "assistant", ...genItem })!]
            : [];
        }
        return [];
      });
    }
    if (Array.isArray(unwrapped.choices)) {
      return unwrapped.choices
        .map((c) => (isRecord(c) ? normalizeMessage(c.message ?? c) : null))
        .filter((m): m is CanonicalMessage => m !== null);
    }
    const single = normalizeMessage(unwrapped);
    return single ? [single] : [];
  }
  if (typeof unwrapped === "string" && unwrapped.trim()) {
    return [{ role: "user", parts: [{ type: "text", text: unwrapped }] }];
  }
  return [];
}

function parseOpenInferenceIndexedMessages(
  attrs: Record<string, string>,
  prefix: "llm.input_messages" | "llm.output_messages",
): CanonicalMessage[] {
  const indices = new Set<number>();
  const re = new RegExp(`^${prefix.replace(/\./g, "\\.")}\\.(\\d+)\\.message\\.`);
  for (const key of Object.keys(attrs)) {
    const match = key.match(re);
    if (match) indices.add(Number(match[1]));
  }
  if (indices.size === 0) return [];

  const sortedIndices = [...indices].sort((a, b) => a - b);
  const messages: CanonicalMessage[] = [];

  for (const idx of sortedIndices) {
    const base = `${prefix}.${idx}.message`;
    const role = normalizeRole(attrs[`${base}.role`] ?? (prefix === "llm.output_messages" ? "assistant" : "user"));
    const name = attrs[`${base}.name`] || undefined;
    const toolCallId = attrs[`${base}.tool_call_id`] || undefined;
    const parts: CanonicalContentPart[] = [];

    const contentIndices = new Set<number>();
    const contentRe = new RegExp(`^${base.replace(/\./g, "\\.")}\\.contents\\.(\\d+)\\.message_content\\.`);
    for (const key of Object.keys(attrs)) {
      const m = key.match(contentRe);
      if (m) contentIndices.add(Number(m[1]));
    }
    if (contentIndices.size > 0) {
      for (const cIdx of [...contentIndices].sort((a, b) => a - b)) {
        const cBase = `${base}.contents.${cIdx}.message_content`;
        const cType = (attrs[`${cBase}.type`] ?? "text").toLowerCase();
        if (cType === "text" && attrs[`${cBase}.text`]) {
          parts.push({ type: "text", text: attrs[`${cBase}.text`]! });
        } else if (cType === "image") {
          const url =
            attrs[`${cBase}.image.url.url`] ??
            attrs[`${cBase}.image.url`] ??
            "image";
          parts.push({ type: "media", modality: "image", uriOrName: url });
        }
      }
    } else if (attrs[`${base}.content`] !== undefined) {
      const rawContent = attrs[`${base}.content`]!;
      if (role === "tool") {
        parts.push({
          type: "tool_result",
          ...(toolCallId ? { id: toolCallId } : {}),
          ...(name ? { name } : {}),
          result: unwrapStructuredValue(rawContent),
        });
      } else {
        parts.push(...normalizeContentPart(unwrapStructuredValue(rawContent)));
      }
    }

    const tcIndices = new Set<number>();
    const tcRe = new RegExp(`^${base.replace(/\./g, "\\.")}\\.tool_calls\\.(\\d+)\\.tool_call\\.`);
    for (const key of Object.keys(attrs)) {
      const m = key.match(tcRe);
      if (m) tcIndices.add(Number(m[1]));
    }
    for (const tcIdx of [...tcIndices].sort((a, b) => a - b)) {
      const tcBase = `${base}.tool_calls.${tcIdx}.tool_call`;
      const tcName =
        attrs[`${tcBase}.function.name`] ??
        attrs[`${tcBase}.name`];
      if (!tcName) continue;
      const tcId = attrs[`${tcBase}.id`] || undefined;
      const tcArgs = parseArgumentsValue(
        attrs[`${tcBase}.function.arguments`] ?? attrs[`${tcBase}.arguments`],
      );
      parts.push({
        type: "tool_call",
        ...(tcId ? { id: tcId } : {}),
        name: tcName,
        arguments: tcArgs,
      });
    }

    if (parts.length > 0) {
      messages.push({
        role,
        parts,
        ...(name ? { name } : {}),
        ...(toolCallId ? { toolCallId } : {}),
      });
    }
  }
  return messages;
}

function parseOpenLLMetryIndexedMessages(
  attrs: Record<string, string>,
  prefix: "gen_ai.prompt" | "gen_ai.completion",
): CanonicalMessage[] {
  const indices = new Set<number>();
  const re = new RegExp(`^${prefix.replace(/\./g, "\\.")}\\.(\\d+)\\.`);
  for (const key of Object.keys(attrs)) {
    const match = key.match(re);
    if (match) indices.add(Number(match[1]));
  }
  if (indices.size === 0) return [];

  const messages: CanonicalMessage[] = [];
  for (const idx of [...indices].sort((a, b) => a - b)) {
    const base = `${prefix}.${idx}`;
    const role = normalizeRole(
      attrs[`${base}.role`] ?? (prefix === "gen_ai.completion" ? "assistant" : "user"),
    );
    const name = attrs[`${base}.name`] || undefined;
    const toolCallId = attrs[`${base}.tool_call_id`] || undefined;
    const finishReason = attrs[`${base}.finish_reason`] || undefined;
    const parts: CanonicalContentPart[] = [];

    if (attrs[`${base}.reasoning_content`]) {
      parts.push({ type: "reasoning", text: attrs[`${base}.reasoning_content`]! });
    }

    const rawContent = attrs[`${base}.content`];
    if (rawContent !== undefined && rawContent !== "") {
      if (role === "tool") {
        parts.push({
          type: "tool_result",
          ...(toolCallId ? { id: toolCallId } : {}),
          ...(name ? { name } : {}),
          result: unwrapStructuredValue(rawContent),
        });
      } else {
        parts.push(...normalizeContentPart(unwrapStructuredValue(rawContent)));
      }
    }

    const tcIndices = new Set<number>();
    const tcRe = new RegExp(`^${base.replace(/\./g, "\\.")}\\.(?:tool_calls|function_call)\\.(\\d+)\\.`);
    for (const key of Object.keys(attrs)) {
      const m = key.match(tcRe);
      if (m) tcIndices.add(Number(m[1]));
    }
    for (const tcIdx of [...tcIndices].sort((a, b) => a - b)) {
      const tcBase = `${base}.tool_calls.${tcIdx}`;
      const tcName =
        attrs[`${tcBase}.name`] ??
        attrs[`${tcBase}.function.name`];
      if (!tcName) continue;
      const tcId = attrs[`${tcBase}.id`] || undefined;
      const tcArgs = parseArgumentsValue(
        attrs[`${tcBase}.arguments`] ?? attrs[`${tcBase}.function.arguments`],
      );
      parts.push({
        type: "tool_call",
        ...(tcId ? { id: tcId } : {}),
        name: tcName,
        arguments: tcArgs,
      });
    }

    if (attrs[`${base}.function_call.name`] && !parts.some((p) => p.type === "tool_call")) {
      parts.push({
        type: "tool_call",
        name: attrs[`${base}.function_call.name`]!,
        arguments: parseArgumentsValue(attrs[`${base}.function_call.arguments`]),
      });
    }

    if (parts.length > 0) {
      messages.push({
        role,
        parts,
        ...(name ? { name } : {}),
        ...(toolCallId ? { toolCallId } : {}),
        ...(finishReason ? { finishReason } : {}),
      });
    }
  }
  return messages;
}

function parseOtelV127MessageEvents(events: SpanEvent[]): {
  inputMessages: CanonicalMessage[];
  outputMessages: CanonicalMessage[];
} {
  const inputMessages: CanonicalMessage[] = [];
  const outputMessages: CanonicalMessage[] = [];

  for (const ev of events) {
    const a = ev.attributes ?? {};
    if (
      ev.name === "gen_ai.system.message" ||
      ev.name === "gen_ai.user.message" ||
      ev.name === "gen_ai.assistant.message" ||
      ev.name === "gen_ai.tool.message"
    ) {
      const defaultRole =
        ev.name === "gen_ai.system.message"
          ? "system"
          : ev.name === "gen_ai.user.message"
            ? "user"
            : ev.name === "gen_ai.assistant.message"
              ? "assistant"
              : "tool";
      const parsed = normalizeMessage({
        role: a.role ?? defaultRole,
        content: unwrapStructuredValue(a.content ?? a.body),
        tool_calls: parseJsonAttr<unknown[]>(a.tool_calls),
        tool_call_id: a.id ?? a.tool_call_id,
        name: a.name,
      });
      if (parsed) inputMessages.push(parsed);
    } else if (ev.name === "gen_ai.choice") {
      const msgRaw = unwrapStructuredValue(a.message ?? a.content);
      const choiceMsg = isRecord(msgRaw)
        ? normalizeMessage({
            role: "assistant",
            ...msgRaw,
            ...(a.finish_reason ? { finish_reason: a.finish_reason } : {}),
            ...(a.tool_calls ? { tool_calls: parseJsonAttr<unknown[]>(a.tool_calls) } : {}),
          })
        : normalizeMessage({
            role: "assistant",
            content: msgRaw,
            tool_calls: parseJsonAttr<unknown[]>(a.tool_calls),
            finish_reason: a.finish_reason,
          });
      if (choiceMsg) outputMessages.push(choiceMsg);
    } else if (ev.name === "gen_ai.content.prompt") {
      const rawPrompt = a.content ?? a["gen_ai.prompt"];
      if (rawPrompt !== undefined) {
        inputMessages.push(...normalizeMessageList(rawPrompt));
      }
    } else if (ev.name === "gen_ai.content.completion") {
      const rawComp = a.content ?? a["gen_ai.completion"];
      if (rawComp !== undefined) {
        const list = normalizeMessageList(rawComp);
        for (const item of list) {
          outputMessages.push({
            ...item,
            role: item.role === "user" ? "assistant" : item.role,
          });
        }
      }
    }
  }

  return { inputMessages, outputMessages };
}

function parseRetrievedDocuments(
  attrs: Record<string, string>,
  spOutput: unknown,
): RetrievedDocument[] {
  const docs: RetrievedDocument[] = [];
  const indices = new Set<number>();
  for (const key of Object.keys(attrs)) {
    const m = key.match(/^retrieval\.documents\.(\d+)\.document\./);
    if (m) indices.add(Number(m[1]));
  }
  if (indices.size > 0) {
    for (const idx of [...indices].sort((a, b) => a - b)) {
      const base = `retrieval.documents.${idx}.document`;
      const content = attrs[`${base}.content`] ?? "";
      const id = attrs[`${base}.id`] || undefined;
      const scoreRaw = attrs[`${base}.score`];
      const score =
        scoreRaw !== undefined && Number.isFinite(Number(scoreRaw))
          ? Number(scoreRaw)
          : undefined;
      const metadataRaw = parseJsonAttr<Record<string, unknown>>(attrs[`${base}.metadata`]);
      if (content || id) {
        docs.push({
          ...(id ? { id } : {}),
          content,
          ...(score !== undefined ? { score } : {}),
          ...(metadataRaw ? { metadata: metadataRaw } : {}),
        });
      }
    }
    return docs;
  }

  const parsedDocList = parseJsonAttr<unknown[]>(attrs["retrieval.documents"]);
  const candidates =
    parsedDocList ??
    (isRecord(spOutput) && Array.isArray(spOutput.documents)
      ? spOutput.documents
      : Array.isArray(spOutput)
        ? spOutput
        : null);

  if (candidates) {
    for (const item of candidates) {
      if (!isRecord(item)) continue;
      const docObj = isRecord(item.document) ? item.document : item;
      const content =
        typeof docObj.page_content === "string"
          ? docObj.page_content
          : typeof docObj.pageContent === "string"
            ? docObj.pageContent
            : typeof docObj.content === "string"
              ? docObj.content
              : null;
      if (content === null) continue;
      const id = typeof docObj.id === "string" ? docObj.id : undefined;
      const score = typeof docObj.score === "number" ? docObj.score : undefined;
      const metadata = isRecord(docObj.metadata) ? docObj.metadata : undefined;
      docs.push({
        ...(id ? { id } : {}),
        content,
        ...(score !== undefined ? { score } : {}),
        ...(metadata ? { metadata } : {}),
      });
    }
  }
  return docs;
}

function unwrapToolPayload(raw: unknown): unknown {
  const val = unwrapStructuredValue(raw);
  if (!isRecord(val)) return val;

  const lc = unwrapLangChainConstructor(val);
  if (lc !== val && lc.content !== undefined) {
    return unwrapStructuredValue(lc.content);
  }
  if (
    (val.type === "tool" || val.role === "tool") &&
    val.content !== undefined &&
    ("tool_call_id" in val || "toolCallId" in val || Object.keys(val).length <= 4)
  ) {
    return unwrapStructuredValue(val.content);
  }
  // OpenCode tool wrapper: { title, output, metadata }
  if (typeof val.output === "string" && ("title" in val || "metadata" in val)) {
    return unwrapStructuredValue(val.output);
  }
  return val;
}

function extractSpanErrorText(
  span: SpanSummary,
  detail: SpanDetail | null | undefined,
  attrs: Record<string, string>,
  events: SpanEvent[],
  spOutput: unknown,
): string | null {
  for (const ev of events) {
    if (ev.name === "exception") {
      const exType = eventAttrString(ev.attributes, "exception.type")?.trim();
      const exMsg = eventAttrString(ev.attributes, "exception.message")?.trim();
      if (exType && exMsg) {
        return exMsg.startsWith(exType) ? exMsg : `${exType}: ${exMsg}`;
      }
      if (exMsg) return exMsg;
      if (exType) return exType;
    }
  }

  if (isRecord(spOutput) && isRecord(spOutput.error)) {
    const errType = typeof spOutput.error.type === "string" ? spOutput.error.type.trim() : "";
    const errMsg = typeof spOutput.error.message === "string" ? spOutput.error.message.trim() : "";
    if (errMsg) {
      return errType && errType !== "unknown" ? `${errType}: ${errMsg}` : errMsg;
    }
  }

  const statusMsg = (detail?.status_message ?? span.status_message ?? "").trim();
  if (statusMsg) return statusMsg;

  const spErrMsg = (attrs["sp.error.message"] ?? attrs["error.message"] ?? "").trim();
  const errType = (attrs["error.type"] ?? "").trim();
  if (spErrMsg) {
    return errType && !spErrMsg.startsWith(errType) ? `${errType}: ${spErrMsg}` : spErrMsg;
  }
  if (span.status_code === "ERROR" && errType) {
    return errType;
  }
  return null;
}

function extractInheritedTurnUserMessages(
  context: NormalizeSpanContext | undefined,
): CanonicalMessage[] {
  if (!context) return [];
  if (context.userMessageSpans?.length) {
    const msgs: CanonicalMessage[] = [];
    for (const item of context.userMessageSpans) {
      const uAttrs = mergedAttributes(item.span, item.detail);
      const raw = uAttrs["sp.output"] ?? uAttrs["sp.input"];
      const parsed = normalizeMessageList(raw);
      for (const m of parsed) {
        msgs.push({ ...m, role: "user" });
      }
    }
    if (msgs.length > 0) return msgs;
  }
  if (context.parentTurnSpan) {
    const pAttrs = mergedAttributes(context.parentTurnSpan, context.parentTurnDetail);
    const raw =
      pAttrs["gen_ai.input.messages"] ??
      pAttrs["sp.input"] ??
      pAttrs["input.value"] ??
      pAttrs["traceloop.entity.input"];
    const parsed = normalizeMessageList(raw);
    if (parsed.length > 0) return parsed;
  }
  return [];
}

export function normalizeSpanPayload(
  span: SpanSummary,
  detail?: SpanDetail | null,
  context?: NormalizeSpanContext,
): NormalizedSpanPayload {
  const attrs = mergedAttributes(span, detail);
  const events = mergedEvents(span, detail);
  const effectiveType = effectiveSpanType(span, detail);

  const inferenceEvent = events.find(
    (e) => e.name === "gen_ai.client.inference.operation.details",
  );
  const infAttrs = inferenceEvent?.attributes ?? {};

  const systemInstructions: CanonicalContentPart[] = [];
  const rawSystem =
    attrs["gen_ai.system_instructions"] ??
    infAttrs["gen_ai.system_instructions"] ??
    attrs["ai.prompt.system"] ??
    attrs["llm.system"];
  if (rawSystem !== undefined) {
    systemInstructions.push(...normalizeContentPart(unwrapStructuredValue(rawSystem)));
  }

  let inputMessages: CanonicalMessage[] = [];
  let outputMessages: CanonicalMessage[] = [];

  const otelInputRaw =
    attrs["gen_ai.input.messages"] ?? infAttrs["gen_ai.input.messages"];
  const otelOutputRaw =
    attrs["gen_ai.output.messages"] ?? infAttrs["gen_ai.output.messages"];
  if (otelInputRaw !== undefined) {
    inputMessages = normalizeMessageList(otelInputRaw);
  }
  if (otelOutputRaw !== undefined) {
    outputMessages = normalizeMessageList(otelOutputRaw);
  }

  if (inputMessages.length === 0 || outputMessages.length === 0) {
    const v127 = parseOtelV127MessageEvents(events);
    if (inputMessages.length === 0 && v127.inputMessages.length > 0) {
      inputMessages = v127.inputMessages;
    }
    if (outputMessages.length === 0 && v127.outputMessages.length > 0) {
      outputMessages = v127.outputMessages;
    }
  }

  if (inputMessages.length === 0) {
    const oiIn = parseOpenInferenceIndexedMessages(attrs, "llm.input_messages");
    if (oiIn.length > 0) inputMessages = oiIn;
  }
  if (outputMessages.length === 0) {
    const oiOut = parseOpenInferenceIndexedMessages(attrs, "llm.output_messages");
    if (oiOut.length > 0) outputMessages = oiOut;
  }

  if (inputMessages.length === 0) {
    const tlIn = parseOpenLLMetryIndexedMessages(attrs, "gen_ai.prompt");
    if (tlIn.length > 0) inputMessages = tlIn;
  }
  if (outputMessages.length === 0) {
    const tlOut = parseOpenLLMetryIndexedMessages(attrs, "gen_ai.completion");
    if (tlOut.length > 0) outputMessages = tlOut;
  }

  if (inputMessages.length === 0) {
    if (attrs["ai.prompt.messages"] !== undefined) {
      inputMessages = normalizeMessageList(attrs["ai.prompt.messages"]);
    } else if (attrs["ai.prompt"] !== undefined) {
      const promptParsed = unwrapStructuredValue(attrs["ai.prompt"]);
      if (isRecord(promptParsed)) {
        if (typeof promptParsed.system === "string" && systemInstructions.length === 0) {
          systemInstructions.push({ type: "text", text: promptParsed.system });
        }
        if (promptParsed.messages !== undefined) {
          inputMessages = normalizeMessageList(promptParsed.messages);
        } else if (typeof promptParsed.prompt === "string") {
          inputMessages = [{ role: "user", parts: [{ type: "text", text: promptParsed.prompt }] }];
        }
      } else {
        inputMessages = normalizeMessageList(promptParsed);
      }
    }
  }
  if (outputMessages.length === 0) {
    const vercelParts: CanonicalContentPart[] = [];
    if (attrs["ai.response.reasoning"]) {
      vercelParts.push(...normalizeContentPart({ type: "reasoning", text: attrs["ai.response.reasoning"] }));
    }
    if (attrs["ai.response.text"]) {
      vercelParts.push({ type: "text", text: attrs["ai.response.text"] });
    } else if (attrs["ai.response.object"]) {
      const objVal = unwrapStructuredValue(attrs["ai.response.object"]);
      vercelParts.push({
        type: "text",
        text: typeof objVal === "string" ? objVal : JSON.stringify(objVal, null, 2),
      });
    }
    if (attrs["ai.response.toolCalls"]) {
      const rawCalls = parseJsonAttr<unknown[]>(attrs["ai.response.toolCalls"]) ?? [];
      for (const tc of rawCalls) {
        const item = extractToolCallItem(tc);
        if (item) {
          vercelParts.push({
            type: "tool_call",
            ...(item.id ? { id: item.id } : {}),
            name: item.name,
            arguments: item.arguments,
          });
        }
      }
    }
    if (vercelParts.length > 0) {
      outputMessages = [
        {
          role: "assistant",
          parts: vercelParts,
          ...(attrs["ai.response.finishReason"]
            ? { finishReason: attrs["ai.response.finishReason"] }
            : {}),
        },
      ];
    }
  }

  const spInputUnwrapped = unwrapStructuredValue(
    attrs["sp.input"] ?? attrs["traceloop.entity.input"] ?? attrs["input.value"],
  );
  const spOutputUnwrapped = unwrapStructuredValue(
    attrs["sp.output"] ?? attrs["traceloop.entity.output"] ?? attrs["output.value"],
  );
  const uiActionSummary =
    effectiveType === "ui_action" ? (attrs["sp.ui.action.summary"]?.trim() ?? "") : "";
  const uiActionVerb =
    effectiveType === "ui_action" ? (attrs["sp.ui.action.verb"]?.trim() ?? "") : "";
  const uiActionText =
    uiActionSummary || (uiActionVerb ? `UI ${uiActionVerb}` : "");
  const uiActionPayload =
    effectiveType === "ui_action" ? unwrapStructuredValue(attrs["sp.ui.action.payload"]) : null;

  if (
    inputMessages.length === 0 &&
    spInputUnwrapped !== null &&
    effectiveType !== "tool" &&
    effectiveType !== "http_body"
  ) {
    inputMessages = normalizeMessageList(spInputUnwrapped);
  }
  if (effectiveType === "ui_action" && inputMessages.length === 0 && uiActionText) {
    inputMessages = [{ role: "user", parts: [{ type: "text", text: uiActionText }] }];
  }

  if (
    outputMessages.length === 0 &&
    spOutputUnwrapped !== null &&
    effectiveType !== "tool" &&
    effectiveType !== "retriever" &&
    effectiveType !== "http_body"
  ) {
    if (!(isRecord(spOutputUnwrapped) && "error" in spOutputUnwrapped && Object.keys(spOutputUnwrapped).length === 1)) {
      const outList = normalizeMessageList(spOutputUnwrapped);
      outputMessages = outList.map((m) => ({
        ...m,
        role: m.role === "user" ? "assistant" : m.role,
      }));
    }
  }

  // OpenCode omits sp.input on the first generation inside a turn; inherit from the enclosing turn or user event.
  if (
    effectiveType === "generation" &&
    inputMessages.length === 0 &&
    (context?.isFirstGenerationInTurn ?? true)
  ) {
    const inherited = extractInheritedTurnUserMessages(context);
    if (inherited.length > 0) {
      inputMessages = inherited;
    }
  }

  const nonSystemInput: CanonicalMessage[] = [];
  for (const msg of inputMessages) {
    if (msg.role === "system" || msg.role === "developer") {
      systemInstructions.push(...msg.parts);
    } else {
      nonSystemInput.push(msg);
    }
  }
  inputMessages = nonSystemInput;

  const toolCalls: Array<{ id?: string; name: string; arguments: unknown }> = [];
  const reasoningBlocks: string[] = [];

  for (const msg of outputMessages) {
    for (const part of msg.parts) {
      if (part.type === "tool_call") {
        toolCalls.push({
          ...(part.id ? { id: part.id } : {}),
          name: part.name,
          arguments: part.arguments,
        });
      } else if (part.type === "reasoning" && part.text.trim()) {
        if (!reasoningBlocks.includes(part.text)) {
          reasoningBlocks.push(part.text);
        }
      }
    }
  }

  // OpenCode tool-only steps omit sp.output and record tool invocations only in sp.tool.call_names / sp.tool.call_ids.
  if (toolCalls.length === 0 && effectiveType === "generation") {
    const callNames = parseJsonAttr<string[]>(attrs["sp.tool.call_names"]);
    const callIds = parseJsonAttr<string[]>(attrs["sp.tool.call_ids"]);
    if (Array.isArray(callNames) && callNames.length > 0) {
      const synthParts: CanonicalContentPart[] = [];
      callNames.forEach((rawName, idx) => {
        const name = String(rawName);
        const id = Array.isArray(callIds) && typeof callIds[idx] === "string" ? callIds[idx] : undefined;
        const call = { ...(id ? { id } : {}), name, arguments: {} };
        toolCalls.push(call);
        synthParts.push({ type: "tool_call", ...call });
      });
      if (outputMessages.length === 0) {
        outputMessages = [{ role: "assistant", parts: synthParts }];
      } else {
        outputMessages = [
          {
            ...outputMessages[0]!,
            parts: [...outputMessages[0]!.parts, ...synthParts],
          },
          ...outputMessages.slice(1),
        ];
      }
    }
  }

  if (
    span.span_type === "event" &&
    /(^|\.)(reasoning|thinking)$/i.test(span.name) &&
    spOutputUnwrapped !== null
  ) {
    const rText =
      isRecord(spOutputUnwrapped) && typeof spOutputUnwrapped.text === "string"
        ? spOutputUnwrapped.text
        : typeof spOutputUnwrapped === "string"
          ? spOutputUnwrapped
          : "";
    if (rText.trim() && !reasoningBlocks.includes(rText)) {
      reasoningBlocks.push(rText);
    }
  }

  const rawToolName =
    attrs["gen_ai.tool.name"] ??
    attrs["sp.tool.name"] ??
    attrs["ai.toolCall.name"] ??
    attrs["tool.name"] ??
    (effectiveType === "tool" ? attrs["traceloop.entity.name"] : undefined) ??
    (effectiveType === "tool"
      ? span.name.replace(/^(?:execute_tool\s+|tool\.)/i, "").trim()
      : undefined);
  const toolName = rawToolName ? rawToolName.trim() : null;

  const toolCallId =
    (
      attrs["gen_ai.tool.call.id"] ??
      attrs["ai.toolCall.id"] ??
      attrs["sp.tool.call.id"] ??
      attrs["tool.call.id"] ??
      ""
    ).trim() || null;

  let toolInput: unknown | null = null;
  let toolOutput: unknown | null = null;

  if (
    effectiveType === "tool" ||
    effectiveType === "retriever" ||
    effectiveType === "guardrail" ||
    attrs["gen_ai.tool.call.arguments"] !== undefined ||
    attrs["ai.toolCall.args"] !== undefined ||
    attrs["tool.parameters"] !== undefined
  ) {
    const rawIn =
      attrs["gen_ai.tool.call.arguments"] ??
      infAttrs["gen_ai.tool.call.arguments"] ??
      attrs["ai.toolCall.args"] ??
      attrs["tool.parameters"] ??
      attrs["sp.input"] ??
      attrs["traceloop.entity.input"] ??
      attrs["input.value"];
    if (rawIn !== undefined) {
      toolInput = unwrapToolPayload(rawIn);
    }

    let rawOut: unknown =
      attrs["gen_ai.tool.call.result"] ??
      infAttrs["gen_ai.tool.call.result"] ??
      attrs["ai.toolCall.result"] ??
      attrs["sp.output"] ??
      attrs["traceloop.entity.output"] ??
      attrs["output.value"];

    if (rawOut === undefined) {
      const toolEv = events.find((e) => e.name === "gen_ai.tool.message");
      if (toolEv?.attributes?.content !== undefined) {
        rawOut = toolEv.attributes.content;
      }
    }
    if (rawOut !== undefined) {
      toolOutput = unwrapToolPayload(rawOut);
    }
  }

  const retrievedDocuments =
    effectiveType === "retriever" ||
    attrs["retrieval.documents.0.document.content"] !== undefined ||
    attrs["retrieval.documents"] !== undefined
      ? parseRetrievedDocuments(attrs, spOutputUnwrapped)
      : [];

  const errorText = extractSpanErrorText(span, detail, attrs, events, spOutputUnwrapped);
  const delta = computePromptDelta(
    inputMessages,
    systemInstructions,
    context?.priorInputMessages ?? null,
    context?.priorSystemInstructions ?? null,
  );
  const reasoningText =
    reasoningBlocks.length > 0 ? reasoningBlocks.join("\n\n") : null;
  const normalizedPayloads = normalizeSpanPayloads({
    attributes: attrs,
    resource_attributes: mergedResourceAttributes(span, detail),
    events,
    http_request_body: detail?.http_request_body ?? (span as Partial<SpanDetail>).http_request_body,
    http_response_body: detail?.http_response_body ?? (span as Partial<SpanDetail>).http_response_body,
    http_request_headers:
      detail?.http_request_headers ?? (span as Partial<SpanDetail>).http_request_headers,
    http_response_headers:
      detail?.http_response_headers ?? (span as Partial<SpanDetail>).http_response_headers,
  });
  const canonicalHttpReq =
    normalizedPayloads.http.requestBody.status === "present"
      ? normalizedPayloads.http.requestBody.value
      : null;
  const canonicalHttpResp =
    normalizedPayloads.http.responseBody.status === "present"
      ? normalizedPayloads.http.responseBody.value
      : null;
  const domainInput = formatDomainInputPayload(normalizedPayloads);
  const domainOutput = formatDomainOutputPayload(normalizedPayloads);

  const rawInput =
    toolInput ??
    spInputUnwrapped ??
    uiActionPayload ??
    (uiActionText || null) ??
    unwrapStructuredValue(
      otelInputRaw ??
        attrs["ai.prompt"] ??
        attrs["ai.prompt.messages"],
    ) ??
    canonicalHttpReq ??
    domainInput;
  const rawOutput =
    toolOutput ??
    spOutputUnwrapped ??
    unwrapStructuredValue(
      otelOutputRaw ??
        attrs["ai.response.text"] ??
        attrs["ai.response.object"],
    ) ??
    canonicalHttpResp ??
    domainOutput;

  return {
    effectiveType,
    systemInstructions,
    inputMessages,
    promptDelta: {
      added: delta.added,
      priorHistoryCount: delta.priorHistoryCount,
      systemChanged: delta.systemChanged,
    },
    outputMessages,
    reasoningText,
    reasoningBlocks,
    toolCalls,
    toolName,
    toolCallId,
    toolInput,
    toolOutput,
    retrievedDocuments,
    rawInput: rawInput ?? null,
    rawOutput: rawOutput ?? null,
    errorText,
  };
}

function stableJsonStringify(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(stableJsonStringify).join(",")}]`;
  }
  const rec = value as JsonRecord;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJsonStringify(rec[k])}`).join(",")}}`;
}

export function canonicalPartSignature(part: CanonicalContentPart): string {
  switch (part.type) {
    case "text":
      return `text:${part.text}`;
    case "reasoning":
      return `reasoning:${part.text}`;
    case "tool_call":
      return `tool_call:${part.id ?? ""}:${part.name}:${stableJsonStringify(part.arguments)}`;
    case "tool_result":
      return `tool_result:${part.id ?? ""}:${part.name ?? ""}:${part.isError ? "1" : "0"}:${stableJsonStringify(part.result)}`;
    case "media":
      return `media:${part.modality}:${part.mimeType ?? ""}:${part.uriOrName ?? ""}`;
  }
}

export function areCanonicalPartsEqual(
  a: CanonicalContentPart[],
  b: CanonicalContentPart[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (canonicalPartSignature(a[i]!) !== canonicalPartSignature(b[i]!)) {
      return false;
    }
  }
  return true;
}

export function areCanonicalMessagesEqual(
  a: CanonicalMessage | undefined,
  b: CanonicalMessage | undefined,
): boolean {
  if (!a || !b) return false;
  if (a.role !== b.role) return false;
  if ((a.name ?? "") !== (b.name ?? "")) return false;
  if ((a.toolCallId ?? "") !== (b.toolCallId ?? "")) return false;
  if (areCanonicalPartsEqual(a.parts, b.parts)) return true;

  // Some SDKs strip reasoning blocks when replaying prior assistant turns into inputMessages.
  if (a.role === "assistant") {
    const stripReasoning = (parts: CanonicalContentPart[]) =>
      parts.filter((p) => p.type !== "reasoning");
    const aCore = stripReasoning(a.parts);
    const bCore = stripReasoning(b.parts);
    if (aCore.length > 0 && bCore.length > 0 && areCanonicalPartsEqual(aCore, bCore)) {
      return true;
    }
  }
  return false;
}

function separateSystemMessages(
  messages: CanonicalMessage[],
  explicitSystem: CanonicalContentPart[],
): {
  system: CanonicalContentPart[];
  history: CanonicalMessage[];
} {
  const system = [...explicitSystem];
  const history: CanonicalMessage[] = [];
  for (const msg of messages) {
    if (msg.role === "system" || msg.role === "developer") {
      system.push(...msg.parts);
    } else {
      history.push(msg);
    }
  }
  return { system, history };
}

/**
 * Tail-anchor overlap matching:
 * Finds the longest suffix of `priorHistory` (`priorHistory[pStart..priorHistory.length]`)
 * that matches a contiguous slice of `currentHistory` (`currentHistory[cStart..cStart+len]`).
 * This survives both mutated dynamic timestamps in `messages[0]` and sliding-window truncation
 * without erasing newly appended user or tool messages at the tail of `currentHistory`.
 */
function findTailAnchoredOverlap(
  priorHistory: CanonicalMessage[],
  currentHistory: CanonicalMessage[],
): { cStart: number; cEnd: number; pStart: number } | null {
  if (priorHistory.length === 0 || currentHistory.length === 0) return null;

  for (let pStart = 0; pStart < priorHistory.length; pStart++) {
    const suffixLen = priorHistory.length - pStart;
    if (suffixLen > currentHistory.length) continue;

    for (let cStart = 0; cStart <= currentHistory.length - suffixLen; cStart++) {
      // Interior matches after sliding-window truncation require >= 2 messages; prefer earliest
      // cStart so repeated short user confirmations at the tail are never swallowed into prior history.
      if (pStart > 0 && cStart > 0 && suffixLen < 2) continue;
      let allMatch = true;
      for (let k = 0; k < suffixLen; k++) {
        if (!areCanonicalMessagesEqual(priorHistory[pStart + k], currentHistory[cStart + k])) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        return { cStart, cEnd: cStart + suffixLen, pStart };
      }
    }
  }
  return null;
}

export function computePromptDelta(
  currentInput: CanonicalMessage[],
  currentSystem: CanonicalContentPart[],
  priorInput: CanonicalMessage[] | null,
  priorSystem?: CanonicalContentPart[] | null,
): PromptDeltaResult {
  const cur = separateSystemMessages(currentInput, currentSystem);
  if (!priorInput || priorInput.length === 0) {
    const sysChanged =
      priorSystem != null ? !areCanonicalPartsEqual(cur.system, priorSystem) : cur.system.length > 0;
    return {
      added: cur.history,
      addedMessages: cur.history,
      systemInstructions: cur.system,
      systemChanged: sysChanged,
      priorHistoryCount: 0,
      priorMessages: [],
      truncated: false,
    };
  }

  const prev = separateSystemMessages(priorInput, priorSystem ?? []);
  const systemChanged = !areCanonicalPartsEqual(cur.system, prev.system);
  const match = findTailAnchoredOverlap(prev.history, cur.history);

  if (!match) {
    return {
      added: cur.history,
      addedMessages: cur.history,
      systemInstructions: cur.system,
      systemChanged,
      priorHistoryCount: 0,
      priorMessages: [],
      truncated: false,
    };
  }

  const added = cur.history.slice(match.cEnd);
  return {
    added,
    addedMessages: added,
    systemInstructions: cur.system,
    systemChanged,
    priorHistoryCount: match.cEnd,
    priorMessages: cur.history.slice(0, match.cEnd),
    truncated: match.pStart > 0 && match.cStart === 0,
  };
}

export function nearestAgentAncestor<T extends SpanSummary>(
  span: T,
  byId: Map<string, T>,
  details?: Map<string, SpanDetail>,
): T | null {
  const seen = new Set<string>([span.span_id]);
  let cur = span.parent_span_id ? byId.get(span.parent_span_id) : undefined;
  while (cur && !seen.has(cur.span_id)) {
    if (effectiveSpanType(cur, details?.get(cur.span_id)) === "agent") {
      return cur;
    }
    seen.add(cur.span_id);
    cur = cur.parent_span_id ? byId.get(cur.parent_span_id) : undefined;
  }
  return null;
}

export function spanLineageKey<T extends SpanSummary>(
  span: T,
  byId: Map<string, T>,
  details?: Map<string, SpanDetail>,
): string {
  const agent =
    effectiveSpanType(span, details?.get(span.span_id)) === "agent"
      ? span
      : nearestAgentAncestor(span, byId, details);
  return agent ? `agent:${agent.span_id}` : `trace:${span.trace_id}`;
}

/**
 * Computes prompt deltas for every generation span in a session, scoped by
 * nearest `agent` ancestor lineage so parallel sub-agents never cross-contaminate,
 * while seeding sequential top-level conversational turns when a turn's first
 * generation carries the prior top-level turn's message history.
 */
export function computeSessionPromptDeltas(
  spans: SpanSummary[],
  details: Map<string, SpanDetail> = new Map(),
): Map<string, PromptDeltaResult> {
  const byId = new Map(spans.map((s) => [s.span_id, s]));
  const sorted = [...spans].sort(
    (a, b) => Date.parse(a.start_time) - Date.parse(b.start_time),
  );

  const agents = sorted.filter(
    (s) => effectiveSpanType(s, details.get(s.span_id)) === "agent",
  );
  const topAgents = agents.filter((a) => !nearestAgentAncestor(a, byId, details));
  const overlappingAgentIds = new Set<string>();
  for (let i = 0; i < topAgents.length; i++) {
    const a = topAgents[i]!;
    const aStart = Date.parse(a.start_time);
    const aEnd = Date.parse(a.end_time ?? a.start_time);
    for (let j = i + 1; j < topAgents.length; j++) {
      const b = topAgents[j]!;
      const bStart = Date.parse(b.start_time);
      const bEnd = Date.parse(b.end_time ?? b.start_time);
      if (aStart < bEnd && bStart < aEnd) {
        overlappingAgentIds.add(a.span_id);
        overlappingAgentIds.add(b.span_id);
      }
    }
  }
  const sequentialTopAgentIds = new Set(
    topAgents
      .filter((a) => !overlappingAgentIds.has(a.span_id))
      .map((a) => a.span_id),
  );

  type PriorState = {
    withOutput: CanonicalMessage[];
    inputOnly: CanonicalMessage[];
    system: CanonicalContentPart[];
  };

  const lineageState = new Map<string, PriorState>();
  let lastSequentialTopState: PriorState | null = null;
  let lastSequentialTopAgentId: string | null = null;

  const userMessageSpans = sorted
    .filter(
      (s) =>
        s.span_type === "event" &&
        /(^|[.\-_])(user|human|customer)([.\-_]|$)/i.test(s.name),
    )
    .map((s) => ({ span: s, detail: details.get(s.span_id) }));

  const results = new Map<string, PromptDeltaResult>();
  const seenFirstGenInLineage = new Set<string>();

  for (const s of sorted) {
    const detail = details.get(s.span_id);
    if (effectiveSpanType(s, detail) !== "generation") continue;

    const ownerAgent = nearestAgentAncestor(s, byId, details);
    const lineage = ownerAgent ? `agent:${ownerAgent.span_id}` : `trace:${s.trace_id}`;
    const isFirstInLineage = !seenFirstGenInLineage.has(lineage);
    seenFirstGenInLineage.add(lineage);

    const turnUsers = ownerAgent
      ? userMessageSpans.filter((u) => {
          const uOwner = nearestAgentAncestor(u.span, byId, details);
          if (uOwner) return uOwner.span_id === ownerAgent.span_id;
          return u.span.trace_id === ownerAgent.trace_id;
        })
      : userMessageSpans.filter((u) => u.span.trace_id === s.trace_id);

    const normalized = normalizeSpanPayload(s, detail, {
      parentTurnSpan: ownerAgent ?? undefined,
      parentTurnDetail: ownerAgent ? details.get(ownerAgent.span_id) : null,
      userMessageSpans: turnUsers,
      isFirstGenerationInTurn: isFirstInLineage,
    });

    let prior = lineageState.get(lineage) ?? null;
    if (
      !prior &&
      ownerAgent &&
      sequentialTopAgentIds.has(ownerAgent.span_id) &&
      lastSequentialTopState &&
      lastSequentialTopAgentId !== ownerAgent.span_id
    ) {
      const probe = computePromptDelta(
        normalized.inputMessages,
        normalized.systemInstructions,
        lastSequentialTopState.withOutput,
        lastSequentialTopState.system,
      );
      if (probe.priorHistoryCount > 0) {
        prior = lastSequentialTopState;
      } else {
        const probeInputOnly = computePromptDelta(
          normalized.inputMessages,
          normalized.systemInstructions,
          lastSequentialTopState.inputOnly,
          lastSequentialTopState.system,
        );
        if (probeInputOnly.priorHistoryCount > 0) {
          prior = {
            withOutput: lastSequentialTopState.inputOnly,
            inputOnly: lastSequentialTopState.inputOnly,
            system: lastSequentialTopState.system,
          };
        }
      }
    }

    let delta = computePromptDelta(
      normalized.inputMessages,
      normalized.systemInstructions,
      prior ? prior.withOutput : null,
      prior ? prior.system : null,
    );
    if (
      prior &&
      delta.priorHistoryCount === 0 &&
      prior.inputOnly.length > 0 &&
      prior.withOutput.length !== prior.inputOnly.length
    ) {
      delta = computePromptDelta(
        normalized.inputMessages,
        normalized.systemInstructions,
        prior.inputOnly,
        prior.system,
      );
    }

    results.set(s.span_id, delta);

    if (normalized.inputMessages.length > 0 || normalized.outputMessages.length > 0) {
      const nextState: PriorState = {
        withOutput: [...normalized.inputMessages, ...normalized.outputMessages],
        inputOnly: normalized.inputMessages,
        system: normalized.systemInstructions,
      };
      lineageState.set(lineage, nextState);
      if (ownerAgent && sequentialTopAgentIds.has(ownerAgent.span_id)) {
        lastSequentialTopState = nextState;
        lastSequentialTopAgentId = ownerAgent.span_id;
      }
    }
  }

  return results;
}

export function formatCanonicalPart(part: CanonicalContentPart): string {
  switch (part.type) {
    case "text":
      return part.text;
    case "reasoning":
      return part.text;
    case "tool_call": {
      const argsStr =
        typeof part.arguments === "string"
          ? part.arguments
          : JSON.stringify(part.arguments ?? {}, null, 2);
      return `tool_call ${part.name}${part.id ? ` (${part.id})` : ""}\n${argsStr}`;
    }
    case "tool_result": {
      const respStr =
        typeof part.result === "string"
          ? part.result
          : JSON.stringify(part.result ?? null, null, 2);
      const header = part.name
        ? `tool_result ${part.name}${part.id ? ` (${part.id})` : ""}`
        : part.id
          ? `tool_result (${part.id})`
          : "";
      return header ? `${header}\n${respStr}` : respStr;
    }
    case "media":
      return `[${part.modality}: ${part.uriOrName ?? part.mimeType ?? "binary"}]`;
  }
}

export function formatCanonicalMessage(msg: CanonicalMessage): string {
  const body = msg.parts.map(formatCanonicalPart).filter(Boolean).join("\n\n");
  return body;
}

export function formatCanonicalMessages(
  messages: CanonicalMessage[],
  opts?: { includeRoles?: boolean },
): string {
  if (messages.length === 0) return "";
  const includeRoles = opts?.includeRoles ?? messages.length > 1;
  return messages
    .map((m) => {
      const body = formatCanonicalMessage(m);
      if (!includeRoles) return body;
      const roleHeader = m.name ? `[${m.role}: ${m.name}]` : `[${m.role}]`;
      return `${roleHeader}\n${body}`;
    })
    .filter(Boolean)
    .join("\n\n");
}

export function formatStructuredValue(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function normalizeSpanKind(
  rawKind: string | null | undefined,
  effectiveType: string,
  attrs: Record<string, string>,
): SpanComponentIdentity["spanKind"] {
  const cleaned = (rawKind ?? "")
    .trim()
    .toUpperCase()
    .replace(/^SPAN_KIND_/, "");
  if (
    cleaned === "CLIENT" ||
    cleaned === "SERVER" ||
    cleaned === "PRODUCER" ||
    cleaned === "CONSUMER" ||
    cleaned === "INTERNAL"
  ) {
    return cleaned;
  }
  if (effectiveType === "generation" || effectiveType === "embedding") {
    return "CLIENT";
  }
  if (attrs["http.route"] || (attrs["client.address"] && !attrs["url.full"]?.startsWith("http"))) {
    return "SERVER";
  }
  if (attrs["http.request.method"] && attrs["url.full"]) {
    return "CLIENT";
  }
  if (
    attrs["db.system.name"] ||
    attrs["db.system"] ||
    attrs["rpc.system.name"] ||
    attrs["rpc.system"] ||
    attrs["rpc.service"] ||
    attrs["sp.mcp.server"]
  ) {
    return "CLIENT";
  }
  const msgOp = (
    attrs["messaging.operation.name"] ??
    attrs["messaging.operation.type"] ??
    attrs["messaging.operation"] ??
    ""
  ).toLowerCase();
  if (msgOp === "publish" || msgOp === "send" || msgOp === "create") {
    return "PRODUCER";
  }
  if (msgOp === "receive" || msgOp === "process" || msgOp === "deliver") {
    return "CONSUMER";
  }
  return "INTERNAL";
}

function resolveOperationDomain(
  span: SpanSummary,
  effectiveType: string,
  attrs: Record<string, string>,
): OtelOperationDomain {
  if (
    attrs["mcp.method.name"] ||
    attrs["sp.mcp.server"] ||
    attrs["mcp.tool.name"] ||
    span.name.startsWith("mcp.")
  ) {
    return "mcp";
  }
  if (
    effectiveType === "agent" ||
    effectiveType === "generation" ||
    effectiveType === "embedding" ||
    effectiveType === "tool" ||
    effectiveType === "retriever" ||
    effectiveType === "guardrail" ||
    effectiveType === "evaluator" ||
    effectiveType === "chain" ||
    attrs["gen_ai.operation.name"] ||
    attrs["openinference.span.kind"] ||
    attrs["traceloop.span.kind"] ||
    attrs["ai.operationId"]
  ) {
    return "gen_ai";
  }
  if (
    attrs["db.system.name"] ||
    attrs["db.system"] ||
    attrs["db.operation.name"] ||
    attrs["db.query.text"] ||
    attrs["db.statement"]
  ) {
    return "db";
  }
  if (
    attrs["messaging.system"] ||
    attrs["messaging.operation.name"] ||
    attrs["messaging.destination.name"]
  ) {
    return "messaging";
  }
  if (
    attrs["rpc.system.name"] ||
    attrs["rpc.system"] ||
    attrs["rpc.service"] ||
    attrs["rpc.method"]
  ) {
    return "rpc";
  }
  if (effectiveType === "ui_action") {
    return "ui";
  }
  if (
    effectiveType === "http_body" ||
    attrs["http.request.method"] ||
    attrs["http.method"] ||
    attrs["http.response.status_code"] ||
    attrs["url.full"] ||
    attrs["url.path"] ||
    attrs["http.route"]
  ) {
    return "http";
  }
  if (
    attrs["browser.brands"] ||
    attrs["sp.web.event"] ||
    attrs["ui.action"] ||
    span.name.startsWith("ui.")
  ) {
    return "ui";
  }
  return "internal";
}

function extractUrlHost(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname || null;
  } catch {
    return null;
  }
}

function isLoopbackOrIpLiteral(host: string): boolean {
  const lower = host.toLowerCase();
  if (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "0.0.0.0" ||
    lower === "::1"
  ) {
    return true;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(lower)) return true;
  if (lower.includes(":")) return true;
  return false;
}

function normalizeUiActionPlatform(raw: unknown): UiActionPlatform | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "ios" || normalized === "iphone os" || normalized === "ipados") {
    return "ios";
  }
  if (normalized === "android") {
    return "android";
  }
  if (normalized === "web" || normalized === "browser") {
    return "web";
  }
  return undefined;
}

function normalizeUiActionCaptureSource(raw: unknown): UiActionCaptureSource | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase().replace(/-/g, "_");
  if (normalized === "web_sdk" || normalized === "host_agent" || normalized === "otel_sdk") {
    return normalized;
  }
  return undefined;
}

const DATA_IMAGE_URL_RE = /^data:image\/[a-z0-9.+-]+(?:;[a-z0-9=._+-]+)*,/i;

function normalizeSafeScreenshotUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (DATA_IMAGE_URL_RE.test(trimmed)) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return trimmed;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function extractUiActionSemantics(
  span: SpanSummary,
  detail?: SpanDetail | null,
): UiActionSemantics | null {
  if (effectiveSpanType(span, detail) !== "ui_action") {
    return null;
  }
  const attrs = mergedAttributes(span, detail);
  const resAttrs = mergedResourceAttributes(span, detail);
  const rawPayload = parseJsonAttr(attrs["sp.ui.action.payload"]);
  const payloadRecord = isRecord(rawPayload) ? rawPayload : null;

  const platform =
    normalizeUiActionPlatform(attrs["sp.platform"]) ??
    normalizeUiActionPlatform(attrs["sp.ui.action.platform"]) ??
    normalizeUiActionPlatform(resAttrs["sp.platform"]) ??
    normalizeUiActionPlatform(attrs["os.name"]) ??
    normalizeUiActionPlatform(resAttrs["os.name"]) ??
    normalizeUiActionPlatform(attrs["device.platform"]) ??
    normalizeUiActionPlatform(resAttrs["device.platform"]) ??
    normalizeUiActionPlatform(payloadRecord?.platform) ??
    "web";

  const captureSource =
    normalizeUiActionCaptureSource(attrs["sp.ui.action.source"]) ??
    normalizeUiActionCaptureSource(attrs["sp.ui.action.capture_source"]) ??
    normalizeUiActionCaptureSource(attrs["sp.capture.source"]) ??
    normalizeUiActionCaptureSource(resAttrs["sp.capture.source"]) ??
    normalizeUiActionCaptureSource(payloadRecord?.captureSource);

  const screenshotUrl =
    normalizeSafeScreenshotUrl(attrs["sp.ui.action.screenshot"]) ??
    normalizeSafeScreenshotUrl(attrs["sp.ui.action.screenshot_url"]) ??
    normalizeSafeScreenshotUrl(payloadRecord?.screenshot) ??
    normalizeSafeScreenshotUrl(payloadRecord?.screenshotUrl) ??
    normalizeSafeScreenshotUrl(payloadRecord?.screenshot_url);

  return {
    platform,
    ...(captureSource ? { captureSource } : {}),
    ...(screenshotUrl ? { screenshotUrl } : {}),
  };
}

export function formatUiPlatformBadge(
  platform: UiActionPlatform | undefined,
): "iOS" | "Android" | null {
  if (platform === "ios") return "iOS";
  if (platform === "android") return "Android";
  return null;
}

export function formatUiCaptureSourceBadge(
  captureSource: UiActionCaptureSource | undefined,
  platform?: UiActionPlatform,
): "Host Agent" | "OTel SDK" | null {
  if (platform === "web") return null;
  if (captureSource === "host_agent") return "Host Agent";
  if (captureSource === "otel_sdk") return "OTel SDK";
  return null;
}

function inferFallbackServiceName(
  spanKind: SpanComponentIdentity["spanKind"],
  domain: OtelOperationDomain,
  effectiveType: string,
  attrs: Record<string, string>,
  uiPlatform?: UiActionPlatform,
): string {
  if (spanKind === "SERVER") {
    const serverHost = attrs["server.address"]?.trim();
    if (serverHost && !isLoopbackOrIpLiteral(serverHost)) {
      return serverHost;
    }
  }
  if (effectiveType === "ui_action") {
    if (uiPlatform === "ios") return "softprobe-ios";
    if (uiPlatform === "android") return "softprobe-android";
    return "softprobe-web";
  }
  if (
    domain === "ui" ||
    effectiveType === "http_body" ||
    Boolean(attrs["sp.body.capture.status"]) ||
    Boolean(attrs["sp.web.event"]) ||
    Boolean(attrs["browser.brands"])
  ) {
    return "softprobe-web";
  }
  if (domain === "gen_ai" || domain === "mcp") {
    return "softprobe-app";
  }
  return "unknown-service";
}

function formatIdentityDisplayBadge(
  serviceName: string,
  spanKind: SpanComponentIdentity["spanKind"],
  peerTarget: string | null,
  domain: OtelOperationDomain,
): string {
  if (domain === "ui") {
    return "UI";
  }
  const showPeer = spanKind === "CLIENT" || spanKind === "PRODUCER";
  return showPeer && peerTarget && peerTarget !== serviceName
    ? `${serviceName} -> ${peerTarget}`
    : serviceName;
}

export function resolveComponentIdentity(
  span: SpanSummary,
  detail?: SpanDetail | null,
): SpanComponentIdentity {
  const attrs = mergedAttributes(span, detail);
  const resAttrs = mergedResourceAttributes(span, detail);
  const effectiveType = effectiveSpanType(span, detail);
  const uiSemantics =
    effectiveType === "ui_action" ? extractUiActionSemantics(span, detail) : null;

  const inlineAppId = (span as { app_id?: string | null }).app_id;
  const detailAppId = (detail as { app_id?: string | null } | null | undefined)?.app_id;

  const explicitServiceName =
    span.service_name?.trim() ||
    detail?.service_name?.trim() ||
    resAttrs["service.name"]?.trim() ||
    attrs["service.name"]?.trim() ||
    attrs["resource.service.name"]?.trim() ||
    detailAppId?.trim() ||
    inlineAppId?.trim() ||
    attrs["sp.app.id"]?.trim() ||
    "";

  const namespaceOrRuntime =
    resAttrs["service.namespace"]?.trim() ||
    attrs["service.namespace"]?.trim() ||
    resAttrs["telemetry.sdk.language"]?.trim() ||
    attrs["telemetry.sdk.language"]?.trim() ||
    resAttrs["process.runtime.name"]?.trim() ||
    attrs["process.runtime.name"]?.trim() ||
    undefined;

  const rawKind =
    span.span_kind ??
    (detail as { span_kind?: string | null } | null | undefined)?.span_kind ??
    attrs["span.kind"] ??
    attrs["otel.span.kind"];
  const spanKind = normalizeSpanKind(rawKind, effectiveType, attrs);
  const domain = resolveOperationDomain(span, effectiveType, attrs);

  const serviceName =
    explicitServiceName ||
    inferFallbackServiceName(spanKind, domain, effectiveType, attrs, uiSemantics?.platform);

  let peerTarget: string | null =
    attrs["peer.service"]?.trim() ||
    attrs["sp.mcp.server"]?.trim() ||
    attrs["gen_ai.provider.name"]?.trim() ||
    attrs["gen_ai.system"]?.trim() ||
    span.model_provider?.trim() ||
    detail?.model_provider?.trim() ||
    attrs["db.system.name"]?.trim() ||
    attrs["db.system"]?.trim() ||
    attrs["messaging.system"]?.trim() ||
    attrs["rpc.service"]?.trim() ||
    attrs["rpc.system.name"]?.trim() ||
    attrs["rpc.system"]?.trim() ||
    null;

  if (!peerTarget && (spanKind === "CLIENT" || spanKind === "PRODUCER")) {
    const host =
      attrs["server.address"]?.trim() ||
      extractUrlHost(attrs["url.full"]) ||
      attrs["net.peer.name"]?.trim() ||
      null;
    if (host) {
      const port = attrs["server.port"]?.trim();
      peerTarget =
        port && port !== "80" && port !== "443" && (host === "127.0.0.1" || host === "localhost")
          ? `${host}:${port}`
          : host;
    }
  }

  const displayBadge = formatIdentityDisplayBadge(serviceName, spanKind, peerTarget, domain);

  return {
    serviceName,
    namespaceOrRuntime,
    domain,
    spanKind,
    peerTarget,
    displayBadge,
    ...(uiSemantics
      ? {
          uiPlatform: uiSemantics.platform,
          ...(uiSemantics.captureSource ? { uiCaptureSource: uiSemantics.captureSource } : {}),
        }
      : {}),
  };
}

export function resolveSpanIdentities<T extends SpanSummary>(
  spans: T[],
  details?: Map<string, SpanDetail>,
  parentSpanIdByKey?: Map<string, string | undefined>,
): Map<string, SpanComponentIdentity> {
  const byKey = new Map<string, T>();
  const baseByKey = new Map<string, SpanComponentIdentity>();

  for (const span of spans) {
    const key = `${span.trace_id}:${span.span_id}`;
    byKey.set(key, span);
    baseByKey.set(key, resolveComponentIdentity(span, details?.get(span.span_id)));
  }

  const resolved = new Map<string, SpanComponentIdentity>();
  for (const span of spans) {
    const key = `${span.trace_id}:${span.span_id}`;
    const base = baseByKey.get(key)!;
    if (
      base.serviceName !== "unknown-service" ||
      base.spanKind === "SERVER" ||
      base.spanKind === "CONSUMER"
    ) {
      resolved.set(key, base);
      continue;
    }

    let inheritedService: string | null = null;
    const visited = new Set<string>([span.span_id]);
    let cursorParentId = parentSpanIdByKey
      ? parentSpanIdByKey.get(key)
      : span.parent_span_id ?? undefined;

    while (cursorParentId && !visited.has(cursorParentId)) {
      visited.add(cursorParentId);
      const parentKey = `${span.trace_id}:${cursorParentId}`;
      const parentBase = baseByKey.get(parentKey);
      const parentSpan = byKey.get(parentKey);
      if (!parentBase || !parentSpan) break;
      if (parentBase.serviceName !== "unknown-service") {
        inheritedService = parentBase.serviceName;
        break;
      }
      if (parentBase.spanKind === "SERVER" || parentBase.spanKind === "CONSUMER") {
        break;
      }
      cursorParentId = parentSpanIdByKey
        ? parentSpanIdByKey.get(parentKey)
        : parentSpan.parent_span_id ?? undefined;
    }

    if (inheritedService) {
      resolved.set(key, {
        ...base,
        serviceName: inheritedService,
        displayBadge: formatIdentityDisplayBadge(
          inheritedService,
          base.spanKind,
          base.peerTarget,
          base.domain,
        ),
      });
    } else {
      resolved.set(key, base);
    }
  }

  return resolved;
}

const SKIP_BODY_MERGE_KEYS = new Set<string>([
  "sp.observation.type",
  "observation_type",
  ...PAYLOAD_CONTROL_KEYS,
  ...UNAUTHORIZED_TARGET_ATTRIBUTES,
]);

const REQUEST_BODY_KEY_SET = new Set<string>(HTTP_BODY_ALIASES.request);
const RESPONSE_BODY_KEY_SET = new Set<string>(HTTP_BODY_ALIASES.response);

const BODY_PRIORITY_PREFIXES = [
  "http.request.body.",
  "http.response.body.",
  "sp.body.",
];

export function coalesceHttpBodySpans<T extends SpanSummary>(
  spans: T[],
  detailsBySpanId?: Map<string, SpanDetail> | Record<string, SpanDetail>,
): {
  spans: T[];
  details: Map<string, SpanDetail>;
} {
  const details = new Map<string, SpanDetail>();
  if (detailsBySpanId instanceof Map) {
    for (const [id, d] of detailsBySpanId.entries()) {
      details.set(id, {
        ...d,
        attributes: { ...(d.attributes ?? {}) },
        events: [...(d.events ?? [])],
      });
    }
  } else if (detailsBySpanId && typeof detailsBySpanId === "object") {
    for (const [id, d] of Object.entries(detailsBySpanId)) {
      details.set(id, {
        ...d,
        attributes: { ...(d.attributes ?? {}) },
        events: [...(d.events ?? [])],
      });
    }
  }

  for (const s of spans) {
    if (!details.has(s.span_id)) {
      const inlineAttrs = hasInlineSpanFields(s) ? s.attributes : undefined;
      const inlineEvents = hasInlineSpanFields(s) ? s.events : undefined;
      const inlineRes = hasInlineSpanFields(s) ? s.resource_attributes : undefined;
      details.set(s.span_id, {
        ...s,
        attributes: { ...(inlineAttrs ?? {}) },
        events: [...(inlineEvents ?? [])],
        ...(inlineRes ? { resource_attributes: { ...inlineRes } } : {}),
      });
    }
  }

  const spanIndexByKey = new Map<string, number>();
  const spanIndexById = new Map<string, number>();
  spans.forEach((s, idx) => {
    spanIndexByKey.set(`${s.trace_id}:${s.span_id}`, idx);
    if (!spanIndexById.has(s.span_id)) {
      spanIndexById.set(s.span_id, idx);
    }
  });

  const clonedSpans: T[] = spans.map((s) => {
    if (hasInlineSpanFields(s) && (s.attributes || s.events)) {
      return {
        ...s,
        ...(s.attributes ? { attributes: { ...s.attributes } } : {}),
        ...(s.events ? { events: [...s.events] } : {}),
      };
    }
    return { ...s };
  });

  const coalescedBodyIndexes = new Set<number>();

  clonedSpans.forEach((s, idx) => {
    const d = details.get(s.span_id);
    if (effectiveSpanType(s, d) !== "http_body") return;
    if (!s.parent_span_id) return;

    const parentIdx =
      spanIndexByKey.get(`${s.trace_id}:${s.parent_span_id}`) ??
      spanIndexById.get(s.parent_span_id);
    if (parentIdx === undefined || parentIdx === idx) return;

    const parentSpan = clonedSpans[parentIdx]!;
    if (effectiveSpanType(parentSpan, details.get(parentSpan.span_id)) === "http_body") {
      return;
    }

    const parentDetail = details.get(parentSpan.span_id)!;
    const parentPayloads = normalizeSpanPayloads(parentDetail);
    const bodyAttrs = mergedAttributes(s, d);
    const bodyEvents = mergedEvents(s, d);
    const helperPayloads = normalizeSpanPayloads({
      attributes: bodyAttrs,
      events: bodyEvents,
      http_request_body: d?.http_request_body,
      http_response_body: d?.http_response_body,
      http_request_headers: d?.http_request_headers,
      http_response_headers: d?.http_response_headers,
    });
    const nextParentAttrs: Record<string, string> = { ...(parentDetail.attributes ?? {}) };

    const allowReqBody =
      canFillFieldFromHelper(parentPayloads.http.requestBody) &&
      helperPayloads.http.requestBody.status === "present";
    const allowRespBody =
      canFillFieldFromHelper(parentPayloads.http.responseBody) &&
      helperPayloads.http.responseBody.status === "present";
    const allowReqHeaders =
      canFillFieldFromHelper(parentPayloads.http.requestHeaders) &&
      helperPayloads.http.requestHeaders.status === "present";
    const allowRespHeaders =
      canFillFieldFromHelper(parentPayloads.http.responseHeaders) &&
      helperPayloads.http.responseHeaders.status === "present";

    for (const [k, v] of Object.entries(bodyAttrs)) {
      if (SKIP_BODY_MERGE_KEYS.has(k)) continue;
      if (REQUEST_BODY_KEY_SET.has(k) || k.startsWith("http.request.body.")) {
        if (!allowReqBody) continue;
      }
      if (RESPONSE_BODY_KEY_SET.has(k) || k.startsWith("http.response.body.")) {
        if (!allowRespBody) continue;
      }
      if (k === HTTP_REQUEST_HEADERS_KEY || k.startsWith("http.request.header.")) {
        if (!allowReqHeaders) continue;
      }
      if (k === HTTP_RESPONSE_HEADERS_KEY || k.startsWith("http.response.header.")) {
        if (!allowRespHeaders) continue;
      }
      const isBodyField =
        REQUEST_BODY_KEY_SET.has(k) ||
        RESPONSE_BODY_KEY_SET.has(k) ||
        BODY_PRIORITY_PREFIXES.some((p) => k.startsWith(p));
      if (isBodyField || !nextParentAttrs[k]) {
        nextParentAttrs[k] = v;
      }
    }

    const nextParentEvents: SpanEvent[] = mergeHelperEventsRespectingParent(
      parentDetail.events ?? [],
      bodyEvents,
      parentPayloads,
      helperPayloads,
    );

    const updatedDetail: SpanDetail = {
      ...parentDetail,
      attributes: nextParentAttrs,
      events: nextParentEvents,
    };
    details.set(parentSpan.span_id, updatedDetail);
    details.delete(s.span_id);

    if (hasInlineSpanFields(parentSpan)) {
      clonedSpans[parentIdx] = {
        ...parentSpan,
        attributes: nextParentAttrs,
        events: nextParentEvents,
      };
    }

    coalescedBodyIndexes.add(idx);
  });

  const resultSpans = clonedSpans.filter((_, idx) => !coalescedBodyIndexes.has(idx));
  return { spans: resultSpans, details };
}

const HTTP_VERBS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

function extractConcretePath(attrs: Record<string, string>): string | null {
  const candidates = [
    attrs["url.path"],
    attrs["http.request.path"],
    attrs["http.target"],
  ];
  for (const c of candidates) {
    if (c && c.trim() && !c.includes("*")) {
      return c.trim().split("?")[0] || "/";
    }
  }
  const full = attrs["url.full"];
  if (full) {
    try {
      const u = new URL(full);
      if (u.pathname && !u.pathname.includes("*")) {
        return u.pathname;
      }
    } catch {}
  }
  if (attrs["http.route"]?.trim()) {
    return attrs["http.route"].trim();
  }
  return null;
}

export function formatHttpSpanDisplayTitle(
  span: SpanSummary,
  detail?: SpanDetail | null,
): string {
  const attrs = mergedAttributes(span, detail);
  if (effectiveSpanType(span, detail) === "ui_action") {
    const summary = attrs["sp.ui.action.summary"]?.trim();
    if (summary) return summary;
    const verb = attrs["sp.ui.action.verb"]?.trim();
    if (verb) return `UI ${verb}`;
    return span.name;
  }

  const trimmedName = span.name.trim();
  const nameUpper = trimmedName.toUpperCase();
  const leadingVerbMatch = trimmedName.match(/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/i);

  const method = (
    attrs["http.request.method"] ??
    attrs["http.method"] ??
    leadingVerbMatch?.[1] ??
    ""
  )
    .trim()
    .toUpperCase();

  if (!method || !HTTP_VERBS.has(method)) {
    return span.name;
  }

  const isBareMethod = HTTP_VERBS.has(nameUpper);
  const hasWildcard = trimmedName.includes("*");
  if (!isBareMethod && !hasWildcard) {
    return span.name;
  }

  const concretePath = extractConcretePath(attrs);
  if (!concretePath) {
    return span.name;
  }
  return `${method} ${concretePath}`;
}
