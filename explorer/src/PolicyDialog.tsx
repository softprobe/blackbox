import { useEffect, useId, useRef, type ReactNode } from "react";
import { useT } from "./i18n";

export function PolicyDialog({ title, children, footer, busy, onClose }: {
  title: string; children: ReactNode; footer: ReactNode; busy?: boolean; onClose: () => void;
}) {
  const t = useT();
  const id = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const latest = useRef({ onClose, busy });
  latest.current = { onClose, busy };
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const element = dialog.current!;
    (element.querySelector<HTMLElement>("input, textarea, select, button") || element).focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault(); event.stopPropagation();
        if (!latest.current.busy) latest.current.onClose();
      }
      if (event.key === "Tab") {
        const targets = [...element.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),textarea:not(:disabled),select:not(:disabled),summary,a[href]')].filter((item) => item.getClientRects().length);
        const first = targets[0], last = targets.at(-1);
        if (!first) { event.preventDefault(); element.focus(); }
        else if (event.shiftKey && (document.activeElement === first || document.activeElement === element)) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    };
    element.addEventListener("keydown", onKey);
    return () => { element.removeEventListener("keydown", onKey); if (previous?.isConnected) previous.focus(); };
  }, []);
  return <>
    <div className="backdrop open" onClick={busy ? undefined : onClose} />
    <div className="modal open policy-dialog" role="dialog" aria-modal="true" aria-labelledby={id} tabIndex={-1} ref={dialog}>
      <div className="modal-head"><h2 id={id}>{title}</h2><button type="button" className="icon-btn" aria-label={t("ui.closeDialog")} disabled={busy} onClick={onClose}>×</button></div>
      <div className="modal-body">{children}</div>
      <div className="modal-foot">{footer}</div>
    </div>
  </>;
}
