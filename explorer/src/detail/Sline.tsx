/**
 * v6.2 会话元数据段（sline）：嵌在顶栏中间的一段 —— 这条 session 是谁、
 * 跑了多久、花了多少。顶栏一行装完导航/元数据/操作,窄屏时本段整体换行。
 */

import type { SpanSummary, SessionDetail } from "../api";
import { roundsUnit, stepsUnit, tracesUnit, useT } from "../i18n";
import { fmtDur, fmtTok, segRoundTotal, type TraceSeg } from "./shared";

export function Sline({
  session,
  spans,
  segs,
}: {
  session: SessionDetail;
  spans: SpanSummary[];
  segs: TraceSeg[];
}) {
  const t = useT();

  const agent = spans.find((o) => o.span_type === "agent")?.name;
  const model = spans.find((o) => o.model_name)?.model_name;
  const t0 = spans.length
    ? Math.min(...spans.map((o) => Date.parse(o.start_time)))
    : null;
  const t1 = spans.reduce<number | null>((latest, o) => {
    if (!o.end_time) return latest;
    const ms = Date.parse(o.end_time);
    return latest == null || ms > latest ? ms : latest;
  }, null);
  // 规模口径:顶层 + 各子 turn 的轮次全算(子的嵌在 task 行下,不展开也该计入)
  const roundsTotal = segs.reduce((n, s) => n + segRoundTotal(s), 0);
  const traceCount = session.trace_count || segs.length;

  return (
    <span className="v62-topbar__meta">
      {/* agent 名是顶栏的视觉锚点:比周围元数据大一号;其余项「灰 label + 值」 */}
      {agent ? (
        <span className="v62-sline__item v62-sline__agent">
          <b>{agent}</b>
        </span>
      ) : null}
      {model ? (
        <span className="v62-sline__item">
          <span className="v62-k">{t("v62.modelK")}</span>
          <b className="mono">{model}</b>
        </span>
      ) : null}
      {t0 != null && t1 != null ? (
        <span className="v62-sline__item">
          <span className="v62-k">{t("v62.durK")}</span>
          <b>{fmtDur(t1 - t0)}</b>
        </span>
      ) : null}
      <span className="v62-sline__item">
        <b>{roundsTotal}</b> {roundsUnit(t, roundsTotal)} /{" "}
        <b>{spans.length}</b> {stepsUnit(t, spans.length)} ·{" "}
        <b>{traceCount}</b> {tracesUnit(t, traceCount)}
      </span>
      {session.total_tokens != null ? (
        <span className="v62-sline__item">
          <span className="v62-k">{t("v62.tokensK")}</span>
          <b>{fmtTok(session.total_tokens)}</b>
        </span>
      ) : null}
      {/* 0 与 null 同为「未计价」（与列表 fmtCost 同规约）—— $0.0000 会被读成「免费」 */}
      {session.total_cost != null && session.total_cost > 0 ? (
        <span className="v62-sline__item">
          <span className="v62-k">{t("v62.costK")}</span>
          <b>${session.total_cost.toFixed(4)}</b>
        </span>
      ) : null}
    </span>
  );
}
