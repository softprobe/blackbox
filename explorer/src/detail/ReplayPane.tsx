/**
 * v6.2 右栏：会话回放 —— 按时间流还原这场对话（opencode share 的叙事顺序）。
 *
 * 用户消息（第一条）→ 上下文累积条（每轮 input tokens）→ 逐轮：模型
 * 回答了什么、推理过程（折叠）、工具调用行 → 流末尾：最终答复兜底块 +
 * 总计行。最终答复就是最后一轮的正文，天然落在末尾，不置顶。
 * 失败工具行内联错误摘录（exception 事件原文，或工具输出末尾几行），
 * 截断轮给琥珀色注记 —— 只并置事实，不写因果箭头。
 * task 派遣行可展开子 turn 的回放（轮次在子 turn 内独立编号）——
 * 父会话的轮次流不混入子 agent 的 generation。
 */

import React, { useEffect, useState } from "react";

import type { SpanDetail, SpanSummary } from "../api";
import {
  completionOf,
  eventContent,
  extractError,
  finishReasonsOf,
  isThought,
  largestFencedBlock,
  parseJsonAttr,
  plainText,
  promptDelta,
  type ChildTurn,
  type ErrorKind,
  type Msg,
  type Round,
} from "../derive";
import { absoluteTime, roundsUnit, useT } from "../i18n";
import { Clamp, Md } from "../Md";
import { CopyOnClick, durOf, fmtDur, fmtMs, fmtTok, gist, pretty, segRoundTotal, type TraceSeg } from "./shared";

type Props = {
  segs: TraceSeg[];
  details: Map<string, SpanDetail>;
  errKind: Map<string, ErrorKind>;
  selectedSpanId?: string;
  onSelect: (spanId: string) => void;
  /** 会话级合计 —— 流末尾总计行用（sline 顶部也有一份） */
  totals?: { tokens?: number | null; cost?: number | null };
};

/** 工具输出末尾几行 —— 失败行内联摘录用（exception 事件缺席时的次优事实） */
function tail(raw: unknown, lines = 8): string | null {
  const s = plainText(parseJsonAttr<unknown>(typeof raw === "string" ? raw : undefined) ?? raw);
  if (!s.trim()) return null;
  const arr = s.split("\n");
  return arr.length > lines ? arr.slice(-lines).join("\n") : s;
}

function GrowthStrip({
  rounds,
  details,
  errKind,
  selectedSpanId,
  onJump,
}: {
  rounds: Round[];
  details: Map<string, SpanDetail>;
  errKind: Map<string, ErrorKind>;
  selectedSpanId?: string;
  onJump: (spanId: string) => void;
}) {
  const t = useT();
  const inputs = rounds.map((r) => r.gen.input_tokens ?? details.get(r.gen.span_id)?.input_tokens ?? null);
  const max = Math.max(0, ...inputs.map((v) => v ?? 0));
  if (!max) return null;
  const capped = rounds.map((r) =>
    finishReasonsOf(details.get(r.gen.span_id)?.attributes).includes("length"),
  );
  const bad = rounds.map((r) =>
    r.acts.some((a) => errKind.get(a.span_id) === "primary"),
  );

  // capnote 要点名：哪一轮的虚线、顶到哪个上限 —— 只写「虚线=上限」
  // 读者还得自己回头数柱子
  const capNote = (() => {
    const parts: string[] = [];
    const ci = capped.findIndex(Boolean);
    if (ci >= 0) {
      const mt = details.get(rounds[ci]!.gen.span_id)?.attributes?.[
        "gen_ai.request.max_tokens"
      ];
      parts.push(
        mt
          ? t("v62.capNoteTruncN", { n: rounds[ci]!.index, m: mt })
          : t("v62.capNoteTrunc", { n: rounds[ci]!.index }),
      );
    }
    if (bad.some(Boolean)) parts.push(t("v62.capNoteBad"));
    return parts.join(t("v62.capNoteJoin"));
  })();

  return (
    <div className="v62-growth">
      <div className="v62-growth__lbl">
        <span>{t("v62.growthLbl")}</span>
        <span>{t("v62.growthHint")}</span>
      </div>
      <div className="v62-growth__bars">
        {rounds.map((r, i) => (
          <div
            key={r.gen.span_id}
            className={`g${bad[i] ? " bad" : ""}${capped[i] ? " cap" : ""}${selectedSpanId === r.gen.span_id ? " cur" : ""}`}
            onClick={() => onJump(r.gen.span_id)}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === "Enter") onJump(r.gen.span_id);
            }}
          >
            <i style={{ height: `${Math.max(4, ((inputs[i] ?? 0) / max) * 100)}%` }} />
          </div>
        ))}
      </div>
      <div className="v62-growth__nums">
        {rounds.map((r) => (
          <span key={r.gen.span_id}>{r.index}</span>
        ))}
      </div>
      {capNote ? <div className="v62-growth__capnote">{capNote}</div> : null}
    </div>
  );
}

