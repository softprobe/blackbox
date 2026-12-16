/**
 * Session 详情页 v6.2：三栏 —— 结构导航 / 对话回放 / 选中 span 的证据。
 *
 * 设计稿：mockup/session-detail-redesign.html（v6.2）。
 * 派生算法全部在 derive.ts（有测试）：轮次归属（deriveRounds）、prompt 增
 * 量（promptDelta）、原发/冒泡错误（classifyErrors）、错误文本（extractError）。
 *
 * Session detail returns every span with attributes and events in one request.
 */

import { useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";

import type {
  ExplorerConfig,
  SpanDetail,
  Score,
  SessionDetail,
} from "./api";
import {
  classifyErrors,
  detectRetries,
  eventContent,
  idleGaps,
  isThought,
  parseJsonAttr,
  plainText,
  withTiming,
  type Round,
} from "./derive";
import { useT } from "./i18n";
import { buildCaseDraft } from "./caseDraft";
import { InspectorPane } from "./detail/InspectorPane";
import { NavColumn } from "./detail/NavColumn";
import { ReplayPane } from "./detail/ReplayPane";
import { WebReplayPane } from "./detail/WebReplayPane";
import { Sline } from "./detail/Sline";
import { buildSegments, CopyOnClick, roundOfSpan, ScoreButtons, type TraceSeg } from "./detail/shared";
import {
  coalesceHttpBodySpans,
  computeSessionPromptDeltas,
  effectiveSpanType,
  normalizeSpanPayload,
} from "./spanSemantics";
import { isArexReplaySpan } from "./spUnifiedTrace";
import "./detail/WebReplayPane.css";

type Props = {
  config: ExplorerConfig;
  session: SessionDetail;
  spans: SpanDetail[];
  selectedSpanId?: string;
  onSelect: (spanId: string) => void;
  onBack: () => void;
  /** 打开设置页(详情页不渲染全局 header,齿轮入口挪到 topbar 右端) */
  onOpenSettings: () => void;
  onSavedScore: (s: Score) => void | Promise<void>;
};

/** 一轮的推理正文（归属到本轮的 thought event，按正文去重） */
function thoughtsOf(round: Round, details: Map<string, SpanDetail>): string[] {
  const out: string[] = [];
  const genDetail = details.get(round.gen.span_id);
  if (genDetail) {
    for (const txt of normalizeSpanPayload(round.gen, genDetail).reasoningBlocks) {
      const trimmed = txt.trim();
      if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    }
  }
  for (const x of round.acts) {
    if (!isThought(x)) continue;
    const d = details.get(x.span_id);
    const normalizedTxt = d ? normalizeSpanPayload(x, d).reasoningText?.trim() : "";
    const txt =
      normalizedTxt ||
      (d
        ? plainText(
            parseJsonAttr<unknown>(d.attributes?.["sp.output"]) ?? d.attributes?.["sp.output"],
          ).trim()
        : "");
    if (txt && !out.includes(txt)) out.push(txt);
  }
  return out;
}

/** 左右边栏宽度：拖拽可调 + localStorage 记忆（key 风格沿用 lang 设置） */
const COLW = {
  nav: { key: "softprobe.explorer.navW.v1", dflt: 292, min: 200, max: 480 },
  read: { key: "softprobe.explorer.readW.v1", dflt: 400, min: 300, max: 720 },
} as const;
type ColWhich = keyof typeof COLW;

function loadColW(which: ColWhich): number {
  const c = COLW[which];
  try {
    const v = Number(localStorage.getItem(c.key));
    return Number.isFinite(v) && v >= c.min && v <= c.max ? v : c.dflt;
  } catch {
    return c.dflt;
  }
}

/** session id 头尾截断:尾部区分度高;完整 id 在 title / URL / RAW JSON */
function shortSid(sid: string): string {
  return sid.length > 24 ? `${sid.slice(0, 13)}…${sid.slice(-8)}` : sid;
}

export function SessionDetailView({
  config,
  session,
  spans,
  selectedSpanId,
  onSelect,
  onBack,
  onOpenSettings,
  onSavedScore,
}: Props) {
  const t = useT();
  /** 窄屏抽屉的关闭态；换选中时重新打开 */
  const [inspClosed, setInspClosed] = useState(false);
  /** Conversation vs web DOM recording in the center column */
  const [replayTab, setReplayTab] = useState<"conversation" | "web">("conversation");
  /** 左右边栏宽度（拖拽手柄调整，落定写 localStorage） */
  const [navW, setNavW] = useState(() => loadColW("nav"));
  const [readW, setReadW] = useState(() => loadColW("read"));

  /** 拖拽调栏宽：move 里只更新 state,落定才写 localStorage;read 栏拖的是左缘,向左拉变宽 */
  const startColDrag = (which: ColWhich) => (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const c = COLW[which];
    const startX = e.clientX;
    const startW = which === "nav" ? navW : readW;
    const sign = which === "nav" ? 1 : -1;
    const set = which === "nav" ? setNavW : setReadW;
    const clamp = (x: number) => Math.min(c.max, Math.max(c.min, startW + sign * (x - startX)));
    const onMove = (ev: MouseEvent) => set(clamp(ev.clientX));
    const onUp = (ev: MouseEvent) => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      const w = clamp(ev.clientX);
      set(w);
      try {
        localStorage.setItem(c.key, String(w));
      } catch {
        /* 隐私模式等写不进就静默 —— 宽度仍生效,只是不记忆 */
      }
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    document.body.style.cursor = "col-resize";
  };
  const [showReplaySpans, setShowReplaySpans] = useState(false);
  useEffect(() => {
    setShowReplaySpans(false);
  }, [session.session_id]);
  const coalesced = useMemo(() => coalesceHttpBodySpans(spans), [spans]);
  const replaySpanCount = useMemo(
    () =>
      coalesced.spans.filter((s) => isArexReplaySpan(s, coalesced.details.get(s.span_id))).length,
    [coalesced.spans, coalesced.details],
  );
  const effectiveSpans = useMemo(
    () =>
      showReplaySpans
        ? coalesced.spans
        : coalesced.spans.filter((s) => !isArexReplaySpan(s, coalesced.details.get(s.span_id))),
    [coalesced.spans, coalesced.details, showReplaySpans],
  );
  const details = coalesced.details;
  const sessionPromptDeltas = useMemo(
    () => computeSessionPromptDeltas(effectiveSpans, details),
    [effectiveSpans, details],
  );

  const errKind = useMemo(() => classifyErrors(effectiveSpans), [effectiveSpans]);
  const segs: TraceSeg[] = useMemo(
    () => buildSegments(effectiveSpans, details),
    [effectiveSpans, details],
  );
  const roundOf = useMemo(() => roundOfSpan(segs), [segs]);

  /** 导出按钮的已复制态（1.5s 后复位） */
  const [copied, setCopied] = useState<false | "ok" | "fail">(false);

  /** 连接点旁边的 hostname:裸绿点像装饰,配上 host 才是「状态」 */
  const connHost = useMemo(() => {
    try {
      return new URL(config.baseUrl).host;
    } catch {
      return "";
    }
  }, [config.baseUrl]);

  const primaries = useMemo(
    () =>
      effectiveSpans
        .filter((o) => errKind.get(o.span_id) === "primary")
        .sort((a, b) => Date.parse(a.start_time) - Date.parse(b.start_time)),
    [effectiveSpans, errKind],
  );
  const errLabel = (o: SpanDetail) => {
    const d = o;
    const name =
      normalizeSpanPayload(o, d).toolName ??
      d.attributes?.["gen_ai.tool.name"] ??
      o.name.replace(/^tool\./, "");
    const ctx = roundOf.get(o.span_id);
    if (!ctx) return name;
    if (ctx.childOf) {
      const sub = parseJsonAttr<{ subagent_type?: string }>(
        details.get(ctx.childOf.span_id)?.attributes?.["sp.input"],
      )?.subagent_type;
      return `${sub ? `@${sub}` : t("v62.subagentK")} #${ctx.round.index} ${name}`;
    }
    return `#${ctx.round.index} ${name}`;
  };

  const selectedSpan = useMemo(
    () => effectiveSpans.find((o) => o.span_id === selectedSpanId) ?? null,
    [effectiveSpans, selectedSpanId],
  );

  useEffect(() => {
    if (selectedSpan || !effectiveSpans.length) return;
    const pick =
      segs.flatMap((s) => s.topAgents)[0] ??
      effectiveSpans.find((o) => effectiveSpanType(o, details.get(o.span_id)) === "agent") ??
      effectiveSpans.find((o) => errKind.get(o.span_id) === "primary") ??
      effectiveSpans.find((o) => effectiveSpanType(o, details.get(o.span_id)) === "generation") ??
      effectiveSpans[0];
    if (pick) onSelect(pick.span_id);
  }, [selectedSpan, effectiveSpans, details, segs, errKind, onSelect]);

  // 换选中时抽屉重新打开
  useEffect(() => setInspClosed(false), [selectedSpanId]);

  /** 选中并滚到中栏对应位置（sline 的失败链接、左 nav、累积条共用） */
  const jump = (spanId: string) => {
    setInspClosed(false);
    onSelect(spanId);
    requestAnimationFrame(() => {
      document
        .querySelector(`[data-v62-span="${CSS.escape(spanId)}"]`)
        ?.scrollIntoView({ block: "center", behavior: "smooth" });
    });
  };

  // inspector 上下文：所属轮、上一轮的 prompt（增量比对）、本轮推理。
  // ctx.rounds 是这轮所在的轮次列表 —— 子 turn 的轮在自己的列表里找上一轮，
  // 拿父会话的轮次比增量会把两个对话的历史搅在一起
  const selCtx = selectedSpan ? (roundOf.get(selectedSpan.span_id) ?? null) : null;
  const selRound = selCtx?.round ?? null;

  /** 选中轮在子 turn 里时的归属前缀(@子 agent 名)—— 子 turn 的轮次编号是
   *  子 turn 内部的,inspector 的标题与判定区要带上前缀才不与父会话同号轮
   *  混淆(判定是唯一落库动作)。与顶栏 errLabel 同一解析口径 */
  const selChildLabel = useMemo(() => {
    const dispatch = selCtx?.childOf;
    if (!dispatch) return null;
    const sub = parseJsonAttr<{ subagent_type?: string }>(
      details.get(dispatch.span_id)?.attributes?.["sp.input"],
    )?.subagent_type;
    return sub ? `@${sub}` : t("v62.subagentK");
  }, [selCtx, details, t]);
  const prevPromptMsgs = useMemo(() => {
    if (!selCtx) return null;
    const idx = selCtx.rounds.findIndex((r) => r.gen.span_id === selCtx.round.gen.span_id);
    if (idx <= 0) return null;
    const prev = details.get(selCtx.rounds[idx - 1]!.gen.span_id);
    return prev ? eventContent(prev, "gen_ai.content.prompt") : null;
  }, [selCtx, details]);

  /** 选中的 span 是否是某棵子 turn 的 dispatch —— inspector 的缺口注记要用 */
  const selChildTraced = useMemo(() => {
    if (!selectedSpan) return false;
    return segs.some((seg) => seg.childTurns.has(selectedSpan.span_id));
  }, [segs, selectedSpan]);


  /**
   * 导出评估用例草稿：把观察到的事实（初始 prompt、工具磁带、最终输出、
   * 重试、未观测时间）打包成 JSON 文本，交给顶栏的复制按钮。
   * 刻意不生成断言 —— 见 caseDraft.ts 头部说明。
   */
  const exportCaseDraft = useMemo(() => {
    return () =>
      JSON.stringify(
        buildCaseDraft({
          session,
          spans: effectiveSpans,
          details,
          retries: detectRetries(effectiveSpans),
          unobservedMs: idleGaps(withTiming(effectiveSpans)).reduce(
            (n, g) => n + g.durationMs,
            0,
          ),
          now: new Date().toISOString(),
        }),
        null,
        2,
      );
  }, [session, effectiveSpans, details]);

  return (
    <div className="v62">
      {/* 顶栏一行装完:导航 + sid + 元数据 | 操作组(失败入口/导出/判定/设置)。
          元数据段(Sline)是中间弹性段,空间不够先压缩省略;操作组是一个
          不可拆的整体,实在放不下才整组换到第二行,绝不留孤立的齿轮 */}
      <div className="v62-topbar">
        <button className="v62-topbar__back" onClick={onBack}>
          {t("v62.back")}
        </button>
        <CopyOnClick text={session.session_id} className="v62-topbar__sid mono">
          {shortSid(session.session_id)}
        </CopyOnClick>
        <Sline session={session} spans={effectiveSpans} segs={segs} />
        <span className="v62-topbar__acts">
          {replaySpanCount > 0 ? (
            <button
              type="button"
              className={`btn btn--sm trace-replay-toggle${showReplaySpans ? " is-active" : ""}`}
              aria-pressed={showReplaySpans}
              onClick={() => setShowReplaySpans((v) => !v)}
            >
              {showReplaySpans
                ? t("psd.hideReplay", { n: replaySpanCount })
                : t("psd.showReplay", { n: replaySpanCount })}
            </button>
          ) : null}
          {primaries.length ? (
            <span className="v62-topbar__errs">
              {t("v62.errLinks", { n: primaries.length })}
              {primaries.map((o, i) => (
                <span key={o.span_id}>
                  {i > 0 ? " · " : ""}
                  <a className="v62-lk" onClick={() => jump(o.span_id)}>
                    {errLabel(o)}
                  </a>
                </span>
              ))}
            </span>
          ) : null}
          <button
            type="button"
            className="v62-topbar__export"
            title={t("v62.exportDraftHint")}
            onClick={() => {
              const flash = (v: "ok" | "fail") => {
                setCopied(v);
                window.setTimeout(() => setCopied(false), 1500);
              };
              void navigator.clipboard
                .writeText(exportCaseDraft())
                .then(() => flash("ok"))
                .catch(() => flash("fail"));
            }}
          >
            {copied === "fail"
              ? t("common.copyFailed")
              : copied
                ? t("common.copied")
                : t("v62.exportDraft")}
          </button>
          <span className="v62-topbar__judge">
            <ScoreButtons
              config={config}
              scope={{ sessionId: session.session_id, traceId: segs[0]?.traceId }}
              scores={session.scores ?? []}
              onSaved={onSavedScore}
            />
          </span>
          <span className="v62-topbar__conn" title={config.baseUrl}>
            <i aria-hidden />
            {connHost ? <em>{connHost}</em> : null}
          </span>
          <button
            className="btn btn--sm btn--ghost"
            title={t("nav.settings")}
            onClick={onOpenSettings}
          >
            ⚙
          </button>
        </span>
      </div>

      <div
        className="v62-main"
        style={{ "--nav-w": `${navW}px`, "--read-w": `${readW}px` } as React.CSSProperties}
      >
        <NavColumn
          segs={segs}
          details={details}
          errKind={errKind}
          selectedSpanId={selectedSpanId}
          onSelect={jump}
        />
        {/* 栏宽拖拽手柄:绝对定位骑在栏缝上,不占 grid 格子;窄屏抽屉模式 CSS 隐藏 */}
        <div
          className="v62-colres"
          style={{ left: navW - 3 }}
          onMouseDown={startColDrag("nav")}
          aria-hidden
        />

        {selectedSpan ? (
          <div className="v62-inspwrap" data-closed={inspClosed || undefined}>
            <div className="v62-scrim" onClick={() => setInspClosed(true)} aria-hidden />
            <InspectorPane
              config={config}
              span={selectedSpan}
              detail={details.get(selectedSpan.span_id) ?? selectedSpan}
              round={selRound}
              prevPromptMsgs={prevPromptMsgs}
              promptDeltaResult={sessionPromptDeltas.get(selectedSpan.span_id) ?? null}
              thoughts={selRound ? thoughtsOf(selRound, details) : []}
              sessionId={session.session_id}
              scores={session.scores ?? []}
              onSavedScore={onSavedScore}
              onClose={() => setInspClosed(true)}
              childTraced={selChildTraced}
              childOfLabel={selChildLabel}
            />
          </div>
        ) : (
          <div className="v62-inspwrap">
            <div className="v62-insp">
              <div className="v62-insp__b">
                <p className="v62-dim">{t("v62.noSel")}</p>
              </div>
            </div>
          </div>
        )}

        <div className="v62-replaycol">
          <div className="v62-replaytabs">
            <div className="seg" role="tablist" aria-label={t("v62.tablistAria")}>
              <button
                type="button"
                role="tab"
                className="seg__item"
                data-active={replayTab === "conversation" || undefined}
                aria-selected={replayTab === "conversation"}
                aria-pressed={replayTab === "conversation"}
                onClick={() => setReplayTab("conversation")}
              >
                {t("v62.tabConversation")}
              </button>
              <button
                type="button"
                role="tab"
                className="seg__item"
                data-active={replayTab === "web" || undefined}
                aria-selected={replayTab === "web"}
                aria-pressed={replayTab === "web"}
                onClick={() => setReplayTab("web")}
              >
                {t("v62.tabWebReplay")}
              </button>
            </div>
          </div>
          {replayTab === "conversation" ? (
            <ReplayPane
              segs={segs}
              details={details}
              errKind={errKind}
              selectedSpanId={selectedSpanId}
              onSelect={jump}
              totals={{ tokens: session.total_tokens, cost: session.total_cost }}
            />
          ) : (
            <WebReplayPane config={config} session={session} />
          )}
        </div>
        <div
          className="v62-colres"
          style={{ right: readW - 3 }}
          onMouseDown={startColDrag("read")}
          aria-hidden
        />
      </div>
    </div>
  );
}
