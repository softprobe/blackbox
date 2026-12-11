/**
 * v6.2 详情页共用：格式化助手、一行摘要、以及 session / span 级判定按钮。
 */

import { useState, type ReactNode } from "react";

import {
  createVerdict,
  type ExplorerConfig,
  type SpanDetail,
  type SpanSummary,
  type Score,
  type Verdict,
} from "../api";
import { deriveRounds, splitTurns, type ChildTurn, type ErrorKind, type Round } from "../derive";
import { useT } from "../i18n";

/* ── 按 trace 分段：左 nav 与中栏回放共用同一份结构 ───────────────────── */

export type TraceSeg = {
  traceId: string;
  /** 该 trace 的全部 span，按开始时间排序 */
  spans: SpanSummary[];
  /** 顶层 turn 的轮次 —— 子 turn 的轮次在 childTurns 里独立编号，不混编 */
  rounds: Round[] | null;
  /** 顶层 turn 的根 agent；碎片 trace 没有 agent 时为 [] */
  topAgents: SpanSummary[];
  /** dispatch task span_id → 子 turn（孙 turn 也在同一张表里） */
  childTurns: Map<string, ChildTurn>;
};

/** sessions 可以多 trace —— 每条 trace 一个段落，轮次在段落内编号 */
export function buildSegments(
  spans: SpanSummary[],
  details: Map<string, SpanDetail>,
): TraceSeg[] {
  const byTrace = new Map<string, SpanSummary[]>();
  for (const s of spans) {
    const list = byTrace.get(s.trace_id);
    if (list) list.push(s);
    else byTrace.set(s.trace_id, [s]);
  }
  const segs = [...byTrace.entries()].map(([traceId, spans]) => {
    spans.sort((a, b) => Date.parse(a.start_time) - Date.parse(b.start_time));
    const split = splitTurns(spans, details);
    return {
      traceId,
      spans,
      rounds: deriveRounds(split.topSpans, details),
      topAgents: split.top,
      childTurns: split.children,
    };
  });
  // 段落按最早 span 升序：session spans 按新到旧返回，session.idle 后迟到的
  // 事件落成的碎片 trace 会把主对话顶到最底。时间流叙事、左栏顺序、以及
  // sline verdict 挂的 segs[0].traceId 都依赖这个顺序
  segs.sort(
    (a, b) => Date.parse(a.spans[0]!.start_time) - Date.parse(b.spans[0]!.start_time),
  );
  return segs;
}

/** 段内轮次总数（顶层 + 各子 turn）—— 头部「N 轮」是规模口径，全算 */
export function segRoundTotal(seg: TraceSeg): number {
  let n = seg.rounds?.length ?? 0;
  for (const c of seg.childTurns.values()) n += c.rounds?.length ?? 0;
  return n;
}

/** span → 它所属的轮（gen 自身或归属的 act 都算），给「#3 sp_read」跳转用。
 *  rounds 是这轮所在的轮次列表（顶层或某个子 turn 的），childOf 非空 = 这轮
 *  在子 turn 里（round.index 是子 turn 内部编号），值是派遣它的 task span */
export function roundOfSpan(
  segs: TraceSeg[],
): Map<
  string,
  { seg: TraceSeg; round: Round; rounds: Round[]; childOf: SpanSummary | null }
> {
  const out = new Map<
    string,
    { seg: TraceSeg; round: Round; rounds: Round[]; childOf: SpanSummary | null }
  >();
  for (const seg of segs) {
    const put = (rounds: Round[] | null, childOf: SpanSummary | null) => {
      for (const r of rounds ?? []) {
        const ctx = { seg, round: r, rounds: rounds ?? [], childOf };
        out.set(r.gen.span_id, ctx);
        for (const a of r.acts) out.set(a.span_id, ctx);
      }
    };
    put(seg.rounds, null);
    for (const turn of seg.childTurns.values()) put(turn.rounds, turn.dispatch);
  }
  return out;
}

