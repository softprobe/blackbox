import { useState } from "react";
import { openQa } from "./twrightRoute";
import { library, recordings, useResource, type Repository, type Recording } from "./twrightLibrary";
import { Github, Link, Pending, RepoSelect, Status } from "./TwrightControls";
import { RecordingLink } from "./TwrightResults";

interface Review {
  number:number; title:string; author:string; head:string; base:string; url:string;
  state:string; updatedAt:string; body?:string;
  checks?:Array<{name:string;status:string;conclusion:string|null;url:string}>;
  comments?:Array<{author:string;body:string;url:string}>;
}
interface ReviewResponse {reviews:Review[];checksError?:string;commentsError?:string;more?:boolean}
function reviewBadge(items:Recording[]) {
  if(!items.length) return <Status value="Unverified"/>;
  const failed=items.some(item=>item.failed>0);
  return <Status value={failed?"failed":"passed"}>{failed?"Failures recorded":"Runs passed"}</Status>;
}
export function PullRequests({workspace,repo,repositories,pr}:{workspace:string;repo:string;repositories:Repository[];pr?:string}) {
  const [q,setQuery]=useState("");
  const reports=useResource(workspace,signal=>recordings(workspace,signal));
  const data=useResource([workspace,repo,pr,...repositories.map(r=>r.repo)].join(":"),async signal=>{
    const sources=repositories.filter(r=>!repo||repo===r.repo);
    return Promise.all(sources.map(async ({repo})=>{
      try {
        const result=await library<ReviewResponse>(workspace,"reviews",{repo,...(pr?{number:Number(pr)}:{})},signal);
        return {repo,...result,error:undefined};
      } catch(e) { return {repo,reviews:[] as Review[],error:repo+" · "+(e as Error).message} as ReviewResponse & {repo:string;error:string}; }
    }));
  });
  const entries=data.data?.flatMap(({reviews,repo})=>reviews.map(r=>({...r,repo}))) ?? [];
  const matching=entries.filter(r=>(r.repo+" "+r.title+" #"+r.number+" "+r.head+" "+r.author).toLowerCase().includes(q.trim().toLowerCase()))
    .sort((a,b)=>Date.parse(b.updatedAt)-Date.parse(a.updatedAt));
  const item=entries[0];
  const runs=reports.data ?? [];
  const relevant=(review:Review&{repo:string})=>runs.filter(run=>run.repository===review.repo && run.pr===review.number);
  const here=item?relevant(item):[];
  const exact=here.filter(r=>r.head===item.head);
  const past=here.filter(r=>r.head!==item.head);
  const meta=data.data?.[0];
  return <div className="qa-stack">
    {pr?<Link page="pulls" selection={{repo}}>← Pull requests</Link>:<>
      <div className="qa-between"><h1>Pull requests</h1><Link page="repositories">Manage repositories</Link></div>
      <div className="qa-row qa-filter">
        <RepoSelect list={repositories} active={repo} all onChange={repo=>openQa("pulls",{repo})}/>
        <input type="search" aria-label="Find pull requests" placeholder="Find by PR, title or author" value={q} onChange={e=>setQuery(e.target.value)}/>
      </div>
    </>}
    {!reports.data && <Pending resource={reports} label="verification evidence"/>}
    {!data.data && <Pending resource={data} label="pull requests"/>}
    {data.data?.map(r=>r.error?<p className="qa-warning" key={r.repo}>{r.error}</p>:r.more?<p key={r.repo}>Showing the 100 most recently updated open PRs in {r.repo}.</p>:null)}
    {pr && item && <>
      <div className="qa-between"><h1>{item.title}</h1><Github url={item.url}>Open in GitHub</Github></div>
      <div className="qa-row">{repo} #{item.number} · {item.author} · {item.state}<code>{item.head.slice(0,8)}</code>{reviewBadge(exact)}</div>
      <p className="qa-sub">Base {item.base.slice(0,8)} · Updated {new Date(item.updatedAt).toLocaleString()}</p>
      {item.body && <details><summary>PR description</summary><pre>{item.body}</pre></details>}
      <div className="qa-between"><h2>Verification on this commit</h2><Link page="flows" selection={{repo}}>Test flows</Link></div>
      {exact.length?<div className="qa-list">{exact.map(r=><RecordingLink key={r.id} item={r}/>)}</div>:
        reports.data && <p className="qa-card">No published Twright recording matches this commit.</p>}
      {past.length>0 && <details><summary>Earlier revisions · {past.length}</summary><div className="qa-list">{past.map(r=><RecordingLink key={r.id} item={r}/>)}</div></details>}
      <h2>GitHub checks</h2>
      {meta?.checksError && <p className="qa-warning">{meta.checksError}</p>}
      {item.checks?.length ? <div className="qa-list">{item.checks.map(c=><div className="qa-line" key={c.url}>
        <Github url={c.url}>{c.name}</Github><Status value={c.conclusion||c.status}/>
      </div>)}</div> : !meta?.checksError && <p>No checks reported on this revision.</p>}
      <h2>PR discussion</h2>
      {meta?.commentsError && <p className="qa-warning">{meta.commentsError}</p>}
      {item.comments?.map(c=><article className="qa-card" key={c.url}><Github url={c.url}>{c.author}</Github><pre>{c.body}</pre></article>)}
      {!item.comments?.length && !meta?.commentsError && <p>No comments yet.</p>}
    </>}
    {!pr && data.data && (matching.length ? <div className="qa-list">{matching.map(review=>
      <Link className="qa-line" page="pulls" selection={{repo:review.repo,pr:String(review.number)}} key={review.url}>
        <div className="qa-title"><strong>{review.title}</strong>
          <small>{review.repo} #{review.number} · {review.author} · {review.head.slice(0,8)}</small></div>
        {reviewBadge(relevant(review).filter(r=>r.head===review.head))}<span>→</span>
      </Link>)}</div>:<p>No matching open pull requests.</p>)}
  </div>;
}
