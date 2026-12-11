/**
 * v6.3 左栏：会话内搜索 + 树形轮次导航。
 *
 * 每条 trace 一个段落：sticky TRACE 头（行1 标识 + 失败 pill，行2 轮/步/
 * 主模型/首末轮 tok）→ 树形行列表 → 栏尾「已结束 · HH:MM:SS」终点行。
 * 行结构（40px 两行式，Langfuse 同款疏朗）：树线槽 ├──/└── → 上行（类型
 * 图标 15px + 名称 13px：GEN 行 = 模型名，TOOL = 工具名，AGT = span 名，
 * EVT = 事件名）→ 下行元信息（11px 弱灰 mono，与名称左对齐：GEN 行 =
 * 耗时 + in → out (Σ 合计) 完整千分位，其余行 = 耗时）→ 最右固定列裸
 * chevron（12px，垂直居中整行，不随缩进漂移；子树内有失败挂红点角标，
 * 收起也不灭）。同层兄弟间的竖线由每行自画的一段拼成，逐行按「祖先层
 * 是否还有后续兄弟」贯通 —— 展开/收起后重算，最外层线不断。
 *
 * 层级：AGT 根（会话尺度）→ 根下直属 EVT 与每轮 GEN → 轮内子步（推理 EVT
 * / TOOL）→ task 派遣的子 turn（depth 3，展开是它自己的轮次 depth 4/5，
 * 独立编号）；孙 turn 不再下探，渲染成子轮里的叶子行。默认全部展开，手动
 * 收起逐分支记在 closedRounds；搜索态平铺、无折叠柄，行为与之前一致。
 *
 * 失败语义（与 derive.classifyErrors 同口径）：
 *   原发（自身 ERROR、无 ERROR 后代） = 红名 + 红元信息
 *   冒泡（有 ERROR 后代）            = 行本体不染色，靠 chevron 红点角标指路
 * finish_reason = length 的轮：琥珀 ◆ + 琥珀元信息，不占名称槽。
 */

import { useEffect, useMemo, useRef, useState, Fragment } from "react";

import type { SpanDetail, SpanSummary } from "../api";
import {
  finishReasonsOf,
  isThought,
  parseJsonAttr,
  plainText,
  turnTreeHasHit,
  type ChildTurn,
  type ErrorKind,
  type Round,
} from "../derive";
import { roundsUnit, stepsUnit, useT } from "../i18n";
import {
  durOf,
  fmtClock,
  fmtDur,
  fmtTok,
  genTok,
  gutPath,
  NAV_LEVEL_W,
  NAV_ROW_H,
  rootBuckets,
  segEndMs,
  segNavStats,
  type TraceSeg,
} from "./shared";

const short = (id: string) => (id.length > 12 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id);

const toolName = (s: SpanSummary, d?: SpanDetail) =>
  d?.attributes?.["gen_ai.tool.name"] ?? s.name.replace(/^tool\./, "");

/** 非 gen 行的下行元信息：只有耗时；缺 end_time 如实 — */
const durMeta = (durMs: number | null) => (durMs != null ? fmtDur(durMs) : "—");

/* ── 类型小图标：内联 SVG；颜色由 CSS 的 .nic--* 给（currentColor）──────── */

const ICONS = {
  agt: (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
      <rect x="3" y="5.6" width="10" height="7.4" rx="2" />
      <path d="M8 5.6V3.4" />
      <circle cx="8" cy="2.5" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="6.1" cy="9" r="0.85" fill="currentColor" stroke="none" />
      <circle cx="9.9" cy="9" r="0.85" fill="currentColor" stroke="none" />
    </svg>
  ),
  gen: (
    <svg viewBox="0 0 16 16">
      <path fill="currentColor" d="M8 1.6 9.7 6.3 14.4 8 9.7 9.7 8 14.4 6.3 9.7 1.6 8 6.3 6.3Z" />
    </svg>
  ),
  tool: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
      <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
    </svg>
  ),
  evt: (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.4 8h11.2M4.9 5.3 2.2 8l2.7 2.7M11.1 5.3 13.8 8l-2.7 2.7" />
    </svg>
  ),
  end: (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
      <rect x="4.6" y="4.6" width="6.8" height="6.8" rx="1.6" />
    </svg>
  ),
} as const;