export const fmtMs = (ms: number) =>
  ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;

/** 会话尺度用「5m 48s」，轮次 / 步骤尺度用「4.27s / 497ms」 */
export const fmtDur = (ms: number) =>
  ms >= 60000
    ? `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`
    : fmtMs(ms);

/** 缺 end_time 就是 null —— 「超时」不是数据，界面上如实显示 — */
export const durOf = (s: { start_time: string; end_time?: string | null }) =>
  s.end_time
    ? Math.max(0, Date.parse(s.end_time) - Date.parse(s.start_time))
    : null;

/** tokens 紧凑写法：1.75M / 19.7k / 812 */
export const fmtTok = (n: number) =>
  n >= 1e6
    ? `${(n / 1e6).toFixed(2)}M`
    : n >= 1e3
      ? `${(n / 1e3).toFixed(1)}k`
      : String(n);

/** generation 行的 tok 段：`17.6k→46`（k 缩写，与表头同一 compact 写法）。
 *  两侧都缺为 null（行上就没有 tok 段，不编数）；缺侧如实 — */
export function genTok(
  inTok?: number | null,
  outTok?: number | null,
): string | null {
  const hasIn = inTok != null;
  const hasOut = outTok != null;
  if (!hasIn && !hasOut) return null;
  return `${hasIn ? fmtTok(inTok!) : "—"}→${hasOut ? fmtTok(outTok!) : "—"}`;
}

/** 本地时钟 HH:MM:SS —— 栏尾「已结束 · 07:08:23」用 */
export const fmtClock = (ms: number) => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

/* ── 左栏树形导航的纯计算（gutPath 的几何约定与 styles.css 的 nav 段一致）───── */

/** 每层缩进 16px；行高 28px。层 l 的竖线在行内 x = 8 + (l-1)*16 + 6 =
 *  父层图标中心（图标 12px） */
export const NAV_LEVEL_W = 16;
/** 行高与行中：gutPath 的竖线端点；styles.css 的 .nrow/.ngut 必须同值 */
export const NAV_ROW_H = 28;

/**
 * 树线槽的 SVG path：depth 层缩进，cont[l-1] = 第 l 层祖先还有后续兄弟
 * （竖线要贯通本行），末行用 └（竖线只到行中，不下延）。同层兄弟间的竖线
 * 由每一行自己画的那一段拼成 —— 展开/收起后逐行重算，贯通性天然成立。
 */
export function gutPath(depth: number, cont: boolean[], isLast: boolean): string {
  if (depth <= 0) return "";
  const parts: string[] = [];
  for (let l = 1; l < depth; l++) {
    if (cont[l - 1]) parts.push(`M${(l - 1) * NAV_LEVEL_W + 6} 0V${NAV_ROW_H}`);
  }
  const x = (depth - 1) * NAV_LEVEL_W + 6;
  const mid = NAV_ROW_H / 2;
  parts.push(`M${x} 0V${isLast ? mid : NAV_ROW_H}M${x} ${mid}H${depth * NAV_LEVEL_W}`);
  return parts.join(" ");
}

/**
 * 多顶层 turn 根时，把 depth-1 行（直属 EVT / 轮次 GEN / 终点行）按 parent
 * 链挂回自己所属的根：derive.ts 的「重复 dispatch 降级为顶层」和 opencode
 * 插件丢 task span 的回退都会造出第二个顶层根 —— 整列挂到最后一个根会
 * 让主 turn 根渲染成空行。两种兜底都挂到最后一个根（与拆分前平铺的视觉
 * 顺序一致）：孤儿 span（链断在集合外，splitTurns 把它们并进最早根，但
 * 归属无据可查，不猜）与段级终点行（不属于任何 turn）。
 * 调用方保证 seg.topAgents 非空；空（碎片 trace）时各行就是顶层，不该走这里。
 */
