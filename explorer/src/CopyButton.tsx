import { useEffect, useRef, useState } from "react";
import { useT } from "./i18n";

export function CopyButton({ text, label, className = "copy-mini", role, disabled = false }: {
  text: string;
  label?: string;
  className?: string;
  role?: "menuitem";
  disabled?: boolean;
}) {
  const t = useT();
  const [status, setStatus] = useState<"" | "copied" | "error">("");
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const buttonLabel = label ?? t("ui.copy");
  const statusText = status === "copied" ? t("ui.copied") : status === "error" ? t("ui.copyUnavailable") : "";
  return <span className="copy-control">
    <button type="button" role={role} className={className} disabled={disabled} onClick={async (event) => {
      event.stopPropagation();
      try {
        await navigator.clipboard.writeText(text);
        setStatus("copied");
      } catch {
        setStatus("error");
      }
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setStatus(""), 3500);
    }}>{status === "copied" ? t("ui.copied") : buttonLabel}</button>
    <span className={status === "error" ? "copy-error" : "sr-only"} role="status">{statusText}</span>
  </span>;
}
