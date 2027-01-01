import type { WorkspaceView } from "./auth/workspaceView";
import { twrightPage } from "./twrightRoute";
import { TwrightRuns } from "./TwrightRuns";
import { TwrightFlows } from "./TwrightFlows";
import { PullRequests, ReviewLauncher } from "./TwrightReviews";
import { Result, Runs } from "./TwrightResults";
import { Github, Link, Pending, Status, useSubmit } from "./TwrightControls";
import { library, type Inventory, type Repository, useResource } from "./twrightLibrary";

interface Props {workspace:WorkspaceView;available:boolean|null}
export function TwrightWorkspace({workspace,available}:Props) {
  const p=new URLSearchParams(location.search);
  const page=twrightPage();
  if(page==="runs" && (p.has("run") || (p.has("launch") && !p.has("pr")) || new URLSearchParams(location.hash.slice(1)).has("live")))
    return <TwrightRuns workspace={workspace} available={available}/>;
  if(available!==true) return <div className="twright-status">{available===null?"Loading Twright…":"Twright is unavailable in this workspace."}</div>;
  return <WorkspaceContent view={workspace}/>;
}

function WorkspaceContent({view}:{view:WorkspaceView}) {
  const workspace=view.id;
  const inv=useResource(workspace,signal=>library<Inventory>(workspace,"repositories",{},signal));
  const page=twrightPage();
  const p=new URLSearchParams(location.search);
  const key=p.get("repo") || "";
  const all=inv.data?.repositories ?? [];
  const repos=all.filter(r=>r.connected!==false);
  const source=key?repos.find(r=>r.repo===key):repos[0];
  const admin=!!inv.data?.admin;
  const result=p.get("result");
  const pr=p.get("pr");
  const unavailable=<div className="qa-card"><h2>Repository unavailable</h2>
    <p>Check the workspace, repository connection and permissions.</p>
    <Link page="repositories">Manage repositories</Link></div>;
  if (page==="runs" && p.has("launch") && p.has("pr") && inv.data) {
    return source && key && pr && admin
      ? <ReviewLauncher view={view} source={source} pr={pr} sha={p.get("sha")}/>
      : <main className="qa-page">{unavailable}</main>;
  }
  function content() {
    if(!inv.data) return <Pending resource={inv} label="workspace repositories"/>;
    if(page==="connections") return <Connections list={all} workspace={workspace} admin={admin} update={inv.retry}/>;
    if(page==="repositories") {
      const selected=all.find(r=>r.repo===key);
      if(key && !selected) return unavailable;
      return selected?<RepoPage source={selected} workspace={workspace} admin={admin} update={inv.retry}/>:
        <div className="qa-stack">
          <div className="qa-between"><h1>Repositories</h1><Link page="connections">Manage connections</Link></div>
          <p className="qa-sub">Review policies and test targets are specific to each repository.</p>
          {!all.length && <p>No repositories have been configured for this workspace.</p>}
          <div className="qa-list">{all.map(r=><Link className="qa-line" page="repositories" selection={{repo:r.repo}} key={r.repo}>
            <div className="qa-title"><strong>{r.repo}</strong><small>{r.root} · {r.target || "No execution target"}</small></div>
            <Status value={r.error?"Unavailable":r.connected===false?"Paused":r.review==="off"?"Reviews off":r.review}/><span>→</span>
          </Link>)}</div>
        </div>;
    }
    if(page==="runs" && !result) return <Runs workspace={workspace} repo={key} repositories={repos} admin={admin}/>;
    if(!source || ((pr||result) && !key)) return unavailable;
    if(page==="runs" && result) return <Result key={result} workspace={workspace} source={source} id={result} path={p.get("path")||""}/>;
    if(page==="pulls") return <PullRequests admin={admin} workspace={workspace} repo={key} repositories={repos} pr={pr||undefined}/>;
    return <TwrightFlows key={source.repo} workspace={workspace} source={source} repositories={repos} update={inv.retry}/>;
  }
  return <main className="qa-page" key={page}><div className="qa-body">{content()}</div></main>;
}

