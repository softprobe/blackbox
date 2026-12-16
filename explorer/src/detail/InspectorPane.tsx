/**
 * v6.2 右栏：选中 span 的证据。
 *
 * kv 网格（状态用「未报错」而非 Resolved —— 没有 error 只代表没报错，
 * 不代表答对）→ 这一轮新增的证据（prompt 增量，最长公共前缀之外的尾部）
 * → 本轮输出（推理斜体弱色 + assistant 正文）→ 判定 → 原始 JSON（折叠）。
 */

import { useState } from "react";

import type {
  ExplorerConfig,
  SpanDetail,
  SpanSummary,
  Score,
} from "../api";
import {
  completionOf,
  errorText,
  eventContent,
  extractError,
  finishReasonsOf,
  parseJsonAttr,
  plainText,
  promptDelta,
  ttftMs,
  type Msg,
  type Round,
} from "../derive";
import { AnnotateForm } from "../AnnotateForm";
import { useT } from "../i18n";
import { Md } from "../Md";
import {
  effectiveSpanType,
  formatCanonicalMessage,
  formatCanonicalPart,
  formatHttpSpanDisplayTitle,
  formatStructuredValue,
  normalizeSpanPayload,
  type PromptDeltaResult,
} from "../spanSemantics";
import { durOf, fmtDur, fmtMs, pretty, ScoreButtons } from "./shared";

function formatScoreValue(s: Score): string {
  if (s.data_type === "boolean") return String(s.boolean_value);
  if (s.data_type === "numeric") return String(s.numeric_value);
  return s.string_value ?? "—";
}