function ToolRow({
  s,
  detail,
  details,
  errKind,
  onSelect,
  childTurn,
  childTurns,
  selectedSpanId,
}: {
  s: SpanSummary;
  detail: SpanDetail | undefined;
  details: Map<string, SpanDetail>;
  errKind: Map<string, ErrorKind>;
  onSelect: (spanId: string) => void;
  /** 这次 task 派遣出的子 turn（采集侧已同 trace 记录）；没有就是旧数据 */
  childTurn: ChildTurn | null;
  /** 整张 dispatch → turn 表，子 turn 回放区里再深一层的 task 行还要查它 */
  childTurns: Map<string, ChildTurn>;
  selectedSpanId?: string;
}) {
  const t = useT();
  const bad = s.status_code === "ERROR";
  const a = detail?.attributes ?? {};
  const d = durOf(s);
  const name = a["gen_ai.tool.name"] ?? s.name.replace(/^tool\./, "");
  // 子 agent 调用（task 工具 + subagent_type）：这是派遣不是普通工具。
  // 新数据里子 turn 的内部执行（同 trace 的子树）与返回（sp.output）都在,
  // 卡片可以展开看子 turn 的对话;都没有的旧数据才如实标注缺口
  const subInput = parseJsonAttr<{ subagent_type?: string; description?: string }>(
    a["sp.input"],
  );
  const sub = subInput?.subagent_type
    ? { type: subInput.subagent_type, desc: subInput.description ?? null }
    : null;

  const [turnOpen, setTurnOpen] = useState(false);
  // 选中落进这棵子树（含深链直接进来、含孙 turn 里的 span）时自动展开 ——
  // 不然 jump 滚不到折叠里的行。判定用全后代集合：spans 不含孙 turn 子树，
  // 用它会让孙 turn 的揭示链断一层
  const selInside =
    childTurn != null &&
    selectedSpanId != null &&
    childTurn.subtreeIds.has(selectedSpanId);
  useEffect(() => {
    if (selInside) setTurnOpen(true);
  }, [selInside]);

  // 失败行的内联摘录：exception 事件原文 > 工具输出末尾几行 > 如实说明数据缺口
  let excerpt: { cap: string; body: string } | null = null;
  if (bad && detail) {
    const err = extractError(detail);
    if (err?.source === "exception-event" && err.message) {
      excerpt = { cap: t("v62.errCap"), body: err.message };
    } else {
      const tl = tail(a["sp.output"]);
      excerpt = tl
        ? { cap: t("v62.outTailCap", { n: 8 }), body: tl }
        : { cap: "", body: t("v62.errNoDetail") };
    }
  }

  return (
    <React.Fragment>
      <div
        className={`v62-trow${bad ? " v62-trow--err" : ""}${errKind.get(s.span_id) === "bubbled" ? " v62-trow--bub" : ""}`}
        data-v62-span={s.span_id}
        onClick={() => onSelect(s.span_id)}
      >
        {childTurn ? (
          <span
            className="v62-trow__chev"
            role="button"
            aria-expanded={turnOpen}
            title={t("v62.subturnToggle")}
            onClick={(e) => {
              e.stopPropagation();
              setTurnOpen((o) => !o);
            }}
          >
            {turnOpen ? "▾" : "▸"}
          </span>
        ) : null}
        {sub ? (
          <span className="v62-trow__sub">{t("v62.subagentK")}</span>
        ) : null}
        <span className="v62-trow__name">{sub ? `@${sub.type}` : name}</span>
        <span className="v62-trow__arg">
          {sub ? (sub.desc ?? gist(a["sp.input"], 110)) : gist(a["sp.input"], 110)}
        </span>
        {childTurn ? (
          <span className="v62-trow__nturn">
            {childTurn.rounds?.length ?? 0} {roundsUnit(t, childTurn.rounds?.length ?? 0)}
          </span>
        ) : sub && detail && !a["sp.output"] ? (
          /* 旧数据的如实标注:既无返回(output)也无子 turn,只有这次派遣本身 */
          <span className="v62-trow__noout">{t("v62.subagentNoTrace")}</span>
        ) : null}
        <span className="v62-trow__dur">{d != null ? fmtMs(d) : "—"}</span>
      </div>
      {excerpt ? (
        <div className="v62-tout">
          {excerpt.cap ? <span className="v62-tout__cap">{excerpt.cap}</span> : null}
          {excerpt.body}
        </div>
      ) : null}
      {childTurn && turnOpen ? (
        <ChildTurnBlock
          turn={childTurn}
          details={details}
          errKind={errKind}
          selectedSpanId={selectedSpanId}
          onSelect={onSelect}
          childTurns={childTurns}
        />
      ) : null}
    </React.Fragment>
  );
}