type ManageProps={workspace:string;admin:boolean;update:()=>void};
function Connections({list,workspace,admin,update}:ManageProps & {list:Repository[]}) {
  const {error,pending,submit}=useSubmit();
  const slug=list.find(r=>r.gitHubSlug)?.gitHubSlug;
  return <div className="qa-stack">
    <h1>Connections</h1>
    <div className="qa-between"><h2>GitHub App</h2>
      {admin && slug && <Github url={"https://github.com/apps/"+slug+"/installations/new"}>Manage installation</Github>}</div>
    <p>Repositories need both GitHub App access and workspace approval. Pausing a connection stops new Git requests. Stored run recordings remain available.</p>
    {error && <p role="alert" className="qa-warning">{error}</p>}
    <div className="qa-list">{list.map(r=><div key={r.repo} className="qa-line">
      <Link className="qa-title" page="repositories" selection={{repo:r.repo}}>
        <strong>{r.repo}</strong>
        <small>{r.error || (r.connected===false?"Workspace access paused":(r.write?"Read and propose changes":"Read only"))}</small>
      </Link>
      <Status value={r.error?"Unavailable":r.connected===false?"Paused":"Connected"}/>
      {admin && <button className="btn" disabled={pending} onClick={()=>{
        const connected=r.connected===false;
        if(!connected && !window.confirm("Pause Git access to "+r.repo+" for this workspace?")) return;
        void submit(signal=>library(workspace,"connection",{repo:r.repo,connected},signal),update);
      }}>{r.connected===false?"Reconnect":"Pause"}</button>}
    </div>)}</div>
    {!list.length && <p className="qa-card">Ask the workspace owner to add a repository to the Twright configuration.</p>}
  </div>;
}
function RepoPage({source:r,workspace,admin,update}:ManageProps & {source:Repository}) {
  const {error,pending,submit}=useSubmit();
  const repo=r.repo;
  return <div className="qa-stack">
    <Link page="repositories">← Repositories</Link>
    <div className="qa-between"><h1>{repo}</h1><Github url={"https://github.com/"+repo}>Open in GitHub</Github></div>
    {(r.error||r.connected===false) && <p className="qa-warning">{r.error||"This connection is paused."} <Link page="connections">Connections</Link></p>}
    <div className="qa-card qa-stack">
      <h2>Test configuration</h2>
      <dl><dt>Default branch</dt><dd>{r.defaultBranch||"Unavailable"}</dd><dt>Suite root</dt><dd><code>{r.root}</code></dd>
        <dt>Application</dt><dd>{r.target || "No target"}</dd><dt>Driver</dt><dd>{r.driver || "Unavailable"}</dd>
        <dt>Your access</dt><dd>{r.connected===false||r.error?"Unavailable":r.write?"Read and propose changes":"Read only"}{r.run?" · Run approved tests":""}</dd></dl>
      {r.connected!==false && <div className="qa-row"><Link page="flows" selection={{repo}}>Test flows</Link>
        <Link page="pulls" selection={{repo}}>Pull requests</Link><Link page="runs" selection={{repo}}>Runs</Link></div>}
    </div>
    <div className="qa-card qa-stack">
      <div className="qa-between"><h2>PR reviews</h2><Status value={r.review}/></div>
      {r.reviewPrefix && <p>Automatic reviews are limited to branches starting with <code>{r.reviewPrefix}</code>.</p>}
      {admin && r.connected!==false && r.reviewPrefix && !r.error && <div><button className="btn" disabled={pending} onClick={()=>{
        const review=r.review==="automatic"?"manual":"automatic";
        if(review==="automatic" && !window.confirm("Enable automatic QA reviews for matching PRs? Reviews can use paid agent credits.")) return;
        void submit(signal=>library(workspace,"policy",{repo,review},signal),update);
      }}>{r.review==="automatic"?"Pause automatic reviews":"Enable automatic reviews"}</button></div>}
      {error && <p role="alert" className="qa-warning">{error}</p>}
    </div>
    <Link page="connections">Manage connections</Link>
  </div>;
}
