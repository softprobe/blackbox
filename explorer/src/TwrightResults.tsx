import { useState } from "react";
import { busy, groupFiles, library, recordings, useResource, type Outcome, type Recording, type Repository, type Run } from "./twrightLibrary";
import { openQa, twrightUrl } from "./twrightRoute";
import { Github, Link, Pending, RepoSelect, Status } from "./TwrightControls";

function runTitle(run:Run) {
  return run.scope==="all" ? "Full regression" : run.scope==="suite" ? "Suite · "+run.path : run.path;
}
function when(value:number|string) {
  return new Date(value).toLocaleString(undefined,{month:"short",day:"numeric",hour:"numeric",minute:"2-digit"});
}
export function RecordingLink({item}:{item:Recording}) {
  return <a className="qa-line" href={twrightUrl(item.id)}>
    <div className="qa-title"><strong>{item.pr?"PR #"+item.pr:"Manual"} · {item.title}</strong>
      <small>{item.repository} · {item.head.slice(0,8)} · {item.count} {item.count===1?"case":"cases"} · {when(item.started)}</small></div>
    <Status value={item.failed?"failed":"passed"}>{item.failed?item.failed+" failed":"Passed"}</Status><span>→</span>
  </a>;
}
export function Runs({workspace,repo,repositories,admin}:{workspace:string;repo:string;repositories:Repository[];admin:boolean}) {
  const [filter,setFilter]=useState("All");
  const [q,search]=useState("");
  const published=useResource(workspace,signal=>recordings(workspace,signal));
  const history=useResource([workspace,repo,...repositories.map(r=>r.repo)].join(":"),async signal=>{
    const sources=repositories.filter(r=>!repo||r.repo===repo);
    const data=await Promise.all(sources.map(async ({repo})=>{
      try {
        const result=await library<{runs:Run[]}>(workspace,"runs",{repo},signal);
        return {runs:result.runs.filter(r=>r.repo===repo)};
      } catch(e) { return {runs:[],error:repo+" · "+(e as Error).message}; }
    }));
    return {runs:data.flatMap(item=>item.runs),errors:data.map(item=>item.error).filter(Boolean)};
  },data=>data.runs.some(busy));
  const rows=[
    ...(history.data?.runs??[]).map(r=>({time:Date.parse(r.createdAt),source:"Test flows",query:r.repo+" "+r.sha+" "+runTitle(r),row:
      <Link key={r.id} className="qa-line" page="runs" selection={{repo:r.repo,result:r.id}}>
        <div className="qa-title"><strong>{runTitle(r)}</strong>
          <small>{r.repo} · {r.sha.slice(0,8)} · {r.files.length} selected · {when(r.createdAt)}</small></div>
        <Status value={r.status}/><span>→</span>
      </Link>})),
    ...(published.data??[]).filter(r=>!repo||r.repository===repo).map(r=>({
      time:r.started,source:r.pr?"Pull requests":"Manual",query:r.repository+" "+r.head+" "+r.title+" "+(r.pr??""),
      row:<RecordingLink key={r.id} item={r}/>,
    })),
  ].filter(r=>(filter==="All"||r.source===filter)&& r.query.toLowerCase().includes(q.trim().toLowerCase()))
   .sort((a,b)=>b.time-a.time);
  return <>
    <div className="qa-between"><h1>Runs</h1>
      <div className="qa-row"><Link page="flows" selection={{repo}}>Choose tests</Link>
      {admin && <Link className="btn primary" page="runs" selection={{launch:"1"}}>New QA run</Link>}</div></div>
    <div className="qa-row qa-filter">
      <RepoSelect list={repositories} active={repo} all onChange={repo=>openQa("runs",{repo})}/>
      <input type="search" placeholder="Search by PR, case or commit" aria-label="Find runs" value={q} onChange={e=>search(e.target.value)}/>
      <select aria-label="Run type" value={filter} onChange={e=>setFilter(e.target.value)}>
        {["All","Test flows","Pull requests","Manual"].map(item=><option key={item}>{item}</option>)}
      </select>
    </div>
    {!history.data && <Pending resource={history} label="test results"/>}
    {!published.data && <Pending resource={published} label="recordings"/>}
    {history.data?.errors.map(text=><div className="qa-warning" role="alert" key={text}>{text}</div>)}
    <div className="qa-list">{rows.map(r=>r.row)}</div>
    {!rows.length && history.data && published.data && <div className="qa-card">No matching runs. Try another repository or clear the filters.</div>}
  </>;
}

