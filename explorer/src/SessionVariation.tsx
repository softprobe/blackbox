import { useEffect, useRef, useState } from "react";
import type { SpanDetail } from "./api";
import { twrightRequest } from "./TwrightRuns";
import { openLive } from "./twrightRoute";
import { outboundHttp, verificationGoal, validRoute } from "./variation";
import "./sessionVariation.css";

type Target = { repository: string; label: string; kind: string; ref: string; head: string };

export function SessionVariation({ workspaceId, span }: { workspaceId: string; span: SpanDetail }) {
  const source = outboundHttp(span);
  const dialog = useRef<HTMLDialogElement>(null);
  const active = useRef<AbortController>();
  const [path, setPath] = useState(source?.route ?? "");
  const [timeout, setTimeoutFault] = useState(false);
  const [outcome, setOutcome] = useState("");
  const [options, setOptions] = useState<Target[]>([]);
  const [index, setIndex] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => () => active.current?.abort(), []);
  if (!source) return null;
  const method = source.method;
  const target = index ? options[Number(index)] : undefined;
  const goal = validRoute(path) && outcome.trim() ? verificationGoal(method, path, timeout, outcome) : "";

  async function open() {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setError("");
    setIndex("");
    setOptions([]);
    dialog.current?.showModal();
    try {
      const response = await twrightRequest(workspaceId, "/api/qa", {}, controller.signal);
      if (!response.ok) throw Error();
      const data = await response.json();
      const targets = data.catalog.flatMap((c: {repository:string; targets: Target[]}) =>
        c.targets.map(t=>({...t,repository:c.repository})));
      if (!data.online || !targets.length) throw Error();
      if (!controller.signal.aborted) setOptions(targets);
    } catch {
      if (!controller.signal.aborted) setError("No connected sandbox is available for this workspace. Check repository access and runner health.");
    }
  }
  async function start() {
    if (!goal || !target || busy || !active.current) return;
    setBusy(true);
    setError("");
    const {repository, kind, ref, head} = target;
    try {
      const response = await twrightRequest(workspaceId, "/api/qa/start", {
        method:"POST",body:JSON.stringify({ repository,kind,ref,head,goal,strategy:"explore" })
      }, active.current.signal);
      if (!response.ok) {
        setError(response.status===409 ? "A run is already active. Open Runs to follow it." : "Check the target revision and your permission to start a QA run.");
        return;
      }
      const {id} = await response.json();
      dialog.current?.close();
      openLive(id);
    } catch {
      setError("Could not confirm launch. Check Runs before starting again.");
    } finally {
      setBusy(false);
    }
  }
  return <>
    <button type="button" className="btn small" onClick={open}>Verify a variation</button>
    <dialog className="session-variation" ref={dialog} aria-label="Verify a variation"
        onCancel={e=>{if(busy)e.preventDefault()}} onClose={()=>active.current?.abort()}>
      <h2>Verify a variation</h2>
      <p>Selected client span <code>{span.span_id}</code>. Use synthetic data in a separate sandbox.</p>
      <label>{method} route template
        <input value={path} placeholder="/orders/{id}" maxLength={180} onChange={e=>setPath(e.target.value)}/>
      </label>
      <small>Use placeholders for identifiers. Omit customer data and query parameters.</small>
      <label>First dependency call
        <select value={timeout?"read":"503"} onChange={e=>setTimeoutFault(e.target.value==="read")}>
          <option value="503">Return HTTP 503</option><option value="read">Throw a read timeout immediately</option>
        </select>
      </label>
      <label>Expected user experience
        <textarea value={outcome} maxLength={900} rows={3} onChange={e=>setOutcome(e.target.value)}/>
      </label>
      <label>Sandbox revision
        <select value={index} onChange={e=>setIndex(e.target.value)}>
          <option value="">{options.length||error?"Choose a target":"Checking connected targets…"}</option>
          {options.map((t,i)=><option key={i} value={i}>{t.repository} · {t.label} · {t.head.slice(0,8)}</option>)}
        </select>
      </label>
      {goal && <details><summary>Review the instruction sent to Cursor</summary><p>{goal}</p></details>}
      <p>This starts a paid one-off investigation. The original session stays unchanged. No recorded payloads are sent.</p>
      {error && <p role="alert">{error}</p>}
      <footer><button type="button" className="btn" disabled={busy} onClick={()=>dialog.current?.close()}>Cancel</button>
        <button className="btn primary" type="button" disabled={!target||!goal||busy} onClick={start}>
          {busy?"Starting…":"Start verification"}
        </button>
      </footer>
    </dialog>
  </>;
}
