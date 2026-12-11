/**
 * 排障视图的派生计算。
 *
 * 全部是纯函数，输入是 API 已经返回的数据，不发任何请求 —— 自身时长、
 * 原发/冒泡错误、重试检测、慢步骤、空闲间隙都由 SpanSummary 算出。
 * 设计依据见 apps/explorer/design/decisions.md。
 */

import type { SpanDetail, SpanSummary, SessionSummary } from "./api";
import type { T } from "./i18n";
import {
  areCanonicalMessagesEqual,
  computePromptDelta,
  effectiveSpanType,
  normalizeMessage,
  normalizeSpanPayload,
  parseJsonAttr as parseSemanticsJsonAttr,
} from "./spanSemantics";

export type WithTiming<T> = T & {
  /** 相对会话起点的毫秒偏移 */
  startMs: number;
  endMs: number;
  /** 总时长 */
  durationMs: number;
  /** 扣掉子 span 占用后的自身耗时 */
  selfMs: number;
};

export type ErrorKind =
  /** 自己就是错误的源头：ERROR 且所有后代都不是 ERROR */
  | "primary"
  /** 只是被下游染红：ERROR 但存在 ERROR 后代 */
  | "bubbled"
  | null;

const ms = (iso: string): number => Date.parse(iso);

/**
 * 区间并集的总长度。
 *
 * 必须求并集而不是把子时长相加 —— 并行工具调用的区间会重叠，
 * 相加会让自身时长算出负数。
 */
export function unionLength(intervals: Array<[number, number]>): number {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [curStart, curEnd] = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i];
    if (s > curEnd) {
      total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    } else if (e > curEnd) {
      curEnd = e;
    }
  }
  return total + (curEnd - curStart);
}

/** 归并成不重叠的区间。互斥分解要用它，unionLength 只给长度、给不了余量。 */
export function mergeIntervals(
  intervals: Array<[number, number]>,
): Array<[number, number]> {
  if (!intervals.length) return [];
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [sorted[0].slice() as [number, number]];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i];
    const last = out[out.length - 1];
    if (s > last[1]) out.push([s, e]);
    else if (e > last[1]) last[1] = e;
  }
  return out;
}

/** a 减去 b 之后还剩多长。 */
export function subtractLength(
  a: Array<[number, number]>,
  b: Array<[number, number]>,
): number {
  const holes = mergeIntervals(b);
  let total = 0;
  for (const [s, e] of mergeIntervals(a)) {
    let cur = s;
    for (const [hs, he] of holes) {
      if (he <= cur) continue;
      if (hs >= e) break;
      if (hs > cur) total += Math.min(hs, e) - cur;
      cur = Math.max(cur, he);
      if (cur >= e) break;
    }
    if (cur < e) total += e - cur;
  }
  return total;
}

export function childrenByParent<T extends SpanSummary>(
  spans: T[],
): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const s of spans) {
    if (!s.parent_span_id) continue;
    const list = map.get(s.parent_span_id);
    if (list) list.push(s);
    else map.set(s.parent_span_id, [s]);
  }
  for (const list of map.values()) list.sort((a, b) => ms(a.start_time) - ms(b.start_time));
  return map;
}

/**
 * 补上时序字段。
 *
 * 子 span 可能因时钟偏移或异步收尾落在父区间之外，先夹到父区间内再算，
 * 否则自身时长会变成负数 —— 真实数据里这种情况并不罕见。
 */
export function withTiming<T extends SpanSummary>(spans: T[]): Array<WithTiming<T>> {
  if (spans.length === 0) return [];
  const kids = childrenByParent(spans);
  const t0 = Math.min(...spans.map((s) => ms(s.start_time)));

  return spans.map((s) => {
    const startMs = ms(s.start_time) - t0;
    const endMs = (s.end_time ? ms(s.end_time) : ms(s.start_time)) - t0;
    const durationMs = Math.max(0, endMs - startMs);

    const clipped: Array<[number, number]> = (kids.get(s.span_id) ?? [])
      .map((k): [number, number] => [
        Math.max(ms(k.start_time) - t0, startMs),
        Math.min((k.end_time ? ms(k.end_time) : ms(k.start_time)) - t0, endMs),
      ])
      .filter(([a, b]) => b > a);

    return {
      ...s,
      startMs,
      endMs,
      durationMs,
      selfMs: Math.max(0, durationMs - unionLength(clipped)),
    };
  });
}

function descendantsOf<T extends SpanSummary>(
  spanId: string,
  kids: Map<string, T[]>,
  acc: T[] = [],
  seen: Set<string> = new Set([spanId]),
): T[] {
  for (const k of kids.get(spanId) ?? []) {
    // 数据可能有环（自父 span、互相指父）—— 与 agentAncestor 同款防御：
    // 见过的节点不再下钻，否则自父 span 会让这里无限递归爆栈
    if (seen.has(k.span_id)) continue;
    seen.add(k.span_id);
    acc.push(k);
    descendantsOf(k.span_id, kids, acc, seen);
  }
  return acc;
}

