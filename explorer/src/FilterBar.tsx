/**
 * 列表页筛选栏。
 *
 * 单行布局 + 两个 popover（时间、筛选）。设计经 Kimi 与独立子 agent 对照后裁决，
 * 竞品数值见 design/list-and-shell.md §3。
 *
 * 两个关键取舍：
 * - 不做条件构建器/DSL：服务端只有 5 个参数且全是 AND 等值连接，没有
 *   `>` `<` `contains` `OR` 可映射，抄来的运算符菜单是空头支票。
 * - 不自绘日历：datetime-local 原生带日历+时钟，零成本。
 */

import { useEffect, useRef, useState } from "react";

import type { NamedPreset, SearchFilters } from "./api";
import { useT, type TKey } from "./i18n";
import { SESSION_RANGES, fromLocalInput, toLocalInput } from "./sessionRange";

const RANGES = SESSION_RANGES.map((r) => ({
  key: r.key,
  labelKey: `range.${r.key}` as TKey,
  ms: "ms" in r ? r.ms : null,
}));

export type StatusFilter = "all" | "errors" | "clean";

type Props = {
  /** 服务端能否按状态过滤。false 时状态筛选只作用于已加载的行 */
  serverSide: boolean;
  presets: NamedPreset[];
  onApplyPreset: (p: NamedPreset) => void;
  onSavePreset: (name: string) => void;
  filters: SearchFilters;
  setFilters: (fn: (f: SearchFilters) => SearchFilters) => void;
  status: StatusFilter;
  setStatus: (s: StatusFilter) => void;
  loading: boolean;
  /** 应用完服务端筛选与搜索、但未按状态过滤的结果，用于分段上的计数 */
  counts: { all: number; errors: number; clean: number };
  onSearch: () => void;
  onReset: () => void;
};

function rangeIso(key: string) {
  return { range: key, from: "", to: "" };
}

function activeRange(f: SearchFilters) {
  if (f.range && SESSION_RANGES.some((r) => r.key === f.range)) {
    return RANGES.find((r) => r.key === f.range) ?? null;
  }
  const span = Date.parse(f.to) - Date.parse(f.from);
  if (!Number.isFinite(span)) return null;
  return RANGES.find((r) => r.ms != null && Math.abs(r.ms - span) < 60_000) ?? null;
}

/** 自定义区间的徽章：<24h 显小时，否则显天 */
function spanBadge(f: SearchFilters): string {
  const ms = Date.parse(f.to) - Date.parse(f.from);
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  const h = ms / 3_600_000;
  return h < 24 ? `${h.toFixed(1).replace(/\.0$/, "")}h` : `${(h / 24).toFixed(1).replace(/\.0$/, "")}d`;
}

function usePopover(): [boolean, (v: boolean) => void, React.RefObject<HTMLDivElement>] {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return [open, setOpen, ref];
}

