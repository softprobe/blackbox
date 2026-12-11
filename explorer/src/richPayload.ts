/** Heuristics + parse helpers for rich evidence payloads (JSON / MD / HTML). */

export function looksLikeHtml(raw: string): boolean {
  const s = raw.trim();
  if (s.length < 12) return false;
  if (/^<!DOCTYPE\s+html/i.test(s) || /^<html[\s>]/i.test(s)) return true;
  // Require a real element — not agent tags like <file> / <path> / <task>.
  const open = /<(div|span|p|body|table|thead|tbody|tr|td|ul|ol|li|h[1-6]|section|article|pre|code|a|br|img|style|script)(\s|>|\/)/i.test(
    s,
  );
  const close = /<\/(div|span|p|body|html|table|ul|ol|li|h[1-6]|section|article|pre|code|a)\s*>/i.test(s);
  return open && close;
}

export function looksLikeMarkdown(raw: string): boolean {
  const s = raw.trim();
  if (s.length < 8) return false;
  // Prefer HTML viewer when the whole blob is a document/fragment.
  if (looksLikeHtml(s) && !/^#{1,6}\s+\S/m.test(s) && !/\*\*[^*\n]+\*\*/.test(s)) {
    return false;
  }
  return (
    /^#{1,6}\s+\S/m.test(s) ||
    /\*\*[^*\n]+\*\*/.test(s) ||
    /```[\s\S]*?```/.test(s) ||
    /^>\s+\S/m.test(s) ||
    /^(\s*[-*+]|\s*\d+\.)\s+\S/m.test(s) ||
    /\[[^\]]+\]\([^)\s]+\)/.test(s)
  );
}

export type ParsedPayload =
  | { kind: "json"; value: unknown }
  | { kind: "text"; value: string };

/** Prefer JSON when the string is a whole object/array; otherwise keep text. */
export function parsePayload(raw: string): ParsedPayload {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "text", value: "" };
  const maybeJson =
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"));
  if (!maybeJson) return { kind: "text", value: raw };
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).output === "string"
    ) {
      const rec = parsed as Record<string, unknown>;
      const keys = Object.keys(rec);
      if (keys.every((k) => k === "title" || k === "output" || k === "metadata")) {
        const inner = String(rec.output).trim();
        if (
          (inner.startsWith("{") && inner.endsWith("}")) ||
          (inner.startsWith("[") && inner.endsWith("]"))
        ) {
          try {
            return { kind: "json", value: JSON.parse(inner) as unknown };
          } catch {
            // keep outer object if inner JSON is malformed
          }
        }
      }
    }
    return { kind: "json", value: parsed };
  } catch {
    return { kind: "text", value: raw };
  }
}
