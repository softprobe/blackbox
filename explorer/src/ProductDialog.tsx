import { useEffect, useId, useRef, type ReactNode } from "react";
import { useT } from "./i18n";

/** Shared product overlay with keyboard dismissal, focus containment, and focus return. */
export function ProductDialog({ title, children, footer, onClose, busy = false, drawer = false }: {
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  busy?: boolean;
  drawer?: boolean;
}) {
  const t = useT();
  const titleId = useId();
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const dialog = ref.current!;
    (dialog.querySelector<HTMLElement>("input, textarea, select, button") ?? dialog).focus();
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (!busyRef.current) closeRef.current();
      }
      if (event.key === "Tab") {
        const elements = [...dialog.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]',
        )].filter((element) => element.getClientRects().length > 0);
        const first = elements[0];
        const last = elements[elements.length - 1];
        if (!first) { event.preventDefault(); dialog.focus(); return; }
        if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
          event.preventDefault(); last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault(); first.focus();
        }
      }
    }
    dialog.addEventListener("keydown", onKey);
    return () => {
      dialog.removeEventListener("keydown", onKey);
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  return <>
    <div className="backdrop open" onClick={busy ? undefined : onClose} aria-hidden="true" />
    <div ref={ref} className={drawer ? "drawer open review-brief-drawer" : "modal open product-dialog"}
      role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
      <div className={drawer ? "drawer-head" : "modal-head"}>
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="icon-btn" style={{ marginLeft: "auto" }}
          aria-label={t("ui.closeDialog")} disabled={busy} onClick={onClose}>×</button>
      </div>
      <div className={drawer ? "drawer-body" : "modal-body"}>{children}</div>
      {footer ? <div className={drawer ? "drawer-foot" : "modal-foot"}>{footer}</div> : null}
    </div>
  </>;
}