/**
 * 区分错误的源头与被染红的祖先。
 *
 * 一次工具失败会把 agent → chain → generation → tool 整条链都标成 ERROR。
 * 不区分的话 42 行里十几行是红的，等于没标。
 */
export function classifyErrors<T extends SpanSummary>(
  spans: T[],
): Map<string, ErrorKind> {
  const kids = childrenByParent(spans);
  const out = new Map<string, ErrorKind>();
  for (const s of spans) {
    if (s.status_code !== "ERROR") {
      out.set(s.span_id, null);
      continue;
    }
    const hasErrorDescendant = descendantsOf(s.span_id, kids).some(
      (d) => d.status_code === "ERROR",
    );
    out.set(s.span_id, hasErrorDescendant ? "bubbled" : "primary");
  }
  return out;
}

export type ExtractedError = {
  type: string | null;
  /** 数据里挖到的原始文本；数据缺口时为 null —— 兜底文案由 UI 按语言装配（errorText），
      derive 层不直接产出中文，否则英文模式下会渲染出中文句子 */
  message: string | null;
  stacktrace: string | null;
  /** 这条信息是从哪里挖出来的，UI 要如实告诉用户 */
  source: "exception-event" | "tool-status" | "status-code";
  /** source = tool-status 时的工具名，给 insp.toolFailed 插值用 */
  toolName?: string;
};

/**
 * 按可信度从高到低提取错误信息：exception 事件 → tool 状态（含 status_message / error.message）
 * → status_code === "ERROR"。当三者都未携带具体错误文本时，message 置为 null，由 errorText 按当前语言兜底。
 */
export function extractError(span: SpanDetail): ExtractedError | null {
  const ev = (span.events ?? []).find((e) => e.name === "exception");
  if (ev) {
    const a = (ev.attributes ?? {}) as Record<string, unknown>;
    return {
      type: a["exception.type"] != null ? String(a["exception.type"]) : null,
      message: a["exception.message"] != null ? String(a["exception.message"]) : null,
      stacktrace: a["exception.stacktrace"] != null ? String(a["exception.stacktrace"]) : null,
      source: "exception-event",
    };
  }

  const toolStatus = span.attributes?.["sp.tool.status"];
  if (toolStatus === "error") {
    const fallbackMsg =
      span.status_message?.trim() ||
      span.attributes?.["sp.error.message"]?.trim() ||
      span.attributes?.["error.message"]?.trim() ||
      null;
    return {
      type: span.attributes?.["error.type"]?.trim() || "ToolError",
      message: fallbackMsg,
      stacktrace: null,
      source: "tool-status",
      toolName:
        span.attributes?.["gen_ai.tool.name"] ??
        span.attributes?.["ai.toolCall.name"] ??
        span.attributes?.["tool.name"] ??
        span.name,
    };
  }

  if (span.status_code === "ERROR") {
    const errType = span.attributes?.["error.type"]?.trim() || null;
    const errMsg =
      span.status_message?.trim() ||
      span.attributes?.["sp.error.message"]?.trim() ||
      span.attributes?.["error.message"]?.trim() ||
      null;
    return {
      type: errType,
      message: errMsg,
      stacktrace: null,
      source: "status-code",
    };
  }

  return null;
}

/**
 * 把 extractError 的结构化结果装配成当前语言的 type / message。
 * 数据里有的原文照用；缺的部分走 i18n key（insp.noType / insp.noMessage /
 * insp.toolFailed / insp.statusCodeMsg）。
 */
export function errorText(err: ExtractedError, t: T): { type: string; message: string } {
  const message =
    err.message ??
    (err.source === "tool-status"
      ? t("insp.toolFailed", { name: err.toolName ?? "—" })
      : err.source === "status-code"
        ? t("insp.statusCodeMsg")
        : t("insp.noMessage"));
  return { type: err.type ?? t("insp.noType"), message };
}

/** attributes 是 Record<string,string>，数组型的值在线上是 JSON 字符串（或带 sp.json: 前缀）。 */
export function parseJsonAttr<T>(raw: string | undefined): T | null {
  return parseSemanticsJsonAttr<T>(raw);
}

/* --------------------------------------------------------------------------
   对话结构派生：消息、轮次（generation + 归属工具）、prompt 增量。
   从 ReplayView 提取而来 —— 新版详情页的左 nav、中栏回放、右栏「这一轮新增
   的证据」三处共用同一套归属与去重逻辑，必须只有一份实现。
   -------------------------------------------------------------------------- */

export type Msg = {
  role?: string;
  name?: string;
  content?: unknown;
  parts?: unknown[];
  tool_calls?: unknown[];
  tool_call_id?: string;
};

/** 只有这几类承载叙事；chain/embedding/span 是结构噪声。 */
const NARRATIVE = new Set(["agent", "generation", "tool", "retriever", "guardrail"]);

/** 模型的思考过程：event 类型、名字以 reasoning / thinking 结尾。 */
export const isThought = (s: { span_type: string; name: string }) =>
  s.span_type === "event" && /(^|\.)(reasoning|thinking)$/i.test(s.name);

/** 内容事件（gen_ai.content.prompt / completion 等）的 attributes.content
    是 json-string；不是数组就包成数组。 */