/** Scores attached to the selected span — Spec 019 US1 requires the detail to list them. */
function SpanScores({ spanId, scores }: { spanId: string; scores: Score[] }) {
  const t = useT();
  const mine = scores.filter((s) => s.span_id === spanId);
  if (!mine.length) {
    return <p className="v62-dim annotate__msg">{t("ann.noScores")}</p>;
  }
  return (
    <ul className="annotate-scores">
      {mine.map((s) => (
        <li key={s.score_id} className="annotate-scores__row">
          <span className="mono">{s.name}</span>
          <span>{formatScoreValue(s)}</span>
          {s.source ? <span className="v62-dim">{s.source}</span> : null}
          {s.comment ? (
            <span className="annotate-scores__cmt" title={s.comment}>
              {s.comment}
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

const KV = ({ k, children }: { k: string; children: React.ReactNode }) => (
  <>
    <span className="k">{k}</span>
    <span className="v">{children}</span>
  </>
);

function roleLabel(m: Msg, t: ReturnType<typeof useT>): string {
  if (m.role === "tool") return t("v62.roleTool");
  if (m.role === "user") return t("v62.userK");
  return m.role ?? "—";
}

/** sp.input / sp.output 的友好展示：消息数组 → 逐条 role + 正文；
 *  {"text":"…"} / 纯文本 → markdown 正文；认不出的结构 → 原始 JSON。
 *  原则是让正文以可读形态出现，JSON 只留给真正的结构化数据 */
function PayloadView({ raw }: { raw: string }) {
  const t = useT();
  const parsed = parseJsonAttr<unknown>(raw);
  if (parsed == null) return <pre className="v62-rawjson">{pretty(raw, 1200)}</pre>;

  const arr = Array.isArray(parsed) ? parsed : null;
  const isMsg = (m: unknown): m is Msg =>
    m != null &&
    typeof m === "object" &&
    ("role" in m || "content" in m || "parts" in m);

  // 消息数组（agent 的 sp.input 就是 [{role:"user", parts:[…]}]）
  if (arr && arr.length > 0 && arr.every(isMsg)) {
    return (
      <>
        {arr.map((m, i) => (
          <div key={i} className="v62-imsg">
            <div className="ih">
              <span className="role">{roleLabel(m, t)}</span>
              {m.name ? <span className="mono">{m.name}</span> : null}
            </div>
            <div className={`ib${m.role === "tool" ? " mono" : ""}`}>
              <Md src={plainText(m.content ?? m)} />
            </div>
          </div>
        ))}
      </>
    );
  }

  // {"text":"…"} / {parts:[…]} / 纯文本 → 正文
  const text = plainText(parsed);
  const looksStructured =
    typeof parsed === "object" && text === JSON.stringify(parsed);
  if (text && !looksStructured) return <Md src={text} />;

  return <pre className="v62-rawjson">{pretty(raw, 1200)}</pre>;
}

export function InspectorPane({
  config,
  span,
  detail,
  round,
  prevPromptMsgs,
  promptDeltaResult,
  thoughts,
  sessionId,
  scores,
  onSavedScore,
  onClose,
  childTraced,
  childOfLabel,
}: {
  config: ExplorerConfig;
  span: SpanSummary;
  detail: SpanDetail;
  round: Round | null;
  prevPromptMsgs: Msg[] | null;
  promptDeltaResult?: PromptDeltaResult | null;
  thoughts: string[];
  sessionId: string;
  scores: Score[];
  onSavedScore: (s: Score) => void | Promise<void>;
  onClose: () => void;
  childTraced?: boolean;
  childOfLabel?: string | null;
}) {
  const t = useT();
  const [copied, setCopied] = useState<"idle" | "ok" | "fail">("idle");

  const a = detail.attributes ?? {};
  const effType = effectiveSpanType(span, detail);
  const normalized = normalizeSpanPayload(span, detail);
  const isGen = effType === "generation";
  const isTool = effType === "tool";
  const isRetriever = effType === "retriever";
  const reasons = finishReasonsOf(a);
  const truncated = isGen && reasons.includes("length");
  const maxTokens = a["gen_ai.request.max_tokens"] ?? null;

  const error = extractError(detail);
  const errTxt = error ? errorText(error, t) : null;

  const dur = durOf(span);
  const ttft = ttftMs(span, a);
  const available = parseJsonAttr<string[]>(a["sp.tool.available_names"]);
  const called = parseJsonAttr<string[]>(a["sp.tool.call_names"]);
  const idle = available && called ? available.filter((n) => !called.includes(n)) : null;
  const promptName = a["sp.prompt.name"] ?? a["sp.prompt.id"] ?? null;
  const promptVer = a["sp.prompt.version"] ?? null;
  const subagentType = isTool
    ? (parseJsonAttr<{ subagent_type?: string }>(a["sp.input"] ?? a["gen_ai.tool.call.arguments"])?.subagent_type ?? null)
    : null;

  const msgs = isGen ? eventContent(detail, "gen_ai.content.prompt") : null;
  const legacyDelta = msgs ? promptDelta(prevPromptMsgs, msgs) : null;
  const canonicalDelta = isGen ? (promptDeltaResult ?? normalized.promptDelta) : null;
  const deltaItems: Array<{ role: string; name?: string; body: string }> = legacyDelta
    ? legacyDelta.added.map((m) => ({
        role: m.role ?? "user",
        name: m.name,
        body: plainText(m.content),
      }))
    : canonicalDelta
      ? canonicalDelta.added.map((m) => ({
          role: m.role,
          name: m.name,
          body: formatCanonicalMessage(m),
        }))
      : [];
  const deltaCommonCount = legacyDelta
    ? legacyDelta.common
    : (canonicalDelta?.priorHistoryCount ?? 0);
  const systemInstructionsText =
    isGen && normalized.systemInstructions.length > 0
      ? normalized.systemInstructions.map(formatCanonicalPart).filter(Boolean).join("\n\n")
      : "";

  const completionText = isGen ? completionOf(detail).text : null;
  const mergedThoughts = isGen
    ? [
        ...thoughts,
        ...normalized.reasoningBlocks.filter((rb) => !thoughts.includes(rb)),
      ]
    : thoughts;
  const toolCallsText =
    isGen && normalized.toolCalls.length > 0
      ? normalized.toolCalls
          .map((tc) => formatCanonicalPart({ type: "tool_call", ...tc }))
          .join("\n\n")
      : "";

  const nonGenInputRaw = !isGen
    ? a["sp.input"] ??
      (normalized.toolInput != null
        ? formatStructuredValue(normalized.toolInput)
        : normalized.rawInput != null
          ? formatStructuredValue(normalized.rawInput)
          : "")
    : "";
  const nonGenOutputRaw = !isGen
    ? a["sp.output"] ??
      (isRetriever && normalized.retrievedDocuments.length > 0
        ? JSON.stringify(normalized.retrievedDocuments, null, 2)
        : normalized.toolOutput != null
          ? formatStructuredValue(normalized.toolOutput)
          : normalized.rawOutput != null
            ? formatStructuredValue(normalized.rawOutput)
            : "")
    : "";

  const modelLabel =
    span.model_name ?? a["gen_ai.response.model"] ?? a["gen_ai.request.model"] ?? "generation";
  const title = isGen && round
    ? `${childOfLabel ? `${childOfLabel} ` : ""}${t("v62.roundK", { n: round.index })} · ${modelLabel}`
    : isTool
      ? (normalized.toolName ?? span.name.replace(/^tool\./, ""))
      : effType === "ui_action"
        ? formatHttpSpanDisplayTitle(span, detail)
        : span.name;

  const copyLink = () => {
    const url = new URL(window.location.href);
    url.searchParams.set("session", sessionId);
    url.searchParams.set("span", span.span_id);
    const flash = (next: "ok" | "fail") => {
      setCopied(next);
      setTimeout(() => setCopied("idle"), 1200);
    };
    // 非安全上下文没有 clipboard,writeText 也可能 reject —— 如实显示失败,
    // 不能静默完了还显示「已复制」
    const clip = navigator.clipboard;
    if (!clip) {
      flash("fail");
      return;
    }
    clip.writeText(url.toString()).then(
      () => flash("ok"),
      () => flash("fail"),
    );
  };

  return (
    <div className="v62-insp">
      <div className="v62-insp__h">
        <div className="t1">
          {title}
          <button className="v62-insp__close" onClick={onClose} aria-label={t("v62.close")}>
            ×
          </button>
        </div>
        <div className="t2 mono">
          span {span.span_id.slice(0, 16)} ·{" "}
          <a className="v62-lk" onClick={copyLink}>
            {copied === "ok"
              ? t("common.copied")
              : copied === "fail"
                ? t("common.copyFailed")
                : t("v62.copyLink")}
          </a>
        </div>
      </div>

      <div className="v62-insp__b">
        {truncated ? (
          <div className="v62-note">
            {maxTokens
              ? t("v62.truncNote", { n: maxTokens })
              : t("v62.truncNoteNoN")}
          </div>
        ) : null}

        <div className="v62-kv">
          <KV k={t("v62.statusK")}>
            {errTxt ? (
              <span className="v62-errink">{errTxt.message}</span>
            ) : (
              t("v62.noErr")
            )}
          </KV>
          <KV k={t("v62.durK")}>
            <b>{dur != null ? fmtDur(dur) : "—"}</b>
            {ttft != null ? ` · ${t("v62.ttft", { t: fmtMs(ttft) })}` : ""}
          </KV>
          {/* in/out 缺失就是缺失 —— ?? 0 会把「没有记」伪造成「记了 0」；
              只有合计时就只显示合计 */}
          {span.input_tokens != null || span.output_tokens != null ? (
            <KV k={t("v62.tokensK")}>
              in {span.input_tokens != null ? span.input_tokens.toLocaleString() : "—"} / out{" "}
              <b>
                {span.output_tokens != null ? span.output_tokens.toLocaleString() : "—"}
                {truncated && maxTokens && span.output_tokens === Number(maxTokens)
                  ? t("v62.capHit")
                  : ""}
              </b>
            </KV>
          ) : span.total_tokens != null ? (
            <KV k={t("v62.tokensK")}>{span.total_tokens.toLocaleString()}</KV>
          ) : null}
          {span.total_cost != null ? (
            <KV k={t("v62.costK")}>${span.total_cost.toFixed(4)}</KV>
          ) : null}
          {isGen && (a["gen_ai.request.temperature"] || maxTokens) ? (
            <KV k={t("v62.paramsK")}>
              <span className="mono">
                {[
                  a["gen_ai.request.temperature"]
                    ? `temp ${a["gen_ai.request.temperature"]}`
                    : null,
                  maxTokens ? `max_tokens ${maxTokens}` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </KV>
          ) : null}
          {isGen && promptName ? (
            <KV k={t("v62.promptK")}>
              <span className="mono">
                {promptName}
                {promptVer ? ` · v${promptVer}` : ""}
              </span>
            </KV>
          ) : null}
          {isGen && available ? (
            <KV k={t("v62.toolsK")}>
              {/* call_names 缺失 ≠ 调了 0 个 —— 未知就写 — */}
              {t("v62.toolsVal", { c: called?.length ?? "—", a: available.length })}
              {idle && idle.length ? (
                <span className="v62-dim">
                  {" "}
                  {t("v62.toolsIdle", { names: idle.slice(0, 3).join("、") })}
                </span>
              ) : null}
            </KV>
          ) : null}
          {isTool ? (
            <KV k="call_id">
              <span className="mono">{normalized.toolCallId ?? "—"}</span>
            </KV>
          ) : null}
          {subagentType ? (
            <KV k={t("v62.subagentK")}>
              <span className="mono">@{subagentType}</span>
            </KV>
          ) : null}
        </div>

        {/* 既无返回(output)也无子 turn 数据时,这句才成立 —— 新数据里
            子 agent 的内部执行与返回都已采集,不能再一概而论 */}
        {subagentType && !a["sp.output"] && !childTraced ? (
          <div className="v62-note">{t("v62.subagentNoTraceNote")}</div>
        ) : null}

        {isTool && errTxt && error?.source !== "status-code" ? (
          <div className="v62-tout">
            <span className="v62-tout__cap">
              {error?.source === "exception-event" ? t("v62.errCap") : ""}
            </span>
            {errTxt.type ? `${errTxt.type}: ` : ""}
            {errTxt.message}
          </div>
        ) : null}

        {deltaItems.length > 0 || deltaCommonCount > 0 ? (
          <>
            <div className="v62-sect">{t("v62.evidence")}</div>
            {deltaItems.map((m, i) => (
              <div key={i} className="v62-imsg">
                <div className="ih">
                  <span className="role">{roleLabel({ role: m.role }, t)}</span>
                  {m.name ? <span className="mono">{m.name}</span> : null}
                </div>
                <div className={`ib${m.role === "tool" ? " mono" : ""}`}>
                  {pretty(m.body, 600)}
                </div>
              </div>
            ))}
            {deltaCommonCount > 0 ? (
              <div className="v62-dim v62-imsg__same">
                {t("v62.evidenceSame", { n: deltaCommonCount })}
              </div>
            ) : null}
          </>
        ) : null}

        {systemInstructionsText ? (
          <details className="v62-reason">
            <summary>{t("psd.systemInstructions")}</summary>
            <pre className="v62-rawjson">{pretty(systemInstructionsText, 2400)}</pre>
          </details>
        ) : null}

        {isGen && detail && (mergedThoughts.length > 0 || completionText || toolCallsText) ? (
          <>
            <div className="v62-sect">{t("v62.completion")}</div>
            <details className="v62-reason" open={Boolean(toolCallsText && !completionText)}>
              <summary>{t("v62.completionFull")}</summary>
              {mergedThoughts.map((txt, i) => (
                <div key={i} className="v62-imsg">
                  <div className="ih">
                    <span className="role">{t("v62.roleReasoning")}</span>
                  </div>
                  <div className="ib v62-imsg__reasoning">
                    <Md src={txt} />
                  </div>
                </div>
              ))}
              {completionText ? <Md src={completionText} /> : null}
              {toolCallsText ? <pre className="v62-rawjson">{toolCallsText}</pre> : null}
            </details>
          </>
        ) : null}

        {!isGen && detail && (nonGenInputRaw || nonGenOutputRaw) ? (
          <>
            {nonGenInputRaw ? (
              <>
                <div className="v62-sect">{t("insp.input")}</div>
                <div className="v62-payload">
                  <PayloadView raw={nonGenInputRaw} />
                </div>
              </>
            ) : null}
            {nonGenOutputRaw ? (
              <>
                <div className="v62-sect">{t("insp.output")}</div>
                <div className="v62-payload">
                  <PayloadView raw={nonGenOutputRaw} />
                </div>
              </>
            ) : null}
          </>
        ) : null}

        <div className="v62-sect">
          {/* 子 turn 的轮:判定是落库动作,文案必须点名是 @子agent 的第 n 轮,
              与父会话同号轮区分开(与标题同一前缀) */}
          {isGen && round
            ? childOfLabel
              ? `${t("v62.judgeSpan")} · ${childOfLabel} ${t("v62.roundK", { n: round.index })}`
              : t("v62.judgeRound", { n: round.index })
            : t("v62.judgeSpan")}
        </div>
        <ScoreButtons
          config={config}
          scope={{ sessionId, traceId: span.trace_id, spanId: span.span_id }}
          scores={scores}
          onSaved={onSavedScore}
        />
        <div className="v62-dim v62-imsg__same">{t("v62.judgeHint")}</div>

        <div className="v62-sect">{t("ann.scoresSect")}</div>
        <SpanScores
          spanId={span.span_id}
          scores={[
            ...scores,
            ...((detail.scores ?? []).filter(
              (s) => !scores.some((x) => x.score_id === s.score_id),
            )),
          ]}
        />

        {/* 019 Annotate：按 score config 写 correctness / quality / expected_output。
            ScoreButtons 是固定 human_verdict 快捷入口；两者都走 createScore。 */}
        <AnnotateForm
          key={span.span_id}
          config={config}
          span={{ ...span, session_id: span.session_id ?? sessionId }}
          onSaved={onSavedScore}
        />

        <div className="v62-sect">{t("v62.rawSect")}</div>
        <details>
          <summary className="v62-rawsum">{t("v62.raw")}</summary>
          <pre className="v62-rawjson">
            {JSON.stringify(
              {
                ...span,
                ...(detail
                  ? { attributes: detail.attributes ?? {}, events: detail.events ?? [] }
                  : {}),
              },
              null,
              2,
            )}
          </pre>
        </details>
      </div>
    </div>
  );
}