/** task 行下展开的子 turn 回放:子 agent 自己的对话,轮次独立编号。
 *  结构复用 RoundList —— 孙 turn 的 task 行在里面还能再展开一层 */
function ChildTurnBlock({
  turn,
  details,
  errKind,
  selectedSpanId,
  onSelect,
  childTurns,
}: {
  turn: ChildTurn;
  details: Map<string, SpanDetail>;
  errKind: Map<string, ErrorKind>;
  selectedSpanId?: string;
  onSelect: (spanId: string) => void;
  childTurns: Map<string, ChildTurn>;
}) {
  const t = useT();
  const d = durOf(turn.root);
  return (
    <div className="v62-subturn">
      <div className="v62-subturn__hd" onClick={() => onSelect(turn.root.span_id)}>
        <span className="v62-trow__sub">{t("v62.subagentK")}</span>
        <b className="mono">{turn.root.name}</b>
        <span className="v62-dim">
          {d != null ? fmtDur(d) : "—"} · {turn.rounds?.length ?? 0}{" "}
          {roundsUnit(t, turn.rounds?.length ?? 0)} · {t("v62.subturnNote")}
        </span>
      </div>
      {turn.rounds?.length ? (
        <RoundList
          rounds={turn.rounds}
          details={details}
          errKind={errKind}
          selectedSpanId={selectedSpanId}
          onSelect={onSelect}
          childTurns={childTurns}
        />
      ) : (
        <div className="v62-dim">{t("v62.subturnNoRounds")}</div>
      )}
    </div>
  );
}