/** 裸 chevron：▸ 收起 / ▾ 展开（open 时 CSS 旋转 90°），12px 浅灰无盒 */
const CHEV_SVG = (
  <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
    <path
      d="M4.2 2.6 7.8 6 4.2 9.4"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/** finish_reason = length 的琥珀小菱形 */
const DIA_SVG = (
  <svg className="ndia" viewBox="0 0 8 8" aria-hidden="true">
    <path fill="currentColor" d="M4 1.1 6.9 4 4 6.9 1.1 4Z" />
  </svg>
);

type NavNode = {
  key: string;
  /** 终点行没有 span —— 不挂 data-nav-span、不可选中 */
  spanId?: string;
  /** 0=turn 根 / 1=根下 EVT 与 GEN 轮 / 2=轮内子步 / 3=task 行下的子 turn
      / 4=子 turn 的 GEN 轮 / 5=子轮的子步与孙 turn 叶子行 */
  depth: 0 | 1 | 2 | 3 | 4 | 5;
  icon: keyof typeof ICONS;
  name: string;
  title?: string;
  /** 弱色名称：reasoning / 终点行 */
  quiet?: boolean;
  /** 加粗名称：turn 根行 */
  strong?: boolean;
  /** 原发错误：红名 + 红元信息 */
  errRed?: boolean;
  /** finish_reason = length：琥珀 ◆ + 琥珀元信息 */
  warnLength?: boolean;
  /** 行内耗时段（fmtDur 已格式化；缺 end_time 如实 —）；undefined = 终点行 */
  dur?: string;
  /** GEN 行的 tok 段（genTok 已格式化，k 缩写 in→out）；null/undefined = 无 */
  tok?: string | null;
  chevron?: {
    open: boolean;
    onToggle: () => void;
    title: string;
    /** 红点角标：子树内（不含行自己）有失败，收起也不灭 */
    badge: boolean;
  };
  /** 点行本体 = 选中 + 展开（子 turn 行：8px 的 chevron 太难点，用户点行
      就是冲着它的轮次来的） */
  expandOnClick?: boolean;
  /** 根行图标下方的接续短柱（有可见子行才画），把根挂到首层竖线上 */
  stub?: boolean;
  kids: NavNode[];
  kidsOpen: boolean;
  /** true = kids 包在 Expand 里做开合动画（非搜索态）；false = 平铺直渲 */
  kidsAnimated: boolean;
};

/** 高度动画容器：展开时 grid 0fr→1fr 撑开（CSS keyframe），收起时先反向
 *  过渡回 0fr、播完才真正卸载 —— React 的卸载是即时的，不延迟一拍
 *  收起只能是跳变。open 翻回 true 时清掉定时器，动画反向衔接。 */
function Expand({ open, children }: { open: boolean; children: React.ReactNode }) {
  const [mounted, setMounted] = useState(open);
  const [closing, setClosing] = useState(false);

  useEffect(() => {
    if (open) {
      setMounted(true);
      setClosing(false);
      return;
    }
    if (!mounted) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    setClosing(true);
    const id = setTimeout(
      () => {
        setMounted(false);
        setClosing(false);
      },
      reduce ? 0 : 190,
    );
    return () => clearTimeout(id);
  }, [open, mounted]);

  if (!mounted) return null;
  return (
    <div className={`nexpand${closing ? " nexpand--closing" : ""}`}>
      <div className="nexpand__in">{children}</div>
    </div>
  );
}

type Props = {
  segs: TraceSeg[];
  details: Map<string, SpanDetail>;
  errKind: Map<string, ErrorKind>;
  selectedSpanId?: string;
  onSelect: (spanId: string) => void;
};

export function NavColumn({
  segs,
  details,
  errKind,
  selectedSpanId,
  onSelect,
}: Props) {
  const t = useT();
  const [query, setQuery] = useState("");
  /** 被手动收起的分支（GEN 轮 / 子 turn，key: 各自的 span_id）—— 默认全部
   *  展开，收起才入集合；展开 = 出集合，一个集合就是全量开合状态 */
  const [closedRounds, setClosedRounds] = useState<Set<string>>(new Set());

  const setRoundOpen = (id: string, open: boolean) => {
    setClosedRounds((s) => {
      const n = new Set(s);
      if (open) n.delete(id);
      else n.add(id);
      return n;
    });
  };

  const q = query.trim().toLowerCase();
  /** 搜索匹配：工具名 / span 名 / 入参 / 出参（内容来自 attributes） */
  const matches = useMemo(() => {
    if (!q) return null;
    const hit = new Set<string>();
    for (const seg of segs) {
      for (const s of seg.spans) {
        const d = details.get(s.span_id);
        const hay = [
          s.name,
          s.model_name ?? "",
          d?.attributes?.["gen_ai.tool.name"] ?? "",
          d?.attributes?.["sp.input"] ?? "",
          d?.attributes?.["sp.output"] ?? "",
        ]
          .join("\n")
          .toLowerCase();
        if (hay.includes(q)) hit.add(s.span_id);
      }
    }
    return hit;
  }, [q, segs, details]);

  /** 轮 / 子 turn 当前是否展开：搜索态恒展开；否则只看 closedRounds（默认
   *  全展开）。渲染与选中同步滚动共用这两个谓词，两边必须一致 */
  const roundKidsOpen = (r: Round) => matches != null || !closedRounds.has(r.gen.span_id);
  const childTurnOpen = (turn: ChildTurn) =>
    matches != null || !closedRounds.has(turn.root.span_id);

  /** 子树内（不含 turn 根自己）有失败 → chevron 红点角标。subtreeIds 含孙
   *  turn 子树 —— 孙里的失败也要把子的角标点亮 */
  const turnHasErr = (turn: ChildTurn): boolean => {
    for (const id of turn.subtreeIds) {
      if (id !== turn.root.span_id && errKind.get(id) != null) return true;
    }
    return false;
  };

  /** act 派遣出的子 turn 树里有命中 —— 命中只在子 turn 内容时，父链上的
   *  轮次/task 行必须留住并揭示下去，否则查询假报「没有匹配」 */
  const subHit = (spanId: string, childTurns: Map<string, ChildTurn>) => {
    if (matches == null) return false;
    const sub = childTurns.get(spanId);
    return sub != null && turnTreeHasHit(sub, childTurns, matches);
  };

  /** 一轮在搜索态下的可见性：gen 自身或任一 act 命中即显示；act 派遣的
   *  子 turn 树里有命中也算（靠它把命中那层子 turn 揭示出来） */
  const roundVisible = (r: Round, childTurns: Map<string, ChildTurn>) =>
    !matches ||
    matches.has(r.gen.span_id) ||
    r.acts.some((a) => matches.has(a.span_id) || subHit(a.span_id, childTurns));

  /** 一轮里实际会成行的子步：SDK 会把同一段推理用不同 span_id 上报两次，
   *  按正文去重 —— 不去就是每轮两行一模一样的「reasoning」 */
  const visibleActs = (r: Round) => {
    const seenThought = new Set<string>();
    return r.acts.filter((a) => {
      if (!isThought(a)) return true;
      const d = details.get(a.span_id);
      const txt = d
        ? plainText(
            parseJsonAttr<unknown>(d.attributes?.["sp.output"]) ??
              d.attributes?.["sp.output"],
          ).trim()
        : "";
      const key = txt || a.span_id;
      if (seenThought.has(key)) return false;
      seenThought.add(key);
      return true;
    });
  };

  /** task 行下挂的子 turn（expandable=true，depth 3）：展开是它自己的轮次
   *  （独立编号）—— 与顶层轮同款交互。孙 turn（expandable=false）不再下探，
   *  渲染成 depth 5 叶子行，内部结构去回放区看 */
  const childTurnNode = (
    taskSpan: SpanSummary,
    childTurns: Map<string, ChildTurn>,
    expandable: boolean,
  ): NavNode | null => {
    const turn = childTurns.get(taskSpan.span_id);
    if (!turn) return null;
    const subType = parseJsonAttr<{ subagent_type?: string }>(
      details.get(taskSpan.span_id)?.attributes?.["sp.input"],
    )?.subagent_type;
    const rounds = turn.rounds ?? [];
    const open = childTurnOpen(turn);
    const chevron =
      expandable && !matches && rounds.length > 0
        ? {
            open,
            onToggle: () => setRoundOpen(turn.root.span_id, !open),
            title: t("v62.turnRounds", { n: rounds.length }),
            badge: turnHasErr(turn),
          }
        : undefined;
    return {
      key: `ct-${taskSpan.span_id}`,
      spanId: turn.root.span_id,
      depth: expandable ? 3 : 5,
      icon: "agt",
      name: subType ? `@${subType}` : turn.root.name,
      title: chevron?.title,
      errRed: errKind.get(turn.root.span_id) === "primary",
      dur: durMeta(durOf(turn.root)),
      chevron,
      expandOnClick: expandable,
      kids: expandable
        ? rounds
            .filter((r) => roundVisible(r, childTurns))
            .map((r) => genNode(r, childTurns, 3))
        : [],
      kidsOpen: open,
      kidsAnimated: expandable && !matches && rounds.length > 0,
    };
  };

  /** 一轮 = GEN 行（depth 1/4）+ 子步行（depth 2/5）。折叠柄长在 GEN 行自
   *  己身上：裸 chevron，无计数；红点角标 = 任一子步失败或子步下的子 turn
   *  子树内有失败 */
  const genNode = (
    r: Round,
    childTurns: Map<string, ChildTurn>,
    /** 0 = 顶层轮次（GEN depth1 / 子步 depth2）；3 = 子 turn 的轮次（4/5） */
    base: 0 | 3,
  ): NavNode => {
    const acts = visibleActs(r);
    const kidsVisible = acts.filter(
      (a) => !matches || matches.has(a.span_id) || subHit(a.span_id, childTurns),
    );
    const childrenOpen = roundKidsOpen(r);
    const chevron =
      !matches && acts.length > 0
        ? {
            open: childrenOpen,
            onToggle: () => setRoundOpen(r.gen.span_id, !childrenOpen),
            title: t("v62.roundKids", { n: acts.length }),
            badge: r.acts.some((a) => {
              if (errKind.get(a.span_id) != null) return true;
              const ct = childTurns.get(a.span_id);
              return ct != null && turnHasErr(ct);
            }),
          }
        : undefined;
    const model = r.gen.model_name ?? "generation";
    return {
      key: r.gen.span_id,
      spanId: r.gen.span_id,
      depth: base === 0 ? 1 : 4,
      icon: "gen",
      name: model,
      title: t("v62.roundTip", { n: r.index, m: model }),
      errRed: errKind.get(r.gen.span_id) === "primary",
      warnLength: finishReasonsOf(details.get(r.gen.span_id)?.attributes).includes("length"),
      dur: durMeta(durOf(r.gen)),
      tok: genTok(r.gen.input_tokens, r.gen.output_tokens),
      chevron,
      kids: kidsVisible.flatMap((a) => actNodes(a, childTurns, base)),
      kidsOpen: childrenOpen,
      kidsAnimated: !matches && acts.length > 0,
    };
  };

  /** 一行子步；task 行可能再带一个子 turn：顶层轮的 task（depth 2）把子
   *  turn 挂成自己唯一的孩子（depth 3）；子轮里的 task（depth 5）带的是孙
   *  turn，渲染成紧随其后的同层叶子行（既有行为，不再下探） */
  const actNodes = (
    a: SpanSummary,
    childTurns: Map<string, ChildTurn>,
    base: 0 | 3,
  ): NavNode[] => {
    const thought = isThought(a);
    const node: NavNode = {
      key: a.span_id,
      spanId: a.span_id,
      depth: base === 0 ? 2 : 5,
      icon: thought ? "evt" : "tool",
      name: thought ? "reasoning" : toolName(a, details.get(a.span_id)),
      quiet: thought,
      errRed: errKind.get(a.span_id) === "primary",
      dur: durMeta(durOf(a)),
      kids: [],
      kidsOpen: true,
      kidsAnimated: false,
    };
    if (thought) return [node];
    if (base === 0) {
      const ct = childTurnNode(a, childTurns, true);
      if (ct) node.kids.push(ct);
      return [node];
    }
    const leaf = childTurnNode(a, childTurns, false);
    return leaf ? [node, leaf] : [node];
  };

  /** 选中 span 的揭示计划:孙 turn 的内部 span 与 turn 根(agent 类型)都不进
   *  deriveRounds 的轮次表,按轮次查不到 —— 参照 replay 侧(edbd4ea)的做法
   *  用 splitTurns 的 subtreeIds 沿 dispatch → childTurn 链逐层走:每层先展开
   *  携带 dispatch 的那轮子步,子 turn 再展开自己的轮次分支;孙 turn 在 nav 是
   *  叶子行(不下探),落点是它的行。返回要展开的分支与滚动落点(最近的可见行) */
  const planReveal = (
    seg: TraceSeg,
    id: string,
  ): { steps: Array<{ id: string; open: boolean }>; target: string } | null => {
    const findHit = (rounds: Round[] | null | undefined): Round | undefined =>
      (rounds ?? []).find(
        (r) => r.gen.span_id === id || r.acts.some((a) => a.span_id === id),
      );
    const hostOf = (
      rounds: Round[] | null | undefined,
      spanId: string,
    ): Round | undefined =>
      (rounds ?? []).find((r) => r.acts.some((a) => a.span_id === spanId));
    const steps: Array<{ id: string; open: boolean }> = [];
    let rounds = seg.rounds;
    /** nav 只下探一层子 turn(渲染与这里必须一致);孙 turn 起都是叶子行 */
    let canDescend = true;
    for (;;) {
      const hit = findHit(rounds);
      if (hit) {
        if (hit.gen.span_id !== id) {
          steps.push({ id: hit.gen.span_id, open: roundKidsOpen(hit) });
        }
        return { steps, target: id };
      }
      // 下一层 turn:subtreeIds 含 id(含更深的孙 turn 子树),且它的
      // dispatch 是本层某轮子步里的 task 行 —— 隔层的孙 turn 不满足后者
      const next = [...seg.childTurns.values()].find(
        (ct) => ct.subtreeIds.has(id) && hostOf(rounds, ct.dispatch.span_id),
      );
      if (!next) return null;
      const host = hostOf(rounds, next.dispatch.span_id)!;
      steps.push({ id: host.gen.span_id, open: roundKidsOpen(host) });
      // 选中的就是 turn 根:落点是 turn 行自己,不必展开它的轮次
      if (next.root.span_id === id) return { steps, target: id };
      // 孙 turn 内部:nav 没有它内部的行,落点是孙 turn 的叶子行
      if (!canDescend) return { steps, target: next.root.span_id };
      steps.push({ id: next.root.span_id, open: childTurnOpen(next) });
      rounds = next.rounds;
      canDescend = false;
    }
  };

  // 中栏点柱状条/工具行选中后，左栏同步滚到对应行；
  // 行不在 DOM 里（子步/子 turn 分支被收起）就先按揭示计划展开，下一轮 effect 再滚。
  // closedRounds 必须在依赖里（展开后补滚那一拍），但滚动只能
  // 跟「选中变化」走 —— 不加闸门的话，用户手动展开/收起子步会把列表拽回当前选中行
  const syncedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedSpanId || matches) return;
    if (syncedRef.current === selectedSpanId) return;
    const id = selectedSpanId;
    const scrollToRow = (spanId: string) => {
      const el = document.querySelector(`[data-nav-span="${CSS.escape(spanId)}"]`);
      if (!el) return false;
      el.scrollIntoView({ block: "nearest" });
      return true;
    };
    if (scrollToRow(id)) {
      syncedRef.current = id;
      return;
    }
    for (const seg of segs) {
      const plan = planReveal(seg, id);
      if (!plan) continue;
      // 还有收起的分支:先展开;syncedRef 不动,下一轮 effect 接着走
      const closed = plan.steps.filter((s) => !s.open);
      if (closed.length) {
        for (const s of closed) setRoundOpen(s.id, true);
        return;
      }
      // 分支都展开了:滚到落点。刚展开的行晚一拍才挂载(Expand 容器挂载
      // 也要一拍),同步查不到就 rAF 补;落点本就不渲染(被去重的推理行)
      // 时几帧后照样收口
      if (scrollToRow(plan.target)) {
        syncedRef.current = id;
        return;
      }
      let raf = 0;
      let left = 3;
      const tick = () => {
        if (scrollToRow(plan.target) || --left <= 0) {
          syncedRef.current = id;
          return;
        }
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
      return () => cancelAnimationFrame(raf);
    }
  }, [selectedSpanId, segs, matches, closedRounds]);

  /** 递归渲染一行:cont[l-1] = 第 l 层祖先还有后续兄弟(该层竖线贯通本行),
   *  isLast = 本行是同层末行(└,竖线不下延)。根行(depth 0)没有线层,
   *  下探时不往 cont 里占位 */
  const renderNode = (n: NavNode, isLast: boolean, cont: boolean[]): React.ReactNode => {
    const childCont = n.depth === 0 ? [] : [...cont, !isLast];
    const kidsInner = n.kids.map((k, i) => renderNode(k, i === n.kids.length - 1, childCont));
    const kids = n.kids.length
      ? n.kidsAnimated
        ? // Expand 常驻,靠 open 开合 —— 收起时它先反向收拢再卸载
          <Expand open={n.kidsOpen}>{kidsInner}</Expand>
        : // 搜索态逐键重渲染:平铺,无动画
          kidsInner
      : null;
    return (
      <Fragment key={n.key}>
        <div
          data-nav-span={n.spanId}
          className={
            `nrow nrow--d${n.depth}` +
            (n.quiet ? " nrow--quiet" : "") +
            (n.strong ? " nrow--strong" : "") +
            (n.errRed ? " nrow--err" : "") +
            (n.spanId ? "" : " nrow--end")
          }
          aria-selected={n.spanId != null && selectedSpanId === n.spanId ? true : undefined}
          title={n.title}
          onClick={
            n.spanId
              ? () => {
                  onSelect(n.spanId!);
                  if (n.expandOnClick && n.chevron && !n.chevron.open) {
                    n.chevron.onToggle();
                  }
                }
              : undefined
          }
        >
          {n.depth > 0 ? (
            <svg
              className="ngut"
              width={n.depth * NAV_LEVEL_W}
              height={NAV_ROW_H}
              viewBox={`0 0 ${n.depth * NAV_LEVEL_W} ${NAV_ROW_H}`}
              aria-hidden="true"
            >
              <path d={gutPath(n.depth, cont, isLast)} />
            </svg>
          ) : null}
          {n.stub ? <span className="nstub" aria-hidden="true" /> : null}
          <span className={`nic nic--${n.icon}`} aria-hidden="true">
            {ICONS[n.icon]}
          </span>
          <span className="nm">{n.name}</span>
          {n.dur != null ? (
            <span
              className={`ndu${n.warnLength ? " ndu--warn" : ""}`}
              title={n.warnLength ? "finish_reason = length" : undefined}
            >
              {n.warnLength ? DIA_SVG : null}
              {n.dur}
            </span>
          ) : null}
          {n.dur != null ? (
            <span className="ntk">{n.tok != null ? `· ${n.tok}` : ""}</span>
          ) : null}
          <span className="nhd">
            {n.chevron ? (
              <span
                className={`nchev${n.chevron.open ? " nchev--open" : ""}`}
                role="button"
                aria-expanded={n.chevron.open}
                title={n.chevron.title}
                onClick={(e) => {
                  e.stopPropagation();
                  n.chevron!.onToggle();
                }}
              >
                {CHEV_SVG}
                {n.chevron.badge ? <i className="nbdg" title={t("v62.navErrBelow")} /> : null}
              </span>
            ) : null}
          </span>
        </div>
        {kids}
      </Fragment>
    );
  };

  const segBody = (seg: TraceSeg): NavNode[] => {
    // AGT 根 + 直属 EVT（message.user 等；推理 event 归到轮里，不在这层）。
    // 正常态只列顶层 turn；搜索态打平，命中的 agent 全部平铺，与之前一致
    const allAgents = seg.spans.filter((s) => s.span_type === "agent");
    const agents = matches
      ? allAgents.filter((s) => matches.has(s.span_id))
      : seg.topAgents;
    const evtParents = new Set((matches ? allAgents : seg.topAgents).map((s) => s.span_id));

    // depth-1 兄弟列表：根下直属 EVT → 各轮 GEN → 栏尾终点行（搜索态不加，
    // 平铺行为不动）。树线的「是否末行」就在这个列表上算
    const l1: NavNode[] = [];
    for (const s of seg.spans) {
      if (s.span_type !== "event" || isThought(s)) continue;
      if (!s.parent_span_id || !evtParents.has(s.parent_span_id)) continue;
      if (matches && !matches.has(s.span_id)) continue;
      l1.push({
        key: s.span_id,
        spanId: s.span_id,
        depth: 1,
        icon: "evt",
        name: s.name,
        errRed: errKind.get(s.span_id) === "primary",
        dur: durMeta(durOf(s)),
        kids: [],
        kidsOpen: true,
        kidsAnimated: false,
      });
    }
    const rounds = (seg.rounds ?? []).filter((r) => roundVisible(r, seg.childTurns));
    for (const r of rounds) l1.push(genNode(r, seg.childTurns, 0));
    const endMs = segEndMs(seg);
    if (!matches && endMs != null && l1.length > 0) {
      l1.push({
        key: `end-${seg.traceId}`,
        depth: 1,
        icon: "end",
        name: `${t("v62.navEnd")} · ${fmtClock(endMs)}`,
        quiet: true,
        kids: [],
        kidsOpen: true,
        kidsAnimated: false,
      });
    }

    // 碎片 trace 没有 agent：depth-1 行就是顶层
    if (!agents.length) return l1;

    const rootNode = (a: SpanSummary, kids: NavNode[]): NavNode => ({
      key: a.span_id,
      spanId: a.span_id,
      depth: 0,
      icon: "agt",
      name: a.name,
      strong: true,
      errRed: errKind.get(a.span_id) === "primary",
      dur: durMeta(durOf(a)),
      kids,
      kidsOpen: true,
      kidsAnimated: false,
      stub: kids.length > 0,
    });

    // 搜索态(平铺):根列表可能混入命中的子 turn 根(opencode.turn 同名)
    // —— 直属 EVT/轮次在数据上只归属于顶层 turn,只挂到最后一个顶层根
    // 下面;其余根渲染成无子根行。一个顶层根都没命中时,l1 整列平铺在
    // 根行之后(与旧版平铺行为一致)
    if (matches) {
      const topIds = new Set(seg.topAgents.map((a) => a.span_id));
      let carrier = -1;
      agents.forEach((a, i) => {
        if (topIds.has(a.span_id)) carrier = i;
      });
      const roots = agents.map((a, i) => rootNode(a, i === carrier ? l1 : []));
      return carrier >= 0 ? roots : [...roots, ...l1];
    }

    // 正常态:行按 parent 链挂回自己所属的 turn 根 —— derive.ts 的「重复
    // dispatch 降级为顶层」与插件丢 task span 的回退都会造出多个顶层根,
    // 整列挂到最后一个根会让主 turn 根渲染成空行。挂不上的两种情形
    // (孤儿 span、段级终点行)由 rootBuckets 兜底到最后一个根
    const buckets = rootBuckets(seg, l1);
    return agents.map((a) => rootNode(a, buckets.get(a.span_id) ?? []));
  };

  // 「没有匹配」要从真实渲染出来的行算 —— 一个命中了不可渲染 span
  // （chain/embedding 等结构噪声）的查询，不该把空态提示吞掉
  const bodies = segs.map((seg) => ({ seg, nodes: segBody(seg) }));
  const anyRows = matches == null || bodies.some((b) => b.nodes.length > 0);

  return (
    <div className="v62-nav">
      <div className="v62-nav__search">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("v62.searchPh")}
          aria-label={t("v62.searchAria")}
        />
      </div>
      <div className="v62-nav__list">
        {bodies.map(({ seg, nodes }) => {
          const st = segNavStats(seg, errKind);
          const meta = t("v62.traceMeta", {
            r: st.rounds,
            s: st.steps,
            ru: roundsUnit(t, st.rounds),
            su: stepsUnit(t, st.steps),
          });
          const metaTitle =
            meta +
            (st.mainModel ? ` · ${t("v62.traceModelK")} ${st.mainModel}` : "") +
            (st.firstIn != null || st.lastIn != null
              ? ` · ${st.firstIn != null ? fmtTok(st.firstIn) : "—"}→${
                  st.lastIn != null ? fmtTok(st.lastIn) : "—"
                } tok`
              : "");
          return (
            <div key={seg.traceId}>
              <div className="v62-nav__trace">
                <div className="v62-nav__trace-l1">
                  <span className="v62-nav__trace-tag">TRACE</span>
                  <span className="v62-nav__trace-id">{short(seg.traceId)}</span>
                  {st.fails > 0 ? (
                    <span className="v62-nav__fail">
                      {t("v62.navFails", { n: st.fails })}
                    </span>
                  ) : null}
                </div>
                {/* 栏窄时第二行会省略号截断,title 兜底完整文本 */}
                <div className="v62-nav__trace-l2" title={metaTitle}>
                  {meta}
                  {st.mainModel ? (
                    <>
                      {" · "}
                      {t("v62.traceModelK")} <span className="mono">{st.mainModel}</span>
                    </>
                  ) : null}
                  {st.firstIn != null || st.lastIn != null ? (
                    <>
                      {" · "}
                      <span className="mono">
                        {st.firstIn != null ? fmtTok(st.firstIn) : "—"}→
                        {st.lastIn != null ? fmtTok(st.lastIn) : "—"} tok
                      </span>
                    </>
                  ) : null}
                </div>
              </div>
              {nodes.map((n, i) => renderNode(n, i === nodes.length - 1, []))}
            </div>
          );
        })}
        {!anyRows ? <div className="nfold">{t("v62.searchNone")}</div> : null}
      </div>
    </div>
  );
}
