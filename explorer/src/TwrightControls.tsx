import { useEffect, useRef, useState, type ReactNode } from "react";
import { qaUrl, openQa, type Selection, type TwrightPage } from "./twrightRoute";
import type { Repository } from "./twrightLibrary";

export function Link({page, selection, children, className}:{
  page:TwrightPage; selection?:Selection; children:ReactNode; className?:string;
}) {
  return <a className={className} href={qaUrl(page, selection)} onClick={e=>{
    if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    openQa(page,selection);
  }}>{children}</a>;
}
export function Github({url,children}:{url?:string;children:ReactNode}) {
  if (!url || !/^https:\/\/github\.com\//.test(url)) return null;
  return <a href={url} target="_blank" rel="noreferrer noopener">{children} ↗</a>;
}
export function RepoSelect({list,active,onChange,all}:{
  list:Repository[];active:string;onChange:(value:string)=>void;all?:boolean;
}) {
  return <select aria-label="Test repository" value={active} onChange={e=>onChange(e.target.value)}>
    {all && <option value="">All repositories</option>}
    {list.map(r=><option key={r.repo} value={r.repo}>{r.repo}</option>)}
  </select>;
}
export function Pending({resource, label}:{resource:{error?:string;retry:()=>void}; label:string}) {
  return resource.error ? <div className="qa-warning" role="alert">{resource.error} <button className="btn" onClick={resource.retry}>Try again</button></div>
    : <p role="status">Loading {label}…</p>;
}
export function Status({value,children}:{value:string;children?:ReactNode}) {
  return <span className="qa-badge" data-tone={value}>{children ?? value}</span>;
}
export function Dialog({title,close,children,busy}:{title:string;close:()=>void;children:ReactNode;busy?:boolean}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(()=>{
    const el = ref.current!;
    el.showModal();
    return ()=>el.close();
  },[]);
  return <dialog ref={ref} className="qa-dialog" aria-label={title} onCancel={e=>{e.preventDefault();if(!busy) close();}}>
    <header className="qa-between"><h2>{title}</h2>
      <button type="button" className="btn" aria-label="Close" disabled={busy} onClick={close}>×</button></header>
    {children}
  </dialog>;
}

export function useSubmit() {
  const [error,setError] = useState("");
  const [pending,setPending] = useState(false);
  const controller=useRef<AbortController>();
  useEffect(()=>()=>controller.current?.abort(),[]);
  async function submit<T>(send:(signal:AbortSignal)=>Promise<T>,onSuccess:(result:T)=>void) {
    if (controller.current && !controller.current.signal.aborted) return;
    const c=new AbortController();
    controller.current=c;
    setPending(true);
    setError("");
    try {
      const value=await send(c.signal);
      if(!c.signal.aborted) onSuccess(value);
    } catch (e) {
      if (!c.signal.aborted) setError((e as Error).message);
    } finally {
      if (!c.signal.aborted) setPending(false);
      controller.current=undefined;
    }
  }
  return {error,pending,submit};
}
