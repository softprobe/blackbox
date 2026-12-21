/**
 * ⌘K 命令面板。
 *
 * session_id 不是筛选字段，是导航字段 —— 按 session_id 过滤 session 列表
 * 等于打开那个 session。所以「我手里有个 ID」这条路径归这里，
 * 不占筛选栏的位置。
 */

import { useEffect, useMemo, useRef, useState } from "react";

import type { SessionSummary } from "./api";
import { fmtErrors, useLang, useT } from "./i18n";
import { isTraceIdHex } from "./tempoApi";

type Props = {
  open: boolean;
  onClose: () => void;
  items: SessionSummary[];
  onOpenSession: (id: string) => void;
  onOpenTrace?: (traceId: string) => void;
  onNavigateTraces?: () => void;
  onToggleTheme: () => void;
  onShowShortcuts: () => void;
};

type Entry = { key: string; label: string; hint?: string; run: () => void };

export function CommandPalette({
  open,
  onClose,
  items,
  onOpenSession,
  onOpenTrace,
  onNavigateTraces,
  onToggleTheme,
  onShowShortcuts,
}: Props) {
  const { lang } = useLang();
  const t = useT();
  const [q, setQ] = useState("");
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQ("");
      setCursor(0);
      // 等 dialog 挂上再聚焦，否则 autoFocus 会在动画前抢焦点
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  const entries = useMemo<Entry[]>(() => {
    const term = q.trim();
    const out: Entry[] = [];

    // 直接粘一个 trace ID 或 session ID 进来是最高频用法，放最前
    const lower = term.toLowerCase();
    if (term && onOpenTrace && isTraceIdHex(lower)) {
      out.push({
        key: "goto-trace",
        label: t("cmd.gotoTrace", { id: lower }),
        hint: t("nav.traces"),
        run: () => onOpenTrace(lower),
      });
    }
    if (term) {
      out.push({ key: "goto-session", label: t("cmd.gotoSession", { id: term }), hint: t("cmd.direct"), run: () => onOpenSession(term) });
    }
    for (const s of items) {
      if (out.length > 12) break;
      const hay = [s.session_id, s.agent_name ?? "", ...s.user_ids, ...s.models].join(" ").toLowerCase();
      if (term && !hay.includes(lower)) continue;
      out.push({
        key: `s-${s.session_id}`,
        label: s.session_id,
        hint: [s.agent_name, s.error_count > 0 ? fmtErrors(s.error_count, lang) : null].filter(Boolean).join(" · "),
        run: () => onOpenSession(s.session_id),
      });
    }

    if (!term) {
      if (onNavigateTraces) {
        out.push({ key: "nav-traces", label: t("cmd.searchTraces"), hint: t("nav.group.inspect"), run: onNavigateTraces });
      }
      out.push({ key: "theme", label: t("cmd.theme"), run: onToggleTheme });
      out.push({ key: "keys", label: t("cmd.keys"), hint: "?", run: onShowShortcuts });
    }
    return out;
  }, [q, items, onOpenSession, onOpenTrace, onNavigateTraces, onToggleTheme, onShowShortcuts, t, lang]);

  if (!open) return null;

  const pick = (i: number) => {
    entries[i]?.run();
    onClose();
  };

  return (
    <div className="cmdk__scrim" onMouseDown={onClose}>
      <div className="cmdk" role="dialog" aria-modal="true" aria-label={t("cmd.aria")}
        onMouseDown={(e) => e.stopPropagation()}>
        <input
          ref={inputRef}
          className="cmdk__input"
          value={q}
          placeholder={t("cmd.placeholder")}
          onChange={(e) => { setQ(e.target.value); setCursor(0); }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") { e.preventDefault(); setCursor((c) => Math.min(c + 1, entries.length - 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setCursor((c) => Math.max(c - 1, 0)); }
            else if (e.key === "Enter") { e.preventDefault(); pick(cursor); }
            else if (e.key === "Escape") onClose();
          }}
        />
        <div className="cmdk__list">
          {entries.length ? (
            entries.map((it, i) => (
              <button key={it.key} className="cmdk__item" aria-selected={i === cursor}
                onMouseEnter={() => setCursor(i)} onClick={() => pick(i)}>
                <span className="cmdk__label mono">{it.label}</span>
                {it.hint ? <span className="cmdk__hint">{it.hint}</span> : null}
              </button>
            ))
          ) : (
            <p className="cmdk__empty">{t("cmd.empty")}</p>
          )}
        </div>
        <div className="cmdk__foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> {t("cmd.move")}</span>
          <span><kbd>⏎</kbd> {t("cmd.open")}</span>
          <span><kbd>esc</kbd> {t("cmd.close")}</span>
        </div>
      </div>
    </div>
  );
}