function CaseEvidence({file,source,run}:{file:Outcome;source:Repository;run:Run}) {
  const href="https://github.com/"+source.repo+"/blob/"+run.sha+"/"+[source.root,file.path].join("/").split("/").map(encodeURIComponent).join("/");
  const overview=[
    ["HTTP",file.httpStatuses?.join(" → ")],["Browser requests",file.browserPosts],["Browser errors",file.pageErrorCount],
    ["Delivery receipts",file.receipts],["Payments",file.paymentRows?.join(", ")],["Bags returned",file.bagsReturned],
    ["Purchase error shown",file.purchaseErrorVisible?.toString()],["Lookup error shown",file.lookupErrorVisible?.toString()],
  ].filter(([,value])=>value!==undefined && value!=="");
  const evidence=[["Flow",file.flowHash],["Plan",file.planHash],["Review revision",file.reviewRevision],
    ["Trace",file.traceHash],["Evidence",file.evidenceHash]].filter(([,value])=>value);
  return <div className="qa-stack qa-evidence">
    <Github url={href}>View Markdown at {run.sha.slice(0,8)}</Github>
    {file.status==="pending" && <p>Waiting for results from the runner.</p>}
    {file.status==="unverified" && <p>No verified outcome was received for this case.</p>}
    {overview.length>0 && <div className="qa-facts">{overview.map(([k,v])=><div key={k}><small>{k}</small><p>{v}</p></div>)}</div>}
    {!!file.checks?.length && <section><h3>Checks</h3>{file.checks.map((c,i)=>
      <div className="qa-between" key={i}><span>{c.check}</span><Status value={c.status}/></div>)}</section>}
    {!!file.deliveries?.length && <section><h3>Arex deliveries</h3>
      {file.deliveries.map((call,i)=><details key={i}>
        <summary>{i+1}. {call.operation} → {call.outcome}</summary>
        <p>Trace · <code>{call.traceId}</code></p>
        <p>Delivered payload digest · <code>{call.deliveredDigest}</code></p>
      </details>)}</section>}
    {!!evidence.length && <details><summary>Evidence digests</summary>
      {evidence.map(([label,digest])=><p key={label}>{label} · <code>{digest}</code></p>)}</details>}
  </div>;
}

export function Result({workspace,source,id,path}:{workspace:string;source:Repository;id:string;path:string}) {
  const [filter,setFilter]=useState("");
  const repo=source.repo;
  const resource=useResource([workspace,repo,id].join(":"),async signal=>{
    const {run}=await library<{run:Run}>(workspace,"result",{repo,id},signal);
    if(run.id!==id || run.repo!==repo) throw Error("The requested result is unavailable.");
    return run;
  },busy);
  const run=resource.data;
  if(!run) return <Pending resource={resource} label="run details"/>;
  const counts = ["failed","passed","pending","unverified"].map(status=>({
    status,count:run.files.filter(f=>f.status===status).length,
  })).filter(x=>x.count>0);
  const files=run.files.filter(f=>!filter || f.status===filter);
  return <div className="qa-stack">
    <Link page="runs" selection={{repo}}>← Runs</Link>
    <div className="qa-between"><h1>{runTitle(run)}</h1><Link page="flows" selection={{repo}}>Browse flows</Link></div>
    <div className="qa-row"><Status value={run.status}/><span>{repo}</span><code>{run.ref} · {run.sha.slice(0,8)}</code>{when(run.createdAt)}
      <Github url={run.url}>Runner logs</Github></div>
    <p>{run.driver} · {run.target}</p>
    {run.application && <details><summary>Application build</summary><code>{run.application}</code></details>}
    {busy(run) && <p role="status">The runner is working. Results refresh automatically.</p>}
    {run.error && <div className="qa-warning" role="alert">{run.error}</div>}
    <div className="qa-card qa-stack">
      <div className="qa-between"><h3>{run.files.length} selected</h3>
        <div className="qa-row">{counts.map(({status,count})=><Status value={status} key={status}>{count} {status}</Status>)}</div>
      </div>
      <div className="qa-bar">{run.files.map(file=><span key={file.path} data-tone={file.status} title={file.path+" · "+file.status}/>)}</div>
    </div>
    <div className="qa-tabs">
      {[{status:"",count:run.files.length},...counts].map(({status,count})=>
        <button key={status} type="button" aria-pressed={status===filter} onClick={()=>setFilter(status)}>{status||"All"} · {count}</button>)}
    </div>
    {path && !run.files.some(f=>f.path===path) && <p role="alert">This file was not part of this run.</p>}
    {[...groupFiles(files)].map(([folder,items])=><section className="qa-stack" key={folder}>
      <h3>{folder||"Root"} · {items.length}</h3>
      <div className="qa-list">{items.map(file=><details key={file.path} open={path===file.path}
        ref={node=>{if(node && file.path===path && !node.dataset.revealed) {node.dataset.revealed="yes";node.scrollIntoView({block:"center"});}}}>
        <summary><span className="qa-between"><span>{file.path}</span><Status value={file.status}/></span></summary>
        <CaseEvidence file={file} source={source} run={run}/>
      </details>)}</div>
    </section>)}
  </div>;
}