export function eventContent(
  d: { events?: SpanDetail["events"] } | undefined,
  name: string,
): Msg[] | null {
  const ev = (d?.events ?? []).find((e) => e.name === name);
  const raw = ev?.attributes?.content ?? ev?.attributes?.["gen_ai.prompt"] ?? ev?.attributes?.["gen_ai.completion"];
  if (raw == null) return null;
  if (Array.isArray(raw)) return raw as Msg[];
  if (typeof raw === "object") return [raw as Msg];
  if (typeof raw !== "string") return null;
  const parsed = parseSemanticsJsonAttr<unknown>(raw);
  if (parsed == null) return null;
  return Array.isArray(parsed) ? (parsed as Msg[]) : [parsed as Msg];
}

export const sameMsg = (a?: Msg, b?: Msg): boolean => {
  if (!a || !b) return false;
  if (a.role !== b.role) return false;
  if ((a.name ?? "") !== (b.name ?? "")) return false;
  const hasParts = Array.isArray(a.parts) || Array.isArray(b.parts);
  if (hasParts) {
    const ca = normalizeMessage(a);
    const cb = normalizeMessage(b);
    if (ca && cb) return areCanonicalMessagesEqual(ca, cb);
    return JSON.stringify(a.parts ?? a.content ?? null) === JSON.stringify(b.parts ?? b.content ?? null);
  }
  if (("content" in a) !== ("content" in b)) return false;
  if (a.content === undefined && b.content === undefined) return true;
  if (a.content === null || b.content === null) {
    return a.content === b.content;
  }
  const ca = normalizeMessage(a);
  const cb = normalizeMessage(b);
  if (ca && cb) return areCanonicalMessagesEqual(ca, cb);
  return JSON.stringify(a.content ?? null) === JSON.stringify(b.content ?? null);
};

export function plainText(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) {
    const parts = v.map(plainText).filter(Boolean);
    if (parts.length) return parts.join("\n");
    return JSON.stringify(v);
  }
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.text === "string") return o.text;
    if (typeof o.content === "string") return o.content;
    if (Array.isArray(o.parts) || Array.isArray(o.content)) {
      const inner = plainText(o.parts ?? o.content);
      if (inner) return inner;
    }
    return JSON.stringify(v);
  }
  return String(v);
}

/** finish_reasons 在线上是 JSON 编码的字符串（"[\"length\"]"），
 *  但也有后端直接给裸串的情况 —— 两都要认。 */
export function finishReasonsOf(attrs: Record<string, string> | undefined): string[] {
  const raw = attrs?.["gen_ai.response.finish_reasons"];
  if (!raw) return [];
  const parsed = parseJsonAttr<unknown>(raw);
  if (Array.isArray(parsed)) return parsed.map(String);
  if (typeof parsed === "string") return [parsed];
  return [raw];
}

/**
 * 首 token 等待（TTFT），毫秒。
 *
 * sp.generation.completion_start_time 是 RFC3339 字符串 —— Number() 会算出
 * NaN 再渲染成「首 token 等待 NaNms」。必须 Date.parse 后与 span 起点相减；
 * 缺失、非法、负值（时钟偏移）都如实返回 null。
 */
export function ttftMs(
  span: { start_time: string },
  attrs: Record<string, string> | undefined,
): number | null {
  const raw = attrs?.["sp.generation.completion_start_time"];
  if (!raw) return null;
  const t1 = Date.parse(raw);
  const t0 = Date.parse(span.start_time);
  if (!Number.isFinite(t1) || !Number.isFinite(t0)) return null;
  const d = t1 - t0;
  return d >= 0 ? d : null;
}

export type Completion = {
  /** 这轮模型说出的文本；null = 没说话（只发起工具调用 / 或带着错误停下） */
  text: string | null;
  /** completion 里的 tool_calls（可能没有对应的 tool span —— 也得显示出来） */
  calls: Array<{ id?: string; name?: string; arguments?: unknown }>;
  /** sp.output 里躺着 {"error":{…}} —— 模型带着错误停下 */
  err: boolean;
};

export function completionOf(d: SpanDetail | undefined): Completion {
  if (!d) return { text: null, calls: [], err: false };
  const a = d.attributes ?? {};
  const genErr = parseJsonAttr<{ error?: { type?: string; message?: string } }>(
    a["sp.output"],
  )?.error;

  const out = eventContent(d, "gen_ai.content.completion")?.[0];
  if (out !== undefined) {
    const calls = (out?.tool_calls ?? []) as Array<{ id?: string; name?: string; arguments?: unknown }>;
    const isMsg =
      out != null &&
      typeof out === "object" &&
      ("content" in out || "tool_calls" in out);
    let text = plainText(isMsg ? out.content : out) || null;
    if (genErr && !text) {
      text = genErr.message
        ? genErr.type && genErr.type !== "unknown"
          ? `${genErr.type}: ${genErr.message}`
          : genErr.message
        : null;
    }
    if (text || calls.length > 0 || genErr) {
      return { text, calls, err: Boolean(genErr) };
    }
  }

  const normalized = normalizeSpanPayload(d, d);
  const calls = normalized.toolCalls.map((tc) => ({
    ...(tc.id ? { id: tc.id } : {}),
    name: tc.name,
    arguments: tc.arguments,
  }));
  const textParts = normalized.outputMessages.flatMap((m) =>
    m.parts.filter((p): p is { type: "text"; text: string } => p.type === "text" && p.text.trim().length > 0),
  );
  let text = textParts.length > 0 ? textParts.map((p) => p.text).join("\n\n") : null;
  if (genErr && !text) {
    text = genErr.message
      ? genErr.type && genErr.type !== "unknown"
        ? `${genErr.type}: ${genErr.message}`
        : genErr.message
      : null;
  } else if (!text && d.status_code === "ERROR" && normalized.errorText) {
    text = normalized.errorText;
  }
  return {
    text,
    calls,
    err: Boolean(genErr || (d.status_code === "ERROR" && normalized.errorText)),
  };
}