export function rootBuckets<T extends { spanId?: string }>(
  seg: TraceSeg,
  rows: T[],
): Map<string, T[]> {
  const byId = new Map(seg.spans.map((s) => [s.span_id, s]));
  const topIds = seg.topAgents.map((a) => a.span_id);
  const topSet = new Set(topIds);
  const fallback = topIds[topIds.length - 1]!;
  /** 沿 parent 链找最近的顶层 agent 祖先，与 splitTurns 同口径；找不到为 null */
  const ownerOf = (spanId: string): string | null => {
    const seen = new Set<string>([spanId]);
    let cur = byId.get(spanId)?.parent_span_id;
    let curSpan = cur ? byId.get(cur) : undefined;
    while (curSpan && !seen.has(curSpan.span_id)) {
      if (topSet.has(curSpan.span_id)) return curSpan.span_id;
      seen.add(curSpan.span_id);
      curSpan = curSpan.parent_span_id ? byId.get(curSpan.parent_span_id) : undefined;
    }
    return null;
  };
  const out = new Map<string, T[]>(topIds.map((id) => [id, []]));
  for (const row of rows) {
    const o = row.spanId ? ownerOf(row.spanId) : null;
    out.get(o != null && out.has(o) ? o : fallback)!.push(row);
  }
  return out;
}

/** 段的结束时刻：所有 span 里最大的 end_time；一个都没有就是 null（不编时间） */
export function segEndMs(seg: TraceSeg): number | null {
  let max: number | null = null;
  for (const s of seg.spans) {
    if (!s.end_time) continue;
    const t = Date.parse(s.end_time);
    if (Number.isFinite(t) && (max == null || t > max)) max = t;
  }
  return max;
}

/** sticky TRACE 头第二行的统计：轮/步规模、众数模型、首末轮 input tok、原发失败数 */
export type SegNavStats = {
  rounds: number;
  steps: number;
  /** 出现次数最多的模型；并列时先达到该次数的（时间上更早的）赢；无模型为 null */
  mainModel: string | null;
  /** 首轮 / 末轮 generation 的 input_tokens（按时间序），缺侧为 null */
  firstIn: number | null;
  lastIn: number | null;
  /** 原发错误数（classifyErrors 的 primary 口径）—— 头部红 pill 的「N 处失败」 */
  fails: number;
};

export function segNavStats(
  seg: TraceSeg,
  errKind: Map<string, ErrorKind>,
): SegNavStats {
  // seg.spans 已按开始时间排序（buildSegments），首/末 generation 即首/末轮
  const gens = seg.spans.filter((s) => s.span_type === "generation");
  const counts = new Map<string, number>();
  let mainModel: string | null = null;
  let best = 0;
  for (const g of gens) {
    if (!g.model_name) continue;
    const c = (counts.get(g.model_name) ?? 0) + 1;
    counts.set(g.model_name, c);
    if (c > best) {
      best = c;
      mainModel = g.model_name;
    }
  }
  let fails = 0;
  for (const s of seg.spans) if (errKind.get(s.span_id) === "primary") fails++;
  return {
    rounds: segRoundTotal(seg),
    steps: seg.spans.length,
    mainModel,
    firstIn: gens[0]?.input_tokens ?? null,
    lastIn: gens.length ? (gens[gens.length - 1]!.input_tokens ?? null) : null,
    fails,
  };
}

