import { useId, useState, type Dispatch, type SetStateAction } from "react";
import type { PolicySource } from "./eval/types";
import { readPolicyDocument } from "./readPolicyDocument";
import { MAX_SOURCE_TEXT, MAX_POLICY_SOURCES, sourceType } from "./policySources";
import { uploadPolicySourceApi } from "./api";

export type SourceDraft = { source: PolicySource; file: File; state: "reading" | "ready" | "error"; error?: string };

export async function uploadSourceDrafts(items: SourceDraft[], pasted: PolicySource | null): Promise<PolicySource[]> {
  const sources: PolicySource[] = [];
  for (const item of items) {
    if (item.state !== "ready") throw new Error("Wait for documents to finish reading, or remove failed files.");
    sources.push(await uploadPolicySourceApi(item.file, item.source));
  }
  if (pasted) sources.push(pasted);
  return sources;
}

export function PolicySourceInput({ items, setItems, name, text, onName, onText, disabled }: {
  items: SourceDraft[]; setItems: Dispatch<SetStateAction<SourceDraft[]>>;
  name: string; text: string; onName: (value: string) => void; onText: (value: string) => void; disabled?: boolean;
}) {
  const id = useId();
  const [selectionError, setSelectionError] = useState("");
  async function addFiles(files: File[]) {
    const added = files.filter((file) => !items.some((item) => item.file.name === file.name && item.file.size === file.size && item.file.lastModified === file.lastModified))
      .map((file): SourceDraft => ({ file, state: "reading", source: { id: `upload-${crypto.randomUUID()}`, name: file.name, type: "", policyId: "", size: file.size } }));
    if (items.length + added.length > MAX_POLICY_SOURCES) {
      setSelectionError(`Choose at most ${MAX_POLICY_SOURCES} files. The additional selection was not added.`);
      return;
    }
    setSelectionError("");
    setItems((current) => [...current, ...added]);
    for (const item of added) {
      try {
        const rawText = await readPolicyDocument(item.file);
        setItems((current) => current.map((row) => row.source.id === item.source.id ? {
          ...row, state: "ready", source: { ...row.source, type: sourceType(item.file.name), rawText, excerpt: rawText.slice(0, 300), status: "ready" },
        } : row));
      } catch (err) {
        setItems((current) => current.map((row) => row.source.id === item.source.id ? { ...row, state: "error", error: err instanceof Error ? err.message : "Could not read this document." } : row));
      }
    }
  }
  return <div className="policy-source-input">
    {selectionError ? <p className="policy-error" role="alert">{selectionError}</p> : null}
    <div className="field">
      <label htmlFor={`${id}-files`}>Upload source documents</label>
      <input id={`${id}-files`} className="input" type="file" multiple accept=".pdf,.docx,.txt,.md" disabled={disabled}
        onChange={(event) => { const files = [...(event.target.files || [])]; event.target.value = ""; void addFiles(files); }} />
      <small className="field-help">PDF, DOCX, TXT, or Markdown · 10 MB per file · up to {MAX_POLICY_SOURCES} sources per operation. Text-based PDFs, up to 200 pages.</small>
    </div>
    <div className="source-file-list" aria-live="polite">
      {items.map((item) => <div className={`source-upload-item${item.state === "error" ? " source-upload-error" : ""}`} key={item.source.id}>
        <div><strong>{item.file.name}</strong><small>{(item.file.size / 1024).toFixed(1)} KB · {item.state === "reading" ? "Reading document…" : item.state === "ready" ? "Ready for Rule extraction" : item.error}</small></div>
        <button type="button" className="icon-btn" aria-label={`Remove ${item.file.name}`} disabled={disabled} onClick={() => setItems((current) => current.filter((row) => row.source.id !== item.source.id))}>×</button>
      </div>)}
    </div>
    <details className="paste-source" open={text ? true : undefined}>
      <summary>Or paste source text</summary>
      <div className="field"><label htmlFor={`${id}-name`}>Source name</label><input id={`${id}-name`} className="input" value={name} disabled={disabled} required={!!text.trim()} maxLength={255} placeholder="e.g. Refund handling handbook" onChange={(e) => onName(e.target.value)} /><small className="field-help">A source name is required when adding pasted text.</small></div>
      <div className="field"><label htmlFor={`${id}-text`}>Source text</label><textarea id={`${id}-text`} className="input" rows={6} value={text} disabled={disabled} maxLength={MAX_SOURCE_TEXT} placeholder="Paste the document text, including section headings." onChange={(e) => onText(e.target.value)} /></div>
    </details>
    {items.length + (text.trim() ? 1 : 0) > MAX_POLICY_SOURCES ? <p className="policy-error" role="alert">Choose at most {MAX_POLICY_SOURCES} sources, including pasted text.</p> : null}
  </div>;
}