export type Round<T extends SpanSummary = SpanSummary> = {
  /** 1-based 轮次号（在本次输入的 span 集合内） */
  index: number;
  gen: T;
  /** 归属到本轮的 tool / retriever / guardrail / 推理 event，按时间排序 */
  acts: T[];
  /** 本轮有 act 是靠时间就近猜进来的 —— UI 必须说出来 */
  inferred: boolean;
};

export function deriveRounds<T extends SpanSummary>(
  spans: T[],
  details: Map<string, SpanDetail>,
): Array<Round<T>> | null {
  const typeOf = (s: T) => effectiveSpanType(s, details.get(s.span_id));
  const gens = spans
    .filter((s) => typeOf(s) === "generation")
    .sort((a, b) => Date.parse(a.start_time) - Date.parse(b.start_time));
  const acts = spans.filter((s) => {
    const t = typeOf(s);
    return t !== "generation" && t !== "agent" && (NARRATIVE.has(t) || isThought(s));
  });
  if (!gens.length) return null;

  const rows = gens.map((gen, i) => ({
    index: i + 1,
    gen,
    acts: [] as T[],
    inferred: false,
  }));
  const genIndex = new Map(gens.map((g, i) => [g.span_id, i]));
  const genToolCallIds = rows.map((r) => {
    const detail = details.get(r.gen.span_id);
    const normalized = normalizeSpanPayload(r.gen, detail);
    const ids = new Set<string>();
    for (const tc of normalized.toolCalls) {
      if (tc.id) ids.add(tc.id);
    }
    const inlineEvents = "events" in r.gen && Array.isArray(r.gen.events) ? r.gen.events : undefined;
    const legacyCalls =
      eventContent(detail ?? (inlineEvents ? { events: inlineEvents } : undefined), "gen_ai.content.completion")?.[0]?.tool_calls ?? [];
    for (const c of legacyCalls as Array<{ id?: string }>) {
      if (c?.id) ids.add(c.id);
    }
    return ids;
  });

  for (const act of acts) {
    let idx = act.parent_span_id != null ? genIndex.get(act.parent_span_id) ?? -1 : -1;

    if (idx < 0) {
      const actDetail = details.get(act.span_id);
      const callId = normalizeSpanPayload(act, actDetail).toolCallId;
      if (callId) {
        idx = genToolCallIds.findIndex((ids) => ids.has(callId));
      }
    }

    if (idx < 0) {
      const t = Date.parse(act.start_time);
      if (act.parent_span_id) {
        for (let i = 0; i < rows.length; i++) {
          const g = rows[i]!.gen;
          if (g.parent_span_id === act.parent_span_id && Date.parse(g.start_time) <= t) {
            idx = i;
          }
        }
      }
      if (idx < 0) {
        let bestCausal = -1;
        let bestCausalGap = Infinity;
        rows.forEach((r, i) => {
          const gStart = Date.parse(r.gen.start_time);
          if (gStart <= t) {
            const gap = t - gStart;
            if (gap <= bestCausalGap) {
              bestCausalGap = gap;
              bestCausal = i;
            }
          }
        });
        if (bestCausal >= 0) {
          idx = bestCausal;
        } else {
          let best = 0;
          let bestGap = Infinity;
          rows.forEach((r, i) => {
            const gap = Math.abs(Date.parse(r.gen.start_time) - t);
            if (gap <= bestGap) {
              bestGap = gap;
              best = i;
            }
          });
          idx = best;
        }
      }
      rows[idx]!.inferred = true;
    }
    rows[idx]!.acts.push(act);
  }

  for (const r of rows) {
    r.acts.sort((a, b) => Date.parse(a.start_time) - Date.parse(b.start_time));
  }
  return rows;
}

/* --------------------------------------------------------------------------
   turn 树:task 工具派生的子 agent 复用父 trace,子 turn 根(agent 类型)
   的 parent_span_id 指向那次 task span —— 一个 trace 里有多棵 turn。
   不拆开的话,整条 trace 的 generation 按时间统一编号,子 turn 的轮次
   混进父会话的轮次流里,谁是谁的从编号上看不出来。
   -------------------------------------------------------------------------- */