/** 折叠态的一行摘要：对象取前几个键值，长文本截断（与旧 ReplayView 同规则） */
export function gist(raw: unknown, n = 90): string {
  if (raw == null) return "";
  const s = typeof raw === "string" ? raw : JSON.stringify(raw);
  try {
    const o = JSON.parse(s);
    if (o && typeof o === "object" && !Array.isArray(o)) {
      // title 就是工具自己给的人话摘要（OpenCode 约定）。有它就直接用
      const title = (o as Record<string, unknown>).title;
      if (typeof title === "string" && title.trim()) {
        const line = title.trim();
        return line.length > n ? line.slice(0, n) + "…" : line;
      }
      const entries = Object.entries(o).filter(
        ([, val]) => val != null && val !== "",
      );
      if (!entries.length) return "";
      if (entries.every(([, val]) => typeof val === "boolean")) return "";
      const ident = /(_no|_id|name|amount|count|total|doc|invoice|order)$/i;
      const sorted = [
        ...entries.filter(([k]) => ident.test(k)),
        ...entries.filter(([k]) => !ident.test(k)),
      ].filter(([, val]) => typeof val !== "boolean");
      const parts = sorted
        .slice(0, 3)
        .map(([k, val]) => `${k}=${typeof val === "object" ? "…" : String(val)}`);
      const line = parts.join("  ");
      return line.length > n ? line.slice(0, n) + "…" : line;
    }
    if (Array.isArray(o)) return `[${o.length}]`;
  } catch {
    /* 非 JSON 就按纯文本截断 */
  }
  return s.length > n ? s.slice(0, n) + "…" : s;
}

/** JSON 缩进后再截断：一行压缩串在卡片里读不了 */
export const pretty = (v: unknown, n = 300): string => {
  if (v == null) return "";
  const s = typeof v === "string" ? v : JSON.stringify(v);
  try {
    const t = JSON.stringify(JSON.parse(s), null, 2);
    return t.length > n ? t.slice(0, n) + "…" : t;
  } catch {
    return s.length > n ? s.slice(0, n) + "…" : s;
  }
};

/* ── 判定按钮（session 级在 sline，span 级在 inspector）────────────────── */

const CHOICES: Array<{ v: Verdict; key: "v62.vdCorrect" | "v62.vdWrong" | "v62.vdUnsure" }> = [
  { v: "correct", key: "v62.vdCorrect" },
  { v: "wrong", key: "v62.vdWrong" },
  { v: "unsure", key: "v62.vdUnsure" },
];

/**
 * 一键判定：点了就落库（categorical human_verdict）。
 *
 * 这是 mockup 的交互 —— 审一批 session 时大多数条目只需要一个判断。
 * 判定之后想补一句说明的，用旁边的「＋备注」：scores 表不支持更新，
 * 备注是以同一判定值追加一条带 comment 的新 score（createVerdict
 * 原生支持 comment），所以备注总是挂在当前判定上。已有 comment 时
 * 小字回显。当前判定状态从 scores 里读，高亮回显。
 */
