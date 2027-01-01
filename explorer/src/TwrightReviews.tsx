import { useState } from "react";
import type { WorkspaceView } from "./auth/workspaceView";
import { openQa, twrightUrl } from "./twrightRoute";
import { library, recordings, useResource, type Repository, type Recording } from "./twrightLibrary";
import { Github, Link, Pending, RepoSelect, Status } from "./TwrightControls";
import { TwrightRuns, type ReviewTarget } from "./TwrightRuns";

interface Review {
  number:number; title:string; head:string; base:string; ref?:string; baseRef:string;
  url:string; state:string; draft:boolean; updatedAt:string;
}
interface ReviewResponse {reviews:Review[]; more?:boolean}

function target(source:Repository, item:Review):ReviewTarget | undefined {
  const prefix=source.reviewPrefix;
  if (source.error || source.review==="off" || !prefix || !item.ref || item.state!=="open") return;
  const saved=/^twright\/regression-[1-9][0-9]*-[\w.-]+$/.test(item.ref);
  if (saved ? !item.baseRef.startsWith(prefix) : !item.ref.startsWith(prefix)) return;
  return {kind:"pr", repository:source.repo, ref:String(item.number), head:item.head, base:item.base,
    draft:item.draft, saved, label:"#"+item.number+" · "+item.title};
}

// Refresh the target before opening the form. Never construct a publishable target from URL parameters.
export function ReviewLauncher({view,source,pr,sha}:{view:WorkspaceView;source:Repository;pr:string;sha:string|null}) {
  const repo=source.repo;
  const response=useResource([view.id,repo,pr,sha].join(":"),signal=>
    library<ReviewResponse>(view.id,"reviews",{repo,number:Number(pr)},signal));
  const item=response.data?.reviews[0];
  const review=item && String(item.number)===pr && item.head===sha && target(source,item);
  if (review) return <TwrightRuns workspace={view} available review={review}/>;
  return <main className="qa-page"><div className="qa-body qa-stack">
    {!response.data ? <Pending resource={response} label="review target"/> :
      <p role="alert">The pull request changed or is no longer eligible for review.</p>}
    <Link page="pulls" selection={{repo,pr}}>Back to pull request</Link>
  </div></main>;
}

function Proof({run}:{run:Recording}) {
  return <div className="qa-row qa-proof">
    <Status value={run.failed?"failed":"passed"}>{run.failed ? run.failed+" of "+run.count+" failed" :
      run.count+" passed"}</Status>
    <small><code>{run.head.slice(0,8)}</code> · {new Date(run.started).toLocaleString()}</small>
    <a href={twrightUrl(run.id)}>Watch run</a>
    <a href={twrightUrl(run.id,"#tab=markdown")}>Markdown</a>
    <a href={twrightUrl(run.id,"#tab=trace")}>Trace</a>
  </div>;
}

function Activity({item,source,admin,runs}:{item:Review;source:Repository;admin:boolean;runs?:Recording[]}) {
  const repo=source.repo;
  const pr=String(item.number);
  const matching=runs?.filter(run=>run.repository===repo && run.pr===item.number);
  const current=matching?.filter(run=>run.head===item.head) ?? [];
  const earlier=matching?.filter(run=>run.head!==item.head) ?? [];
  return <article className="qa-pr">
    <div className="qa-between">
      <div className="qa-title">
        <Github url={item.url}>{repo} #{item.number} · {item.title}</Github>
        <small>{item.state==="closed"?"Closed":item.draft?"Draft":"Open"} · <code>{item.head.slice(0,8)}</code></small>
      </div>
      <div className="qa-row">
        {item.ref && source.branches.includes(item.ref) &&
          <Link page="flows" selection={{repo,ref:item.ref,sha:item.head}}>Test flows</Link>}
        {admin && target(source,item) &&
          <Link className="btn" page="runs" selection={{repo,pr,sha:item.head,launch:"1"}}>Review on GitHub</Link>}
      </div>
    </div>
    {current[0] ? <Proof run={current[0]}/> : runs && <small>No recording for this commit.</small>}
    {current.length>1 && <details><summary>More runs on this commit · {current.length-1}</summary>
      {current.slice(1).map(run=><Proof key={run.id} run={run}/>)}</details>}
    {earlier.length>0 && <details><summary>Earlier revisions · {earlier.length}</summary>
      {earlier.map(run=><Proof key={run.id} run={run}/>)}</details>}
  </article>;
}

export function PullRequests({workspace,repo,repositories,pr,admin}:{
  workspace:string;repo:string;repositories:Repository[];pr?:string;admin:boolean
}) {
  const [q,setQuery]=useState("");
  const reports=useResource(workspace,signal=>recordings(workspace,signal));
  const data=useResource([workspace,repo,pr,...repositories.map(r=>r.repo)].join(":"),async signal=>{
    const sources=repositories.filter(r=>!repo||repo===r.repo);
    return Promise.all(sources.map(async source=>{
      const input={repo:source.repo,...(pr?{number:Number(pr)}:{})};
      try {
        const result=await library<ReviewResponse>(workspace,"reviews",input,signal);
        return {source,...result,error:""};
      } catch(e) { return {source,reviews:[] as Review[],more:false,error:(e as Error).message}; }
    }));
  });
  const entries=data.data?.flatMap(({reviews,source})=>reviews.map(item=>({item,source}))) ?? [];
  const matching=entries.filter(({source,item})=>pr ||
    (source.repo+" "+item.title+" #"+item.number+" "+item.head).toLowerCase().includes(q.trim().toLowerCase()))
    .sort((a,b)=>Date.parse(b.item.updatedAt)-Date.parse(a.item.updatedAt));
  return <div className="qa-stack">
    <div className="qa-between"><h1>Pull requests</h1>
      {pr?<Link page="pulls" selection={{repo}}>All pull requests</Link>:<Link page="repositories">Manage repositories</Link>}
    </div>
    <p className="qa-sub">Open the pull request on GitHub for findings and discussion. Inspect Twright runs here.</p>
    {!pr && <div className="qa-row qa-filter">
      <RepoSelect list={repositories} active={repo} all onChange={repo=>openQa("pulls",{repo})}/>
      <input type="search" aria-label="Find pull requests" placeholder="Find by PR, title or commit" value={q} onChange={e=>setQuery(e.target.value)}/>
    </div>}
    {!reports.data && <Pending resource={reports} label="verification evidence"/>}
    {!data.data && <Pending resource={data} label="pull requests"/>}
    {data.data?.map(r=>r.error?<p className="qa-warning" key={r.source.repo}>{r.source.repo} · {r.error}</p>:
      r.more?<p key={r.source.repo}>Showing the 100 most recently updated open PRs in {r.source.repo}.</p>:null)}
    {matching.length>0 && <div className="qa-list">{matching.map(({item,source})=>
      <Activity key={item.url} item={item} source={source} admin={admin} runs={reports.data}/>)}</div>}
    {data.data && !matching.length && !data.data.some(r=>r.error) && <p>No matching pull requests.</p>}
  </div>;
}