export type ChildTurn<T extends SpanSummary = SpanSummary> = {
  /** 子 turn 的根 agent span(name 与父 turn 相同,如 opencode.turn) */
  root: T;
  /** 派遣它的 task 工具 span —— root.parent_span_id 指向它 */
  dispatch: T;
  /** 这棵子树的全部 span(含 root;更深的孙 turn 子树归孙自己的组) */
  spans: T[];
  /** 整棵后代树的 span_id 集合(含 root 与孙 turn 子树)—— spans 只到本
      turn 直属,选中是否落在树内的揭示判定要覆盖全部后代(深链进孙 turn
      里的 span 也要能自动展开) */
  subtreeIds: Set<string>;
  /** 子树内的轮次,1-based 独立编号 */
  rounds: Array<Round<T>> | null;
};

export type TurnSplit<T extends SpanSummary = SpanSummary> = {
  /** 顶层 turn 根(祖先链上没有其它 agent),按时间序;没有 agent 时为 [] */
  top: T[];
  /** 顶层 turn 的 span 池(含根,扣掉各子 turn 子树)—— 顶层轮次的输入 */
  topSpans: T[];
  /** dispatch task span_id → 子 turn;孙 turn 也在同一张表里(挂子的 task 行下) */
  children: Map<string, ChildTurn<T>>;
};

/**
 * 按「最近的 agent 祖先」把一个 trace 的 span 拆成 turn 树。
 *
 * 归属规则与渲染层级一一对应:从任意 span 沿 parent 链向上,遇到的第一
 * 个 agent span 就是它所属的 turn;agent 根归自己。parent 链断在集合外
 * (旧数据的子 turn 是独立 trace,或采集缺口)时按顶层处理 —— 渲染结果
 * 与拆分前的平铺一致。
 *
 * ADAPT: SDKs without an `agent` root still render (flat generations). Nested
 * child-agent / task dispatch is OpenCode-oriented — revisit when LangChain
 * multi-agent graphs need the same Trace nesting.
 */
export function splitTurns<T extends SpanSummary>(
  spans: T[],
  details: Map<string, SpanDetail>,
): TurnSplit<T> {
  const byId = new Map(spans.map((s) => [s.span_id, s]));
  const typeOf = (s: T) => effectiveSpanType(s, details.get(s.span_id));
  const agents = spans
    .filter((s) => typeOf(s) === "agent")
    .sort((a, b) => Date.parse(a.start_time) - Date.parse(b.start_time));
  if (!agents.length) return { top: [], topSpans: [...spans], children: new Map() };

  const agentAncestor = (s: T): T | null => {
    const seen = new Set<string>([s.span_id]);
    let cur = s.parent_span_id ? byId.get(s.parent_span_id) : undefined;
    while (cur && !seen.has(cur.span_id)) {
      if (typeOf(cur) === "agent") return cur;
      seen.add(cur.span_id);
      cur = cur.parent_span_id ? byId.get(cur.parent_span_id) : undefined;
    }
    return null;
  };

  const top: T[] = [];
  const childList: Array<{ root: T; dispatch: T }> = [];
  for (const a of agents) {
    const dispatch = a.parent_span_id ? byId.get(a.parent_span_id) : undefined;
    if (dispatch && typeOf(dispatch) !== "agent" && agentAncestor(a)) {
      if (childList.some((c) => c.dispatch.span_id === dispatch.span_id)) {
        top.push(a);
      } else {
        childList.push({ root: a, dispatch });
      }
    } else {
      top.push(a);
    }
  }

  const own = new Map<string, T[]>(agents.map((a) => [a.span_id, [a]]));
  for (const s of spans) {
    if (typeOf(s) === "agent") continue;
    const owner = agentAncestor(s) ?? top[0] ?? agents[0]!;
    own.get(owner.span_id)!.push(s);
  }

  const children = new Map<string, ChildTurn<T>>();
  const kids = childrenByParent(spans);
  for (const { root, dispatch } of childList) {
    const sub = own.get(root.span_id) ?? [root];
    children.set(dispatch.span_id, {
      root,
      dispatch,
      spans: sub,
      // 含孙 turn 子树的全后代集合;spans 按 turn 分组时会扣掉孙的
      subtreeIds: new Set([
        root.span_id,
        ...descendantsOf(root.span_id, kids).map((d) => d.span_id),
      ]),
      rounds: deriveRounds(sub, details),
    });
  }
  return {
    top,
    topSpans: top.flatMap((a) => own.get(a.span_id) ?? []),
    children,
  };
}

/**
 * 命中集合是否落进这棵 turn 树里(含孙 turn 一层层往下)。
 *
 * nav 的会话内搜索若只遍历顶层轮次,只命中子 turn 内容的查询会假报
 * 「没有匹配」—— 行可见性必须沿 dispatch → childTurn 的链往下看。
 * 孙 turn 的 dispatch span 就在本 turn 的 spans 里,沿它找到子表里的
 * 下一层递归判定。
 */
export function turnTreeHasHit(
  turn: ChildTurn,
  childTurns: Map<string, ChildTurn>,
  hits: ReadonlySet<string>,
): boolean {
  return turn.spans.some((s) => {
    if (hits.has(s.span_id)) return true;
    const sub = childTurns.get(s.span_id);
    return sub != null && turnTreeHasHit(sub, childTurns, hits);
  });
}