export function ScoreButtons({
  config,
  scope,
  scores,
  onSaved,
}: {
  config: ExplorerConfig;
  /** session 级：{ sessionId, traceId? }；span 级再加 spanId */
  scope: { sessionId: string; traceId?: string; spanId?: string };
  scores: Score[];
  onSaved: (s: Score) => void | Promise<void>;
}) {
  const t = useT();
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState("");

  const mine = scores.filter(
    (s) =>
      s.name === "human_verdict" &&
      (scope.spanId
        ? s.span_id === scope.spanId
        : // session 级:!span_id 会把 trace 级(span_id 为 null、不属本会话)的
          // 同名 human_verdict 也吞进来 —— 必须同 session 才算本作用域
          !s.span_id && s.session_id === scope.sessionId),
  );
  // 契约只说 getSession 返回相关 score 集合,没承诺顺序 —— 「当前判定」
  // 按 timestamp 取最新;缺/坏 timestamp 视为最旧,平手时数组靠后的赢
  // (与旧的「取最后一条」兜底口径一致)
  const tsOf = (s: Score) => {
    const t = s.timestamp ? Date.parse(s.timestamp) : NaN;
    return Number.isFinite(t) ? t : -Infinity;
  };
  let latest: Score | undefined;
  for (const s of mine) {
    if (!latest || tsOf(s) >= tsOf(latest)) latest = s;
  }

  async function pick(v: Verdict) {
    if (saving) return;
    setSaving(true);
    setErr(null);
    try {
      const score = await createVerdict(config, { verdict: v, ...scope });
      await onSaved(score);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  /** 备注：以当前判定值追加一条带 comment 的新 score（scores 表只增不改） */
  async function saveNote() {
    const v = latest?.string_value as Verdict | undefined;
    if (!v || !note.trim() || saving) return;
    setSaving(true);
    setErr(null);
    try {
      const score = await createVerdict(config, { verdict: v, comment: note.trim(), ...scope });
      await onSaved(score);
      setNote("");
      setNoteOpen(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <span className="v62-scores">
      <span className="v62-scores__seg">
        {CHOICES.map((c) => (
          <button
            key={c.v}
            type="button"
            disabled={saving}
            aria-pressed={latest?.string_value === c.v}
            data-on={latest?.string_value === c.v || undefined}
            onClick={() => void pick(c.v)}
          >
            {t(c.key)}
          </button>
        ))}
      </span>
      {latest ? (
        <button
          type="button"
          className="v62-scores__note"
          data-on={noteOpen || undefined}
          onClick={() => setNoteOpen((o) => !o)}
        >
          {t("v62.vdComment")}
        </button>
      ) : null}
      {saving ? <span className="v62-scores__st">{t("v62.vdSaving")}</span> : null}
      {err ? <span className="v62-scores__err">{t("v62.vdFailed", { err })}</span> : null}
      {latest?.comment && !noteOpen ? (
        <span className="v62-scores__cmt" title={latest.comment}>
          {latest.comment}
        </span>
      ) : null}
      {noteOpen ? (
        <span className="v62-scores__notebox">
          <input
            type="text"
            value={note}
            autoFocus
            placeholder={t("v62.vdCommentPh")}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void saveNote();
              if (e.key === "Escape") {
                setNote("");
                setNoteOpen(false);
              }
            }}
          />
          {/* 取消要清空草稿 —— 留着半截文字关掉,下次打开会以为已经提交过 */}
          <button
            type="button"
            className="btn btn--sm btn--ghost"
            onClick={() => {
              setNote("");
              setNoteOpen(false);
            }}
          >
            {t("v62.vdCommentCancel")}
          </button>
          <button
            type="button"
            className="btn btn--sm btn--primary"
            disabled={saving || !note.trim()}
            onClick={() => void saveNote()}
          >
            {t("v62.vdCommentSave")}
          </button>
        </span>
      ) : null}
    </span>
  );
}

/** 点击复制全文:截断展示的 id(sid / trace id)让原始值一键可达 ——
 *  「可信」的一部分是原始值永远拿得到。复制成功图标短暂变 ✓;
 *  完整值同时在 title 里,悬停可见 */
export function CopyOnClick({
  text,
  className,
  children,
}: {
  text: string;
  className?: string;
  children: ReactNode;
}) {
  const t = useT();
  const [state, setState] = useState<"idle" | "ok" | "fail">("idle");
  return (
    <span
      className={className ? `${className} cp` : "cp"}
      title={text}
      onClick={() => {
        const flash = (next: "ok" | "fail") => {
          setState(next);
          window.setTimeout(() => setState("idle"), 1500);
        };
        // 非安全上下文(非 https/localhost)没有 clipboard,写也会 reject ——
        // 失败必须如实显示,不能假装成功
        const clip = navigator.clipboard;
        if (!clip) {
          flash("fail");
          return;
        }
        clip.writeText(text).then(
          () => flash("ok"),
          () => flash("fail"),
        );
      }}
    >
      {children}
      <i className="cp__ico" aria-hidden>
        {state === "ok" ? "✓" : state === "fail" ? "✗" : "⧉"}
      </i>
      {state === "fail" ? <span>{t("common.copyFailed")}</span> : null}
    </span>
  );
}