function RoundBlock({
  round,
  next,
  prevMsgs,
  details,
  errKind,
  selectedSpanId,
  onSelect,
  childTurns,
}: {
  round: Round;
  /** 同一 turn 的下一轮 —— 截断注记里「紧随其后的第 n 轮」用 */
  next: Round | null;
  prevMsgs: Msg[] | null;
  details: Map<string, SpanDetail>;
  errKind: Map<string, ErrorKind>;
  selectedSpanId?: string;
  onSelect: (spanId: string) => void;
  childTurns: Map<string, ChildTurn>;
}) {
  const t = useT();
  const d = details.get(round.gen.span_id);
  const a = d?.attributes ?? {};
  const reasons = finishReasonsOf(a);
  const truncated = reasons.includes("length");
  const maxTokens = a["gen_ai.request.max_tokens"] ?? null;
  const { text, calls, err: genErr } = completionOf(d);
  const dur = durOf(round.gen);
  const failedTools = round.acts.filter(
    (x) => !isThought(x) && x.status_code === "ERROR",
  );
  // 截断注记的第二句只并置事实：下一轮确实有工具失败（不写「因为截断」）
  const nextFail = next?.acts.find((x) => !isThought(x) && x.status_code === "ERROR");
  const nextFailName = nextFail
    ? (details.get(nextFail.span_id)?.attributes?.["gen_ai.tool.name"] ??
      nextFail.name.replace(/^tool\./, ""))
    : null;

  // prompt 增量（裁决 D5）：与上轮的最长公共前缀折叠成一行非交互注记；
  // 新增尾部必须可见 —— 之前把 added 塞进写着「已折叠」的 <details> 里，
  // 标签与内容正好说反，新证据被藏起来了
  const msgs = d ? eventContent(d, "gen_ai.content.prompt") : null;
  const delta = msgs ? promptDelta(prevMsgs, msgs) : null;
  // 工具返回消息compact处理：它们的名称/入参/出参/耗时已由下方工具行完整
  // 展示，再铺一遍是同一份证据出现两次 —— 但压缩必须说出来，不能静默丢
  const addedMsgs = delta?.added.filter((m) => m.role !== "tool") ?? [];
  const addedToolCount = (delta?.added.length ?? 0) - addedMsgs.length;

  // 推理：归属到本轮的 thought event；同一段推理可能被上报两次，按正文去重
  const thoughts: string[] = [];
  for (const x of round.acts) {
    if (!isThought(x)) continue;
    const xd = details.get(x.span_id);
    const txt = xd
      ? plainText(
          parseJsonAttr<unknown>(xd.attributes?.["sp.output"]) ??
            xd.attributes?.["sp.output"],
        ).trim()
      : "";
    if (txt && !thoughts.includes(txt)) thoughts.push(txt);
  }

  const tools = round.acts.filter((x) => !isThought(x));

  return (
    <div
      className="v62-round"
      data-v62-span={round.gen.span_id}
      data-cur={selectedSpanId === round.gen.span_id || undefined}
    >
      {/* prompt 历史与上轮一致的部分 —— 42 步会话同一条 user 消息会出现 8 遍。
          这是一行注记，不是容器：公共前缀本身没有证据价值，不提供展开 */}
      {delta && delta.common > 0 ? (
        <div className="v62-dedup">{t("v62.foldedSame", { n: delta.common })}</div>
      ) : null}

      {/* prompt 增量的可见部分：这一轮模型新看到的消息（user 追问、system 变更等）。
          common === 0（历史被压缩 / 首轮）时全部消息都在这里，一条都不藏 */}
      {addedMsgs.length ? (
        <div className="v62-pmsgs">
          {addedMsgs.map((m, i) => (
            <div key={i} className="v62-dedup__msg">
              <span className="v62-dedup__role">{m.role}{m.name ? ` · ${m.name}` : ""}</span>
              {pretty(plainText(m.content), 400)}
            </div>
          ))}
        </div>
      ) : null}
      {addedToolCount > 0 ? (
        <div className="v62-dedup v62-dedup--dim">
          {t("v62.toolMsgsFolded", { n: addedToolCount })}
        </div>
      ) : null}

      <div className="v62-round__hd" onClick={() => onSelect(round.gen.span_id)}>
        <span className="rn">#{round.index}</span>
        <span className="model mono">{round.gen.model_name ?? "generation"}</span>
        <span className="stats mono">
          {dur != null ? fmtDur(dur) : "—"}
          {round.gen.input_tokens != null || round.gen.output_tokens != null
            ? ` · in ${fmtTok(round.gen.input_tokens ?? 0)} / out ${fmtTok(round.gen.output_tokens ?? 0)}`
            : round.gen.total_tokens != null
              ? ` · ${fmtTok(round.gen.total_tokens)} tok`
              : ""}
          {truncated && maxTokens && round.gen.output_tokens != null &&
          Number(maxTokens) === round.gen.output_tokens
            ? t("v62.capHit")
            : ""}
        </span>
        <span className="spacer" />
        {truncated ? <span className="v62-flag--amber">{t("v62.truncFlag")}</span> : null}
        {failedTools.length ? (
          <span className="v62-flag--err">
            {t("v62.toolFailedFlag", {
              name:
                details.get(failedTools[0]!.span_id)?.attributes?.["gen_ai.tool.name"] ??
                failedTools[0]!.name.replace(/^tool\./, ""),
            })}
          </span>
        ) : null}
      </div>

      {text ? (
        <Clamp lines={8} chars={text.length}>
          <Md src={text} className="v62-atext" />
        </Clamp>
      ) : !d ? (
        <div className="v62-dim">{t("v62.contentPending")}</div>
      ) : calls.length ? (
        /* 这轮模型没说话、只发起了工具调用 —— 把整条 completion 消息
           JSON.stringify 当答案是事故；调用信息用徽章表达（也能盖住
           没有对应 tool span 的调用） */
        <div className="v62-calls">
          {calls.map((c, i) => (
            <span key={i} className="v62-callbadge mono">→ {c.name ?? "?"}</span>
          ))}
        </div>
      ) : genErr ? null : (
        <div className="v62-dim">{pretty(a["sp.output"] ?? t("rp.noOutput"))}</div>
      )}

      {thoughts.map((txt, i) => (
        <details key={i} className="v62-reason">
          <summary>{t("v62.reasoning")}</summary>
          <div className="v62-reason__b">
            <Md src={txt} />
          </div>
        </details>
      ))}

      {truncated ? (
        <div className="v62-trunc">
          {maxTokens
            ? t("v62.truncNote", { n: maxTokens })
            : t("v62.truncNoteNoN")}
          {nextFail && next && nextFailName ? (
            <>
              {" "}
              {t("v62.truncNext", { n: next.index, name: nextFailName })}
            </>
          ) : null}
        </div>
      ) : null}

      {tools.length ? (
        <div className="v62-tools">
          {tools.map((x) => (
            <ToolRow
              key={x.span_id}
              s={x}
              detail={details.get(x.span_id)}
              details={details}
              errKind={errKind}
              onSelect={onSelect}
              childTurn={childTurns.get(x.span_id) ?? null}
              childTurns={childTurns}
              selectedSpanId={selectedSpanId}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** 一串轮块:顶层 trace 一段用它,子 turn 展开区也用它 —— prompt 增量链
 *  在同一串内部维护(第一轮的 common 一定是 0,历史全可见) */
function RoundList({
  rounds,
  details,
  errKind,
  selectedSpanId,
  onSelect,
  childTurns,
}: {
  rounds: Round[];
  details: Map<string, SpanDetail>;
  errKind: Map<string, ErrorKind>;
  selectedSpanId?: string;
  onSelect: (spanId: string) => void;
  childTurns: Map<string, ChildTurn>;
}) {
  let prevMsgs: Msg[] | null = null;
  const msgChain: Array<Msg[] | null> = [];
  for (const r of rounds) {
    const d = details.get(r.gen.span_id);
    const msgs = d ? eventContent(d, "gen_ai.content.prompt") : null;
    msgChain.push(prevMsgs);
    if (msgs) prevMsgs = msgs;
  }
  return (
    <>
      {rounds.map((r, i) => (
        <RoundBlock
          key={r.gen.span_id}
          round={r}
          next={rounds[i + 1] ?? null}
          prevMsgs={msgChain[i] ?? null}
          details={details}
          errKind={errKind}
          selectedSpanId={selectedSpanId}
          onSelect={onSelect}
          childTurns={childTurns}
        />
      ))}
    </>
  );
}

/**
 * 流末尾兜底块的渲染决策（纯函数，replay.test.ts 覆盖）。
 *
 * details 按 trace 渐进加载：最后一轮的 completion 还没到手时，
 * completionOf(undefined) 把「没采到」和「还没拿到」合并 —— 不加闸门
 * 的话，kind='reasoning' 分支敢把早前 trace 里已加载的一段推理正文当
 * 最终结论渲染（还附一句事实为假的注文）。与 kind='none' 同口径：
 * 未加载完一律先显示加载占位，两个分支都不抢跑。
 */
export function finalGapView(
  gap: { kind: "reasoning" | "none" } | null,
  allGenLoaded: boolean,
): "reasoning" | "none" | "loading" | null {
  if (!gap) return null;
  if (!allGenLoaded) return "loading";
  return gap.kind;
}

export function ReplayPane({ segs, details, errKind, selectedSpanId, onSelect, totals }: Props) {
  const t = useT();

  const jump = (spanId: string) => {
    onSelect(spanId);
    requestAnimationFrame(() => {
      document
        .querySelector(`[data-v62-span="${CSS.escape(spanId)}"]`)
        ?.scrollIntoView({ block: "start", behavior: "smooth" });
    });
  };

  // 最终答复的缺口兜底：最后一轮的非空 completion 就渲染在它自己的轮块里
  // （时间流末尾，不置顶 —— 老详情的 OUTCOME 卡已退役）。这里只处理「最后一
  // 轮没有 completion」的缺口：最晚的 reasoning 记录往往写着结论原文，可以
  // 在流末尾展示，但必须如实标注它是推理记录、不是最终答复本身。
  // 推理记录里块外是元叙述（「我现在需要原样输出…」），正文在围栏块里 ——
  // 展示块内正文；没有围栏块时 largestFencedBlock 原样返回。
  const finalGap = (() => {
    let lastRound: Round | null = null;
    for (let s = segs.length - 1; s >= 0 && !lastRound; s--) {
      const rounds = segs[s]!.rounds ?? [];
      if (rounds.length) lastRound = rounds[rounds.length - 1]!;
    }
    if (!lastRound) return null;
    const { text } = completionOf(details.get(lastRound.gen.span_id));
    if (text?.trim()) return null;

    // 只在顶层 turn 的推理里找结论 —— 子 turn 的 reasoning 是子 agent 的
    // 内部过程,不能拉来当父会话的最终答复
    let latest: { text: string; spanId: string; start: string } | null = null;
    for (const seg of segs) {
      for (const r of seg.rounds ?? []) {
        for (const s of r.acts) {
          if (!isThought(s)) continue;
          const d = details.get(s.span_id);
          const txt = d
            ? plainText(
                parseJsonAttr<unknown>(d.attributes?.["sp.output"]) ??
                  d.attributes?.["sp.output"],
              ).trim()
            : "";
          if (txt && (!latest || s.start_time > latest.start)) {
            latest = { text: txt, spanId: s.span_id, start: s.start_time };
          }
        }
      }
    }
    if (latest) {
      return { kind: "reasoning" as const, text: largestFencedBlock(latest.text), spanId: latest.spanId };
    }
    return { kind: "none" as const };
  })();
  // 还没加载完时别急着喊「无最终输出」—— 会闪一下假空态
  const allGenLoaded = segs.every((seg) =>
    (seg.rounds ?? []).every((r) => details.has(r.gen.span_id)),
  );

  const streamTotal = (() => {
    const n = segs.reduce((k, s) => k + segRoundTotal(s), 0);
    if (!n) return null;
    const parts = [t("v62.streamTotal", { n, ru: roundsUnit(t, n) })];
    if (totals?.tokens != null) parts.push(`${fmtTok(totals.tokens)} tok`);
    if (totals?.cost != null && totals.cost > 0) parts.push(`$${totals.cost.toFixed(4)}`);
    return parts.join(" · ");
  })();

  return (
    <div className="v62-read">
      <div className="v62-thread">
        {segs.map((seg) => {
          const rounds = seg.rounds ?? [];
          // 空 trace(有 span 但无 generation,多是子 agent 的碎片 trace):
          // 一行紧凑占位说完「它是谁、为什么没内容」,不用标题线+正文行占叙事空间
          if (!rounds.length && seg.spans.length) {
            return (
              <div key={seg.traceId} className="v62-read__emptytrace">
                {segs.length > 1 ? (
                  <CopyOnClick text={seg.traceId} className="mono">
                    trace {seg.traceId.slice(0, 8)}…{seg.traceId.slice(-4)}
                  </CopyOnClick>
                ) : null}
                <span>{t("v62.noRounds")}</span>
              </div>
            );
          }
          // 用户消息：优先 message.user 事件 span 的 sp.input —— opencode 的
          // 消息格式 {role:"user", parts:[{type:"text", text}]}。回退：第一轮
          // prompt 事件里的第一条 user（gen_ai.content.prompt 在 opencode
          // SDK 里根本不上报，真实数据走不到这条）
          let userMsg: { text: string; time: string } | null = null;
          const uevt = seg.spans.find(
            (s) => s.span_type === "event" && /(^|\.)user$/.test(s.name),
          );
          const uevtText = (() => {
            if (!uevt) return "";
            const msg = parseJsonAttr<{
              parts?: Array<{ type?: string; text?: string }>;
            }>(details.get(uevt.span_id)?.attributes?.["sp.input"]);
            return (msg?.parts ?? [])
              .filter((p) => p?.type === "text" && typeof p.text === "string")
              .map((p) => p.text!)
              .join("\n")
              .trim();
          })();
          if (uevt && uevtText) {
            userMsg = { text: uevtText, time: absoluteTime(uevt.start_time).slice(6) };
          } else if (rounds.length) {
            const d0 = details.get(rounds[0]!.gen.span_id);
            const msgs = d0 ? eventContent(d0, "gen_ai.content.prompt") : null;
            const u = msgs?.find((m) => m.role === "user");
            if (u) {
              const text = plainText(u.content);
              if (text.trim()) {
                // event 没有时间戳（D6）—— 时间只能取 span 的 start_time
                userMsg = {
                  text,
                  time: absoluteTime((uevt ?? rounds[0]!.gen).start_time).slice(6),
                };
              }
            }
          }

          const hasInferred = rounds.some((r) => r.inferred);

          return (
            <div key={seg.traceId}>
              {segs.length > 1 ? (
                <CopyOnClick text={seg.traceId} className="v62-read__trace mono">
                  trace {seg.traceId}
                </CopyOnClick>
              ) : null}
              {/* 用户消息是对话的第一条 —— 完整展示；采不到就明说，不静默 */}
              {userMsg ? (
                <div className="v62-umsg">
                  <span className="v62-umsg__who">
                    {t("v62.userK")} · {userMsg.time}
                  </span>
                  <Clamp lines={24} chars={userMsg.text.length}>
                    <Md src={userMsg.text} />
                  </Clamp>
                </div>
              ) : rounds.length ? (
                <div className="v62-note">{t("v62.umsgNone")}</div>
              ) : null}
              <GrowthStrip rounds={rounds} details={details} errKind={errKind}
                selectedSpanId={selectedSpanId} onJump={jump} />
              {/* 归属靠时间猜出来的，全段只说一次 */}
              {hasInferred ? <div className="v62-note">{t("v62.inferred")}</div> : null}
              <RoundList
                rounds={rounds}
                details={details}
                errKind={errKind}
                selectedSpanId={selectedSpanId}
                onSelect={onSelect}
                childTurns={seg.childTurns}
              />
            </div>
          );
        })}

        {/* 流末尾：最终答复没采到时的兜底块（如实标注来源），然后总计行。
            未加载完两个分支都不抢跑（finalGapView），推理兜底尤其不能 —
            空窗期会把早前 trace 的推理当结论渲染 */}
        {finalGapView(finalGap, allGenLoaded) === "reasoning" &&
        finalGap?.kind === "reasoning" ? (
          <div className="v62-outcome">
            <div
              className="v62-outcome__lbl"
              onClick={() => jump(finalGap.spanId)}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "Enter") jump(finalGap.spanId);
              }}
            >
              {t("v62.outcomeReasoning")}
            </div>
            <div className="v62-outcome__note">{t("v62.outcomeReasoningNote")}</div>
            <Clamp lines={12} chars={finalGap.text.length}>
              <Md src={finalGap.text} className="v62-outcome__body" />
            </Clamp>
          </div>
        ) : finalGapView(finalGap, allGenLoaded) === "none" ? (
          <div className="v62-outcome v62-outcome--none">{t("v62.outcomeNone")}</div>
        ) : finalGapView(finalGap, allGenLoaded) === "loading" ? (
          <div className="v62-note">{t("v62.outcomeLoading")}</div>
        ) : null}
        {streamTotal ? <div className="v62-streamend">{streamTotal}</div> : null}
      </div>
    </div>
  );
}