/**
 * 识别子 agent 会话：同一条 trace 里盖了多个 session_id 时，拥有根 span
 * （parent 链到顶）的 session 是主会话，其余视为它派遣的子 agent 会话
 * （opencode 的 task 工具会给子 turn 另开一个 session id）。返回
 * Map<子 sessionId, 主 sessionId>，拍平到主会话、不成链。
 *
 * 判定不出主从就整条 trace 跳过：根 span 落在扫描窗口外、或多个 session
 * 各自有根（两个独立会话共用一条 trace），宁可不折，不猜。
 */
export function childSessionsByTrace(
  obs: SpanSummary[],
): Map<string, string> {
  const byTrace = new Map<string, SpanSummary[]>();
  for (const o of obs) {
    const list = byTrace.get(o.trace_id);
    if (list) list.push(o);
    else byTrace.set(o.trace_id, [o]);
  }

  const childOf = new Map<string, string>();
  for (const spans of byTrace.values()) {
    const sessionIds = new Set<string>();
    for (const s of spans) if (s.session_id) sessionIds.add(s.session_id);
    if (sessionIds.size < 2) continue;

    // 根 = 无 parent，或 parent 不在本 trace 已知 span 集合里（窗口边缘
    // 截断的断点也算进来：是真根就正常工作，不是真根只会造成「多个
    // session 有根」而放弃这条 trace，不会折错）
    const ids = new Set(spans.map((s) => s.span_id));
    const rootOwners = new Set<string>();
    for (const s of spans) {
      if (!s.session_id) continue;
      if (!s.parent_span_id || !ids.has(s.parent_span_id)) {
        rootOwners.add(s.session_id);
      }
    }
    if (rootOwners.size !== 1) continue;
    const main = [...rootOwners][0];
    for (const sid of sessionIds) {
      if (sid !== main) childOf.set(sid, main);
    }
  }
  return childOf;
}

/**
 * 把子 agent 会话折进主会话行：列表口径里一个「会话」= 一次完整任务，
 * 含它派遣的子 agent。
 *
 * 合并规则：计数类（steps/errors/tokens/cost）相加，end_time 取更晚，
 * models/user_ids 取并集，被折的子 id 记进 folded_ids。主行不在 items 里
 * （翻页拆开、筛选滤掉）时子行原样保留 —— 折叠是为了好读，不能藏数据。
 *
 * 幂等：对已经折过的行再折一次不会产生重复计数（folded_ids 里已有的
 * 子行只去重、不再合并）。翻页追加时对合并后的全量列表重折就靠这一点。
 */
export function foldChildSessions(
  items: SessionSummary[],
  childOf: Map<string, string>,
): SessionSummary[] {
  if (!childOf.size) return items;
  const byId = new Map(items.map((s) => [s.session_id, s]));
  // childOf 是按 trace 分别判定的，跨 trace 可能连成链（孙→子、子→父）。
  // 直接折进 immediate parent 的话：子行自己也要被折走，孙已并入子的计数
  // 会随子行一起被 filter 丢弃。所以沿链解析到「最终仍留在列表里的最高
  // 祖先」—— 链上中间的祖先若在列表里，它们自己也会折进同一根，计数
  // 最终都汇聚到根行。数据可能有环：成环判定不出根，宁可不折
  const foldTarget = (sid: string): string | undefined => {
    const seen = new Set<string>([sid]);
    let target: string | undefined;
    let cur = childOf.get(sid);
    while (cur) {
      if (seen.has(cur)) return undefined;
      seen.add(cur);
      if (byId.has(cur)) target = cur;
      cur = childOf.get(cur);
    }
    return target;
  };
  const acc = new Map<string, SessionSummary>();
  const folded = new Set<string>();
  for (const s of items) {
    const pid = foldTarget(s.session_id);
    const parent = pid ? byId.get(pid) : undefined;
    if (!pid || !parent) continue;
    folded.add(s.session_id);
    const base = acc.get(pid) ?? { ...parent };
    if (base.folded_ids?.includes(s.session_id)) {
      acc.set(pid, base); // 翻页重折：已合并过，只是把重复行丢掉
      continue;
    }
    const traceIds =
      base.trace_ids || s.trace_ids
        ? [...new Set([...(base.trace_ids ?? []), ...(s.trace_ids ?? [])])]
        : undefined;
    acc.set(pid, {
      ...base,
      end_time:
        base.end_time && s.end_time
          ? Date.parse(s.end_time) > Date.parse(base.end_time)
            ? s.end_time
            : base.end_time
          : (base.end_time ?? s.end_time),
      span_count: base.span_count + s.span_count,
      error_count: base.error_count + s.error_count,
      // null = 没采到；与 aggregateSessions 的 ?? 0 同口径，按已知部分相加
      total_tokens: (base.total_tokens ?? 0) + (s.total_tokens ?? 0),
      total_cost: (base.total_cost ?? 0) + (s.total_cost ?? 0),
      user_ids: [...new Set([...base.user_ids, ...s.user_ids])],
      models: [...new Set([...base.models, ...s.models])],
      trace_ids: traceIds,
      // 客户端聚合路径才有 trace_ids：并集比主会话原值大时按并集回填，
      // 否则列表少报。服务端路径没有 trace_ids，保持主会话值（本来就
      // 共享同一条 trace，相加会虚高）
      trace_count: traceIds ? traceIds.length : base.trace_count,
      folded_ids: [...(base.folded_ids ?? []), s.session_id],
    });
  }
  if (!folded.size) return items;
  return items
    .filter((s) => !folded.has(s.session_id))
    .map((s) => acc.get(s.session_id) ?? s);
}

