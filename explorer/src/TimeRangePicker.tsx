import { useEffect, useId, useRef, useState } from "react";
import { useT, type TKey } from "./i18n";

import {
  SESSION_RANGES,
  formatTimeRangeLabel,
  fromLocalInput,
  resolveWindow,
  toLocalInput,
  type SessionRangeKey,
  type TimeRangeValue,
} from "./sessionRange";

function presetLabelKey(key: SessionRangeKey): TKey {
  return `trp.${key}` as TKey;
}

type TimeRangePickerProps = {
  value: TimeRangeValue;
  onChange: (next: TimeRangeValue) => void;
  ariaLabel?: string;
  align?: "left" | "right";
};

export function TimeRangePicker({
  value,
  onChange,
  ariaLabel,
  align = "left",
}: TimeRangePickerProps) {
  const t = useT();
  const resolvedAriaLabel = ariaLabel ?? t("trp.ariaDefault");
  const [open, setOpen] = useState(false);
  const [draftFrom, setDraftFrom] = useState("");
  const [draftTo, setDraftTo] = useState("");
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const fromId = useId();
  const toId = useId();

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  function openPopover() {
    const resolved =
      value.kind === "preset"
        ? resolveWindow(value.key, "", "")
        : { from: value.from, to: value.to };
    setDraftFrom(toLocalInput(resolved.from));
    setDraftTo(toLocalInput(resolved.to));
    setOpen(true);
  }

  const label =
    value.kind === "preset"
      ? t(presetLabelKey(value.key))
      : formatTimeRangeLabel(value) === "Custom range"
        ? t("trp.customRange")
        : formatTimeRangeLabel(value);
  const badge = value.kind === "preset" ? value.key : t("trp.custom");
  const fromIso = fromLocalInput(draftFrom);
  const toIso = fromLocalInput(draftTo);
  const fromMs = fromIso ? Date.parse(fromIso) : Number.NaN;
  const toMs = toIso ? Date.parse(toIso) : Number.NaN;
  const hasBothBounds = Number.isFinite(fromMs) && Number.isFinite(toMs);
  const invalidOrder = hasBothBounds && fromMs >= toMs;
  const canApply = hasBothBounds && !invalidOrder;

  function applyCustomRange() {
    if (!canApply) return;
    onChange({ kind: "custom", from: fromIso, to: toIso });
    setOpen(false);
    triggerRef.current?.focus();
  }

  return (
    <div className="trp" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className="trp-trigger"
        aria-label={`${resolvedAriaLabel}: ${label}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => (open ? setOpen(false) : openPopover())}
      >
        <span className="trp-badge mono">{badge}</span>
        <span className="trp-label">{label}</span>
        <span className="trp-chev" aria-hidden="true">
          ▾
        </span>
      </button>

      {open ? (
        <div
          className={`trp-popover ${align === "right" ? "trp-popover--right" : ""}`}
          role="dialog"
          aria-label={resolvedAriaLabel}
        >
          <div className="trp-section-title">{t("trp.relative")}</div>
          <div className="trp-presets" role="group" aria-label={t("trp.presetsAria")}>
            {SESSION_RANGES.map((r) => {
              const active = value.kind === "preset" && value.key === r.key;
              return (
                <button
                  key={r.key}
                  type="button"
                  className={`trp-preset ${active ? "is-active" : ""}`}
                  aria-pressed={active}
                  title={t(presetLabelKey(r.key))}
                  onClick={() => {
                    onChange({ kind: "preset", key: r.key });
                    setOpen(false);
                    triggerRef.current?.focus();
                  }}
                >
                  {r.key}
                </button>
              );
            })}
          </div>

          <div className="trp-divider" />

          <div className="trp-section-title">{t("trp.customRange")}</div>
          <div className="trp-custom">
            <label className="trp-field" htmlFor={fromId}>
              <span>{t("trp.from")}</span>
              <input
                id={fromId}
                type="datetime-local"
                className="trp-input mono"
                value={draftFrom}
                onChange={(e) => setDraftFrom(e.target.value)}
              />
            </label>
            <label className="trp-field" htmlFor={toId}>
              <span>{t("trp.to")}</span>
              <input
                id={toId}
                type="datetime-local"
                className="trp-input mono"
                value={draftTo}
                onChange={(e) => setDraftTo(e.target.value)}
              />
            </label>
            {invalidOrder ? (
              <div className="trp-error" role="alert">
                {t("trp.invalidOrder")}
              </div>
            ) : null}
            <div className="trp-actions">
              <button
                type="button"
                className="btn small"
                onClick={() => {
                  setOpen(false);
                  triggerRef.current?.focus();
                }}
              >
                {t("ui.cancel")}
              </button>
              <button
                type="button"
                className="btn primary small"
                disabled={!canApply}
                onClick={applyCustomRange}
              >
                {t("ui.apply")}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
