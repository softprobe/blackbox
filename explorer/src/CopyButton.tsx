import { useEffect, useRef, useState } from "react";

export function CopyButton({ text, label = "Copy", className = "copy-mini", role, disabled = false }: {
  text: string;
  label?: string;
  className?: string;
  role?: "menuitem";
  disabled?: boolean;
}) {
  const [status, setStatus] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  return <span className="copy-control">
    <button type="button" role={role} className={className} disabled={disabled} onClick={async (event) => {
      event.stopPropagation();
      try {
        await navigator.clipboard.writeText(text);
        setStatus("Copied");
      } catch {
        setStatus("Copy unavailable — select and copy the text.");
      }
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setStatus(""), 3500);
    }}>{status === "Copied" ? "Copied" : label}</button>
    <span className={status && status !== "Copied" ? "copy-error" : "sr-only"} role="status">{status}</span>
  </span>;
}