export function FilterBar({
  serverSide,
  presets, onApplyPreset, onSavePreset,
  filters, setFilters, status, setStatus, loading, counts, onSearch, onReset,
}: Props) {
  const t = useT();
  const [viewOpen, setViewOpen, viewRef] = usePopover();
  const [viewName, setViewName] = useState("");
  const [timeOpen, setTimeOpen, timeRef] = usePopover();
  const [filterOpen, setFilterOpen, filterRef] = usePopover();

  const range = activeRange(filters);
  const serverFilterCount =
    (filters.sessionId ? 1 : 0) + (filters.traceId ? 1 : 0) +
    (filters.modelName ? 1 : 0) + (filters.userId ? 1 : 0);

  // 时间不进 chips —— 它在触发器上已完整可见，且是必填参数，移不掉
  const chips: Array<{ k: string; label: string; clear: () => void }> = [];
  if (filters.sessionId)
    chips.push({ k: "s", label: `session=${filters.sessionId}`, clear: () => setFilters((f) => ({ ...f, sessionId: "" })) });
  if (filters.traceId)
    chips.push({ k: "t", label: `trace=${filters.traceId}`, clear: () => setFilters((f) => ({ ...f, traceId: "" })) });
  if (filters.modelName)
    chips.push({ k: "m", label: `model=${filters.modelName}`, clear: () => setFilters((f) => ({ ...f, modelName: "" })) });
  if (filters.userId)
    chips.push({ k: "u", label: `user=${filters.userId}`, clear: () => setFilters((f) => ({ ...f, userId: "" })) });

  const inlineChips = chips.slice(0, 3);
  const overflow = chips.length - inlineChips.length;

  return (
    <div className="fb">
      <form className="fb__bar" onSubmit={(e) => { e.preventDefault(); onSearch(); }}>
        {/* 视图放最左：Langfuse / LangSmith / Braintrust 都在这个位置 ——
            视图会覆盖右侧全部条件，左→右读起来是「先选视图，再收窄」 */}
        <div className="fb__pop-wrap" ref={viewRef}>
          <button type="button" className="btn btn--ghost" aria-expanded={viewOpen}
            onClick={() => setViewOpen(!viewOpen)}>{t("fb.views")} ▾</button>
          {viewOpen ? (
            <div className="pop pop--views" role="dialog" aria-label={t("fb.viewsAria")}>
              {presets.length ? presets.map((p) => (
                <button key={p.name} type="button" className="pop__view"
                  onClick={() => { onApplyPreset(p); setViewOpen(false); }}>
                  {p.name}
                </button>
              )) : <p className="pop__hint">{t("fb.noViews")}</p>}
              <div className="pop__sep" />
              <div className="pop__foot">
                <input className="input" value={viewName} placeholder={t("fb.viewName")}
                  onChange={(e) => setViewName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && viewName.trim()) {
                      e.preventDefault();
                      onSavePreset(viewName.trim());
                      setViewName("");
                      setViewOpen(false);
                    }
                  }} />
                <button type="button" className="btn btn--sm" disabled={!viewName.trim()}
                  onClick={() => { onSavePreset(viewName.trim()); setViewName(""); setViewOpen(false); }}>
                  {t("fb.save")}
                </button>
              </div>
              <p className="pop__hint">{t("fb.viewsHint")}</p>
            </div>
          ) : null}
        </div>

        {/* 时间：触发器 + popover。竞品无一例外都是这个形态 —— 常驻分段按钮
            既占宽度又表达不了自定义区间 */}
        <div className="fb__pop-wrap" ref={timeRef}>
          <button type="button" className="btn fb__time" aria-expanded={timeOpen}
            title={range ? range.key : `${filters.from} → ${filters.to}`}
            onClick={() => setTimeOpen(!timeOpen)}>
            <span className="fb__time-badge mono">{range?.key ?? spanBadge(filters)}</span>
            <span>{range ? t(range.labelKey) : t("fb.custom")}</span>
            <span className="fb__chev" aria-hidden>▾</span>
          </button>

          {timeOpen ? (
            <div className="pop pop--time" role="dialog" aria-label={t("fb.timeAria")}>
              <div className="pop__grid">
                {RANGES.map((r) => (
                  <button key={r.key} type="button" className="pop__cell"
                    aria-pressed={range?.key === r.key}
                    onClick={() => { setFilters((f) => ({ ...f, ...rangeIso(r.key) })); setTimeOpen(false); }}>
                    {r.key}
                  </button>
                ))}
              </div>
              <div className="pop__sep" />
              <label className="fb__field">
                <span>{t("fb.from")}</span>
                <input className="input input--mono" type="datetime-local"
                  value={toLocalInput(filters.from)}
                  onChange={(e) => setFilters((f) => ({ ...f, range: "", from: fromLocalInput(e.target.value) }))} />
              </label>
              <label className="fb__field">
                <span>{t("fb.to")}</span>
                <input className="input input--mono" type="datetime-local"
                  value={toLocalInput(filters.to)}
                  onChange={(e) => setFilters((f) => ({ ...f, range: "", to: fromLocalInput(e.target.value) }))} />
              </label>
              <p className="pop__hint">{t("fb.freezeHint")}</p>
            </div>
          ) : null}
        </div>

        {/* 状态：留在主行。纯客户端过滤、即时生效零请求 —— 这是竞品的服务端
            筛选给不了的，埋进 popover 是自弃优势 */}
        <div className="seg" role="group" aria-label={t("fb.statusAria")}>
          {([["all", t("fb.all"), counts.all], ["errors", t("fb.errors"), counts.errors], ["clean", t("fb.clean"), counts.clean]] as Array<
            [StatusFilter, string, number]
          >).map(([k, label, n]) => (
            <button key={k} type="button" className="seg__item"
              aria-pressed={status === k} onClick={() => setStatus(k)}>
              {label}
              <span className="seg__count mono">{n}</span>
            </button>
          ))}
          {/* 只在降级到客户端聚合时才挂 —— 服务端 sessions/search 支持
              has_errors，那条路径下这个限制不存在 */}
          {!serverSide ? (
            <span className="badge fb__local" title={t("fb.localTitle")}>
              {t("fb.local")}
            </span>
          ) : null}
        </div>

        <label className="fb__search">
          <span aria-hidden>⌕</span>
          <input className="input" type="search" value={filters.query}
            placeholder={counts.all ? t("fb.searchIn", { n: counts.all }) : t("fb.searchFirst")}
            aria-label={t("fb.searchAria")}
            onChange={(e) => setFilters((f) => ({ ...f, query: e.target.value }))} />
        </label>

        {/* 筛选：固定表单 popover。字段集固定只有 4 个，比「每行先选字段」的
            构建器少一次点击且零歧义 */}
        <div className="fb__pop-wrap" ref={filterRef}>
          <button type="button" className="btn" aria-expanded={filterOpen}
            title={t("fb.filtersTitle")}
            onClick={() => setFilterOpen(!filterOpen)}>
            {t("fb.filters")}
            {serverFilterCount ? <span className="fb__count">{serverFilterCount}</span> : null}
          </button>

          {filterOpen ? (
            <div className="pop pop--filter" role="dialog" aria-label={t("fb.filtersAria")}>
              {([["Session ID", "sessionId"], ["Trace ID", "traceId"], ["Model", "modelName"], ["User ID", "userId"]] as Array<
                [string, keyof SearchFilters]
              >).map(([label, key]) => (
                <label key={key} className="fb__field fb__field--col">
                  <span>{label}</span>
                  <input className="input input--mono" value={filters[key]}
                    onChange={(e) => setFilters((f) => ({ ...f, [key]: e.target.value }))} />
                </label>
              ))}

              <div className="pop__foot">
                <button type="button" className="btn btn--sm btn--ghost" onClick={onReset}>{t("fb.clearAll")}</button>
                <span className="pop__hint">{t("fb.applyHint")}</span>
              </div>
            </div>
          ) : null}
        </div>

        <button className="btn btn--primary" type="submit" disabled={loading}>
          {loading ? t("fb.searching") : t("fb.search")}
        </button>
      </form>

      {chips.length ? (
        <div className="fb__chips">
          {inlineChips.map((c) => (
            <button key={c.k} type="button" className="fb__chip" onClick={c.clear}>
              <span aria-hidden>×</span> {c.label}
            </button>
          ))}
          {overflow > 0 ? (
            <button type="button" className="fb__chip" onClick={() => setFilterOpen(true)}>
              +{overflow} ▾
            </button>
          ) : null}
          <button type="button" className="fb__chip fb__chip--clear" onClick={onReset}>{t("fb.clearAll")}</button>
        </div>
      ) : null}
    </div>
  );
}
