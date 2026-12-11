/**
 * 把一条 session 导出成评估用例草稿。
 *
 * **这不是 trace export。** `POST /v1/llm/trace-exports` 在 openapi 里不存在，
 * LLM agent 的回放执行侧也还是设计稿。所以这里产出的是一份人能拿走、自己接
 * Promptfoo 的 JSON —— 没有 digest、不可复现、不构成不可变导出。
 * 界面上必须把这件事说清楚，否则就是又一个假装建成了什么的按钮。
 *
 * 刻意不做断言生成。`docs/eval-framework-integration.md` 明写 Softprobe 不定义
 * assertion / evaluator / metric / test-case schema —— 自动写断言就是在做
 * evaluator。这里只导出**观察到的事实**（调了哪些工具、参数是什么、最终输出
 * 是什么），断言由使用者按这些事实自己写。
 */

import type { SpanDetail, SpanSummary, SessionDetail } from "./api";
import { plainText, splitTurns } from "./derive";

export type CaseDraft = {
  /** 明确标记这不是正式导出，避免下游误当成可复现的 case bundle */
  kind: "case_draft";
  disclaimer: string;
  session_id: string;
  captured_at: string;
  /** 初始输入：第一轮 prompt 里的 system + user */
  stimulus: { system?: string; user?: string };
  /** 工具磁带：回放时用来替代真实依赖 */
  tape: Array<{
    span_id: string;
    name: string;
    input?: unknown;
    output?: unknown;
    status?: string | null;
    duration_ms: number;
  }>;
  /** 观察到的事实 —— 使用者据此写断言，我们不替他写 */
  observed: {
    final_output?: string;
    tools_called: string[];
    error_count: number;
    retried: string[];
    total_tokens?: number | null;
    total_cost?: number | null;
    /** 有未观测时间就说明依赖没录全，回放会失配 */
    unobserved_ms: number;
  };
};

const parse = (v: unknown) => {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
};

function firstPrompt(details: Map<string, SpanDetail>, ordered: SpanSummary[]) {
  for (const s of ordered) {
    if (s.span_type !== "generation") continue;
    const ev = details.get(s.span_id)?.events?.find((e) => e.name === "gen_ai.content.prompt");
    const raw = ev?.attributes?.content;
    if (typeof raw !== "string") continue;
    try {
      const msgs = JSON.parse(raw) as Array<{ role?: string; content?: unknown }>;
      return {
        system: msgs.find((m) => m.role === "system")?.content as string | undefined,
        user: msgs.find((m) => m.role === "user")?.content as string | undefined,
      };
    } catch {
      /* 内容不是消息数组就跳过 */
    }
  }
  return {};
}

/**
 * 用户消息事件 span（opencode message.user）的 sp.input：
 * {role:"user", parts:[{type:"text", text}]}。gen_ai.content.prompt 事件
 * 在 opencode SDK 里根本不上报 —— 真实数据的 stimulus 只能从这儿来。
 */
function firstUserEvent(details: Map<string, SpanDetail>, ordered: SpanSummary[]) {
  for (const s of ordered) {
    if (s.span_type !== "event" || !/(^|\.)user$/.test(s.name)) continue;
    const msg = parse(details.get(s.span_id)?.attributes?.["sp.input"]) as
      | { parts?: Array<{ type?: string; text?: string }> }
      | undefined;
    const text = (msg?.parts ?? [])
      .filter((p) => p?.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join("\n");
    if (text.trim()) return { user: text };
  }
  return {};
}

function lastCompletion(
  details: Map<string, SpanDetail>,
  ordered: SpanSummary[],
  /** 主会话(顶层 turn)的 span 集合 —— 子 turn 的答复不能当成父会话最终输出 */
  mainIds: Set<string>,
) {
  for (let i = ordered.length - 1; i >= 0; i--) {
    const s = ordered[i];
    if (s.span_type !== "generation") continue;
    if (!mainIds.has(s.span_id)) continue;
    const ev = details.get(s.span_id)?.events?.find((e) => e.name === "gen_ai.content.completion");
    const raw = ev?.attributes?.content;
    if (typeof raw !== "string") continue;
    try {
      const arr = JSON.parse(raw) as unknown[];
      const first = arr[0];
      // 与 derive.completionOf 同款兼容:OpenAI 风格 {content, tool_calls}
      // 与 OpenCode 风格 {text}(真实生产数据就是后者);content 为 null 的
      // 工具调用轮没有正文,plainText 给出空串自然跳过
      const isMsg =
        first != null &&
        typeof first === "object" &&
        ("content" in first || "tool_calls" in first);
      const c = plainText(isMsg ? (first as { content?: unknown }).content : first);
      if (c.trim()) return c;
    } catch {
      /* 同上 */
    }
  }
  return undefined;
}

export function buildCaseDraft(input: {
  session: SessionDetail;
  spans: SpanSummary[];
  details: Map<string, SpanDetail>;
  retries: Array<{ name: string }>;
  unobservedMs: number;
  now: string;
}): CaseDraft {
  const { session, spans, details, retries, unobservedMs, now } = input;
  const ordered = [...spans].sort(
    (a, b) => Date.parse(a.start_time) - Date.parse(b.start_time),
  );

  const stimulus = firstPrompt(details, ordered);
  if (!stimulus.user) Object.assign(stimulus, firstUserEvent(details, ordered));

  // final_output 只扫主会话(顶层 turn 池)的 completion:按时间扫全部
  // generation 时,父会话末轮没有 completion 会把子 turn 的答复当成父会话
  // 最终输出。splitTurns 在无 agent 时把所有 span 算顶层 —— 与旧口径一致
  const mainIds = new Set(
    splitTurns(ordered, details).topSpans.map((s) => s.span_id),
  );

  const tools = ordered.filter((s) => s.span_type === "tool");
  const tape = tools.map((s) => {
    const a = details.get(s.span_id)?.attributes ?? {};
    return {
      span_id: s.span_id,
      name: a["gen_ai.tool.name"] ?? s.name.replace(/^tool\./, ""),
      input: parse(a["sp.input"]),
      output: parse(a["sp.output"]),
      status: s.status_code,
      duration_ms: s.end_time ? Date.parse(s.end_time) - Date.parse(s.start_time) : 0,
    };
  });

  return {
    kind: "case_draft",
    disclaimer:
      "Draft only — not an immutable trace export. No content digest, not guaranteed reproducible. " +
      "The replay execution side for LLM agents does not exist yet.",
    session_id: session.session_id,
    captured_at: now,
    stimulus,
    tape,
    observed: {
      final_output: lastCompletion(details, ordered, mainIds),
      tools_called: [...new Set(tape.map((x) => x.name))],
      error_count: spans.filter((s) => s.status_code === "ERROR").length,
      retried: [...new Set(retries.map((r) => r.name))],
      total_tokens: session.total_tokens,
      total_cost: session.total_cost,
      unobserved_ms: Math.round(unobservedMs),
    },
  };
}