/**
 * prompt 增量：与上一轮 generation 的 messages 做最长公共前缀比对（裁决 D5）。
 * gen_ai.content.prompt 每轮都携带完整历史，不去重的话同一条 user message
 * 会出现 8 遍。返回公共前缀长度与新增尾部。
 */
export function promptDelta(
  prev: Msg[] | null,
  msgs: Msg[],
): { common: number; added: Msg[] } {
  if (!prev || prev.length === 0 || msgs.length === 0) {
    return { common: 0, added: msgs };
  }
  let common = 0;
  while (
    common < msgs.length &&
    common < prev.length &&
    sameMsg(msgs[common], prev[common])
  ) {
    common++;
  }
  if (common > 0) {
    return { common, added: msgs.slice(common) };
  }

  // Tail-anchor overlap fallback when a leading system/timestamp message mutates
  const isSys = (m: Msg) => m.role === "system" || m.role === "developer";
  const curEntries = msgs
    .map((m, idx) => ({ idx, msg: m, canonical: normalizeMessage(m) }))
    .filter((x) => !isSys(x.msg) && x.canonical !== null);
  const prevCanonical = prev
    .filter((m) => !isSys(m))
    .map((m) => normalizeMessage(m))
    .filter((c): c is NonNullable<typeof c> => c !== null);

  if (curEntries.length > 0 && prevCanonical.length > 0) {
    const delta = computePromptDelta(
      curEntries.map((x) => x.canonical!),
      [],
      prevCanonical,
      [],
    );
    if (delta.priorHistoryCount > 0 && delta.priorHistoryCount <= curEntries.length) {
      const lastMatchedIdx = curEntries[delta.priorHistoryCount - 1]!.idx;
      return {
        common: lastMatchedIdx + 1,
        added: msgs.slice(lastMatchedIdx + 1),
      };
    }
  }

  return { common: 0, added: msgs };
}

export type RetryGroup = {
  name: string;
  spans: SpanSummary[];
  failures: number;
  /** 最后一次是否成功 */
  recovered: boolean;
  /** 只用 type|name 算的是弱结论；拿到 sp.input 后升级为强结论 */
  confidence: "weak" | "strong";
};

/**
 * 同一父级下、指纹相同且前序失败过的相邻调用，判为重试。
 *
 * 只有 summary 时指纹是 `type|name`（弱）；拿到 attributes 后并入
 * `sp.input`，同名不同参就不会被误判成重试（强）。
 */
export function detectRetries(
  spans: Array<SpanSummary | SpanDetail>,
): RetryGroup[] {
  const kids = childrenByParent(spans);
  const out: RetryGroup[] = [];

  const fingerprint = (s: SpanSummary | SpanDetail) => {
    const attrs = (s as SpanDetail).attributes;
    const toolName = attrs?.["gen_ai.tool.name"] ?? s.name;
    const input = attrs?.["sp.input"] ?? "";
    return `${s.span_type}|${toolName}|${input}`;
  };
  const hasAttributes = spans.some((s) => (s as SpanDetail).attributes != null);

  for (const siblings of kids.values()) {
    const groups = new Map<string, typeof siblings>();
    for (const s of siblings) {
      const f = fingerprint(s);
      const list = groups.get(f);
      if (list) list.push(s);
      else groups.set(f, [s]);
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const failures = group.filter((s) => s.status_code === "ERROR").length;
      // 末次之前必须失败过，否则只是同一个工具被正常调用了多次
      if (!group.slice(0, -1).some((s) => s.status_code === "ERROR")) continue;
      const attrs = (group[0] as SpanDetail).attributes;
      out.push({
        name: attrs?.["gen_ai.tool.name"] ?? group[0].name,
        spans: group,
        failures,
        recovered: group[group.length - 1].status_code !== "ERROR",
        confidence: hasAttributes ? "strong" : "weak",
      });
    }
  }
  return out;
}

/**
 * 同一个父节点下，兄弟之间的空闲间隙。
 *
 * 必须按「父节点分组」算，不能把整个 trace 的 span 拉平了扫 ——
 * agent 根 span 通常从头覆盖到尾，拉平后它把所有裂缝都填上了，
 * 结果恒为空。（这个函数写好后一直没被渲染，大概率就是因为这个：
 * 它在真实的单根结构上永远返回 []，看不出有什么用。）
 *
 * 语义：父 span 的时间里，没有任何子 span 在做事的那几段。
 * 在排障语境下它回答「是模型慢还是在等外部」；在 eval 语境下它回答
 * 「这次执行有没有没被埋点的部分」—— 有的话，这条 session 转成评估
 * 用例时那部分依赖无法回放。
 */
