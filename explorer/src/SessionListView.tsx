/**
 * Sessions 列表。
 *
 * 规格见 apps/explorer/design/list-and-shell.md，字段全部来自
 * SessionSummary（见 design/data-facts.md §1）。
 */

import React, { useMemo, useState } from "react";

import type { SessionSummary } from "./api";
import { absoluteTime, relativeTime, useLang, useT, type T } from "./i18n";

export type SortKey = "start_time" | "error_count" | "duration" | "total_tokens" | "total_cost";

/** session id 很长且两端都有信息量，中间截断比尾部截断可读。
    所有行用同一条规则（保头 12 + 尾 8，单元格 title 给全值）——
    短 id 不足长度自然显示全值，这本身就是规则的一部分 */
function midTruncate(id: string, head = 12, tail = 8): string {
  if (id.length <= head + tail + 1) return id;
  return `${id.slice(0, head)}…${id.slice(-tail)}`;
}

function fmtDuration(start: string, end?: string | null): string {
  if (!end) return "—";
  const ms = Date.parse(end) - Date.parse(start);
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(2)}s`;
  return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
}

/** 0 在这里等价于「没采到」，显示 0 会被误读成真实测量值 */
function fmtNum(n?: number | null): string {
  if (n == null || n === 0) return "—";
  return n.toLocaleString();
}

function fmtCost(n?: number | null): string {
  if (n == null || n === 0) return "—";
  return `$${n.toFixed(4)}`;
}

type Props = {
  items: SessionSummary[];
  /** 结果集是否被单次查询上限截断 —— 决定排序是否只覆盖部分数据 */
  truncated: boolean;
  onOpen: (sessionId: string) => void;
  onRefresh: () => void;
  loading: boolean;
  /** 密度提到 App 层 —— 设置页也要改它，两处各存一份必然不同步 */
  dense: boolean;
  onDenseChange: (v: boolean) => void;
  /** 服务端游标还在 —— 还有下一页可追加；undefined = 没有更多或降级路径 */
  onLoadMore?: () => void;
};

const HIDDEN_KEY = "softprobe.explorer.hiddenCols.v1";

type Column = {
  key: string;
  label: string;
  sort?: SortKey;
  num?: boolean;
  title?: string;
  /** 固定列宽：auto layout 下 text-overflow 永不触发，列宽还会随数据跳。
      总和 1160px —— 1440 视口去掉壳内边距后 11 列全量放得下，
      COST（最后一列）不被裁；更窄时由 .sl__scroll 横向滚动接管 */
  width: number;
};

/** 表头词汇是 list-and-shell.md §2.2 的硬性规定：zh 保持中英混排原样，
    en 只翻三个中文表头（开始时间/结果/耗时），其余沿用文档的英文写法 */
function columnDefs(t: T): Column[] {
  return [
    { width: 196, key: "session", label: "SESSION" },
    { width: 140, key: "start", label: t("col.start"), sort: "start_time" },
    { width: 140, key: "agent", label: "AGENT" },
    { width: 100, key: "user", label: "USER" },
    { width: 124, key: "model", label: "MODEL" },
    { width: 88, key: "result", label: t("col.result"), sort: "error_count" },
    { width: 64, key: "steps", label: "STEPS", num: true },
    { width: 52, key: "trc", label: "TRC", num: true, title: t("col.trcTitle") },
    { width: 80, key: "dur", label: t("col.dur"), sort: "duration", num: true },
    { width: 88, key: "tokens", label: "TOKENS", sort: "total_tokens", num: true },
    { width: 88, key: "cost", label: "COST", sort: "total_cost", num: true },
  ];
}

export function SessionListView({ items, truncated, onOpen, onRefresh, loading, dense, onDenseChange, onLoadMore }: Props) {
  const { lang } = useLang();
  const t = useT();
  const COLUMNS = useMemo(() => columnDefs(t), [t]);
  const [hidden, setHidden] = useState<Set<string>>(() => {
    try { return new Set(JSON.parse(localStorage.getItem(HIDDEN_KEY) ?? "[]")); } catch { return new Set(); }
  });
  const [colsOpen, setColsOpen] = useState(false);

  const toggleCol = (key: string) =>
    setHidden((prev) => {
      const next = new Set(prev);
      next.has(key) ? next.delete(key) : next.add(key);
      localStorage.setItem(HIDDEN_KEY, JSON.stringify([...next]));
      return next;
    });
  const toggleDense = () => onDenseChange(!dense);
  const visible = COLUMNS.filter((c) => !hidden.has(c.key));
  const [sortKey, setSortKey] = useState<SortKey>("start_time");
  const [desc, setDesc] = useState(true);
  // roving tabindex：只有当前行在 Tab 序列里，行间用 j/k 或方向键移动。
  // 每行都可 Tab 的话，128 行就是 128 个 tab stop，等于把键盘用户挡在门外
  const [cursor, setCursor] = useState(0);

  // 排序只在「非时间排序」且「结果被截断」时才是局部的
  const partialSort = truncated && sortKey !== "start_time";

  const sorted = useMemo(() => {
    // null 表示「没采到」，与 0 不同，两个排序方向都必须沉底
    const value = (s: SessionSummary): number | null => {
      switch (sortKey) {
        case "error_count":
          return s.error_count;
        case "duration":
          return s.end_time ? Date.parse(s.end_time) - Date.parse(s.start_time) : null;
        case "total_tokens":
          return s.total_tokens ? s.total_tokens : null;
        case "total_cost":
          return s.total_cost ? s.total_cost : null;
        default:
          return Date.parse(s.start_time);
      }
    };
    return [...items].sort((a, b) => {
      const va = value(a);
      const vb = value(b);
      if (va === null && vb === null) return 0;
      if (va === null) return 1;
      if (vb === null) return -1;
      return desc ? vb - va : va - vb;
    });
  }, [items, sortKey, desc, partialSort]);

  const toggleSort = (key: SortKey) => {
    if (key === sortKey) setDesc((v) => !v);
    else {
      setSortKey(key);
      setDesc(true);
    }
  };

  return (
    <div className="sl">
      <div className="sl__summary">
        <span>
          {t("sl.summaryPre")}
          <strong>
            {items.length}
            {/* 截断时加号出现在人眼真正落点上，比任何前缀都管用 */}
            {truncated ? "+" : ""}
          </strong>
          {t("sl.summaryPost")}
        </span>
        <span className="sl__summary-dim">
          {t("sl.summaryDim", {
            e: items.filter((s) => s.error_count > 0).length,
            t: fmtNum(items.reduce((n, s) => n + (s.total_tokens ?? 0), 0)),
          })}
        </span>
        <span className="fb__spacer" />
        <button className="btn btn--sm btn--ghost" onClick={onRefresh} disabled={loading}
          title={t("sl.refresh")}>↻</button>
        <button className="btn btn--sm btn--ghost" onClick={toggleDense}
          aria-pressed={dense} title={t("sl.density")}>{dense ? "▤" : "▥"}</button>
        <div className="fb__pop-wrap">
          <button className="btn btn--sm btn--ghost" aria-expanded={colsOpen}
            onClick={() => setColsOpen((v) => !v)}>
            {t("sl.cols", { v: visible.length, t: COLUMNS.length })}
          </button>
          {colsOpen ? (
            <div className="pop pop--cols" role="dialog" aria-label={t("sl.colsAria")}>
              {/* 必须遍历 COLUMNS 而不是 visible —— 后者只含当前可见列，
                  勾掉一列它就从这个面板里消失，再也没有入口勾回来，
                  而 hidden 已经写进了 localStorage，刷新也不恢复。 */}
              {COLUMNS.map((c) => (
                <label key={c.key} className="pop__check">
                  <input type="checkbox" checked={!hidden.has(c.key)}
                    onChange={() => toggleCol(c.key)} />
                  {c.label}
                </label>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      <div className="sl__scroll">
        <table className={`dt sl__table${dense ? " dt--compact" : ""}`}>
          <thead>
            <tr>
              {visible.map((c) => (
                <th
                  key={c.key}
                  className={`dt__head-cell${c.sort ? " dt__head-cell--sortable" : ""}${
                    c.num ? " dt__cell--num" : ""
                  }`}
                  title={c.title}
                  style={{ width: c.width }}
                  aria-sort={
                    c.sort
                      ? c.sort === sortKey
                        ? desc
                          ? "descending"
                          : "ascending"
                        : "none"
                      : undefined
                  }
                >
                  {c.sort ? (
                    <button
                      type="button"
                      className="sl__sort"
                      onClick={() => toggleSort(c.sort!)}
                      aria-describedby={partialSort && c.sort === sortKey ? "sl-partial" : undefined}
                    >
                      {c.label}
                      <span aria-hidden>{c.sort === sortKey ? (desc ? " ↓" : " ↑") : ""}</span>
                      {partialSort && c.sort === sortKey ? (
                        <span id="sl-partial" className="sl__partial">
                          {t("sl.partial", { n: items.length })}
                        </span>
                      ) : null}
                    </button>
                  ) : (
                    c.label
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sorted.map((s, i) => {
              const foldedN = s.folded_ids?.length ?? 0;
              // 单元格按 key 映射，再用 visible 过滤 —— 逐个 <td> 写条件会让
              // JSX 迅速不可读，也容易漏掉一个导致列错位
              const cells: Record<string, React.ReactNode> = {
                session: (
                  <td className="dt__cell dt__cell--id" title={s.session_id}>
                    <button type="button" className="sl__copy" title={t("sl.copy")}
                      aria-label={t("sl.copyAria", { id: s.session_id })}
                      onClick={(e) => {
                        e.stopPropagation();
                        navigator.clipboard?.writeText(s.session_id);
                        const el = e.currentTarget;
                        el.dataset.copied = t("sl.copied");
                        setTimeout(() => delete el.dataset.copied, 1200);
                      }}>⧉</button>
                    <a href={`?session=${encodeURIComponent(s.session_id)}`}
                      onClick={(e) => {
                        if (e.metaKey || e.ctrlKey || e.shiftKey) return;
                        e.preventDefault();
                        e.stopPropagation();
                        onOpen(s.session_id);
                      }}>{/* 折叠徽标要占位，id 多截一点给它让位（全值在 title） */
                        foldedN ? midTruncate(s.session_id, 9, 6) : midTruncate(s.session_id)}</a>
                    {/* 折叠必须看得见：本行吸收了子 agent 会话的计数，如实标出。
                        沿用表内 user_ids/models 的 +N 徽标惯例，含义写在 title */}
                    {foldedN ? (
                      <span className="badge" title={t("sl.foldedTitle", {
                        n: foldedN,
                        ids: s.folded_ids!.join(", "),
                      })}>+{foldedN}</span>
                    ) : null}
                  </td>
                ),
                start: (
                  /* 主行绝对时间 + 次行相对时间（§2.6）；title 给完整 ISO，可直接粘进 curl */
                  <td className="dt__cell dt__cell--time" title={s.start_time}>
                    {absoluteTime(s.start_time)}
                    <span className="sl__rel">{relativeTime(s.start_time, lang)}</span>
                  </td>
                ),
                agent: (
                  <td className={`dt__cell${s.agent_name ? "" : " dt__cell--dim"}`}>
                    {s.agent_name ?? "—"}
                  </td>
                ),
                user: (
                  <td className={`dt__cell${s.user_ids.length ? "" : " dt__cell--dim"}`}>
                    {s.user_ids.length ? (
                      <>
                        {s.user_ids[0]}
                        {s.user_ids.length > 1 ? (
                          <span className="badge" title={s.user_ids.join(", ")}>+{s.user_ids.length - 1}</span>
                        ) : null}
                      </>
                    ) : "—"}
                  </td>
                ),
                model: (
                  <td className={`dt__cell${s.models.length ? "" : " dt__cell--dim"}`}>
                    {s.models.length ? (
                      <>
                        <span className="badge">{s.models[0]}</span>
                        {s.models.length > 1 ? (
                          <span className="badge" title={s.models.join(", ")}>+{s.models.length - 1}</span>
                        ) : null}
                      </>
                    ) : "—"}
                  </td>
                ),
                result: (
                  <td className="dt__cell">
                    {s.error_count > 0 ? (
                      <span className="pill pill--error">
                        {s.error_count} error{s.error_count > 1 ? "s" : ""}
                      </span>
                    ) : (
                      <span className="pill"
                        title={t("common.okTitle")}>
                        OK
                      </span>
                    )}
                  </td>
                ),
                steps: <td className="dt__cell dt__cell--num">{s.span_count}</td>,
                trc: <td className="dt__cell dt__cell--num">{s.trace_count}</td>,
                dur: <td className="dt__cell dt__cell--num">{fmtDuration(s.start_time, s.end_time)}</td>,
                tokens: <td className="dt__cell dt__cell--num">{fmtNum(s.total_tokens)}</td>,
                cost: <td className="dt__cell dt__cell--num">{fmtCost(s.total_cost)}</td>,
              };

              return (
                <tr key={s.session_id} className="dt__row"
                  data-severity={s.error_count > 0 ? "error" : undefined}
                  tabIndex={i === cursor ? 0 : -1}
                  onFocus={() => setCursor(i)}
                  onClick={() => onOpen(s.session_id)}
                  onKeyDown={(e) => {
                    const move = (next: number) => {
                      e.preventDefault();
                      const clamped = Math.max(0, Math.min(sorted.length - 1, next));
                      setCursor(clamped);
                      const rows = e.currentTarget.parentElement?.children;
                      (rows?.[clamped] as HTMLElement | undefined)?.focus();
                    };
                    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(s.session_id); }
                    else if (e.key === "j" || e.key === "ArrowDown") move(i + 1);
                    else if (e.key === "k" || e.key === "ArrowUp") move(i - 1);
                    else if (e.key === "g") move(0);
                    else if (e.key === "G") move(sorted.length - 1);
                  }}>
                  {visible.map((c) => <React.Fragment key={c.key}>{cells[c.key]}</React.Fragment>)}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {onLoadMore ? (
        <div className="sl__more">
          <button className="btn btn--sm" onClick={onLoadMore} disabled={loading}>
            {t("sl.more")}
          </button>
        </div>
      ) : null}
    </div>
  );
}