export function idleGaps<T extends SpanSummary>(
  timed: Array<WithTiming<T>>,
  minMs = 200,
  minRatio = 0.02,
): Array<{ afterSpanId: string; startMs: number; durationMs: number }> {
  if (timed.length < 2) return [];
  const total = Math.max(...timed.map((s) => s.endMs));
  const threshold = Math.max(minMs, total * minRatio);
  const byId = new Map(timed.map((s) => [s.span_id, s]));

  // 按父节点分组：同一个父下的兄弟才互相构成「间隙」
  const groups = new Map<string, Array<WithTiming<T>>>();
  for (const s of timed) {
    const key = s.parent_span_id && byId.has(s.parent_span_id) ? s.parent_span_id : "";
    const list = groups.get(key);
    if (list) list.push(s);
    else groups.set(key, [s]);
  }

  const gaps: Array<{ afterSpanId: string; startMs: number; durationMs: number }> = [];
  for (const [parentId, siblings] of groups) {
    if (siblings.length < 2) continue;
    const ordered = [...siblings].sort((a, b) => a.startMs - b.startMs);
    // 父节点存在时，用父的区间作为边界，首尾的空闲也算
    const parent = parentId ? byId.get(parentId) : undefined;
    let reach = parent ? parent.startMs : ordered[0].endMs;
    const startIdx = parent ? 0 : 1;

    for (let i = startIdx; i < ordered.length; i++) {
      const cur = ordered[i];
      if (cur.startMs - reach > threshold) {
        gaps.push({
          afterSpanId: i > 0 ? ordered[i - 1].span_id : (parent?.span_id ?? cur.span_id),
          startMs: reach,
          durationMs: cur.startMs - reach,
        });
      }
      reach = Math.max(reach, cur.endMs);
    }
    // 最后一个兄弟结束到父结束之间的尾部空闲
    if (parent && parent.endMs - reach > threshold) {
      gaps.push({
        afterSpanId: ordered[ordered.length - 1].span_id,
        startMs: reach,
        durationMs: parent.endMs - reach,
      });
    }
  }
  return gaps.sort((a, b) => a.startMs - b.startMs);
}

/** 按自身耗时排序取前 N —— "哪一步慢"的直接答案。 */
export function slowest<T extends SpanSummary>(
  timed: Array<WithTiming<T>>,
  n = 3,
): Array<WithTiming<T>> {
  return [...timed].sort((a, b) => b.selfMs - a.selfMs).slice(0, n);
}

/**
 * 默认展开策略：深度 ≤ 2 的节点，加上从根到每个原发错误的完整路径。
 * 返回应当【折叠】的 span_id 集合。
 */
export function defaultCollapsed<T extends SpanSummary>(spans: T[]): Set<string> {
  const byId = new Map(spans.map((s) => [s.span_id, s]));
  const kids = childrenByParent(spans);
  const errors = classifyErrors(spans);

  const keepOpen = new Set<string>();
  for (const s of spans) {
    if (errors.get(s.span_id) !== "primary") continue;
    // 数据可能有环：沿父链上溯到见过的节点就停，否则自父 span 死循环
    const seen = new Set<string>();
    let cur: T | undefined = s;
    while (cur && !seen.has(cur.span_id)) {
      seen.add(cur.span_id);
      keepOpen.add(cur.span_id);
      cur = cur.parent_span_id ? byId.get(cur.parent_span_id) : undefined;
    }
  }

  const depthOf = (s: T): number => {
    let d = 0;
    // 数据可能有环，同上
    const seen = new Set<string>([s.span_id]);
    let cur: T | undefined = s;
    while (cur?.parent_span_id && !seen.has(cur.parent_span_id)) {
      seen.add(cur.parent_span_id);
      d++;
      cur = byId.get(cur.parent_span_id);
    }
    return d;
  };

  const collapsed = new Set<string>();
  for (const s of spans) {
    const hasKids = (kids.get(s.span_id) ?? []).length > 0;
    if (hasKids && depthOf(s) >= 2 && !keepOpen.has(s.span_id)) collapsed.add(s.span_id);
  }
  return collapsed;
}

/** 推理记录里被原样引用的成段文本（``` 围栏块）。
 *
 *  agent 在推理中引用要「原样输出」的报告时，正文躺在围栏块里，
 *  块外是元叙述（「我现在需要原样输出…」「用中文输出…」）。把元叙述
 *  当结论展示，用户看到的是 agent 的自言自语而不是结论。取最长的
 *  一块；没有围栏块就原样返回（宁可保留原文也不静默丢内容）。 */
export function largestFencedBlock(text: string): string {
  const re = /```[^\n]*\n([\s\S]*?)```/g;
  let best: string | null = null;
  for (const m of text.matchAll(re)) {
    const inner = (m[1] ?? "").trim();
    if (inner && inner.length > (best?.length ?? 0)) best = inner;
  }
  return best ?? text;
}
