import { useEffect, useMemo, useRef, useState } from "react";
import { openQa } from "./twrightRoute";
import {
  busy, folderTree, groupFiles, library, matchesPlan, parentOf, selectFiles, titleOf, useResource,
  type Flow, type Folder, type Plan, type Repository, type Run, type Scope, type Tree,
} from "./twrightLibrary";
import { Dialog, Github, Link, Pending, RepoSelect, Status, useSubmit } from "./TwrightControls";

type Props = { workspace:string; source:Repository; repositories:Repository[]; update:()=>void };
type Edit = "create" | "edit" | "fork" | "move";
const labels:Record<Edit,string> = {create:"New flow",edit:"Edit flow",fork:"Fork flow",move:"Move flow"};
const runLabels = {case:"Run case",suite:"Run suite",all:"Run full regression"};

export function TwrightFlows(props: Props) {
  const {workspace,repositories}=props;
  const params=new URLSearchParams(location.search);
  const repo=props.source.repo;
  const ref=params.get("ref") || props.source.defaultBranch;
  const source=props.source.readOnlyBranches?.includes(ref)?{...props.source,write:false,run:false}:props.source;
  const path=params.get("path") || "";
  const tree=useResource([workspace,repo,ref].join(":"), signal=>library<Tree>(workspace,"tree",{repo,ref},signal));
  const refs=[...new Set([source.defaultBranch,...source.branches,ref])];
  const hosted=source.run && ref===source.defaultBranch;
  const [edit,setEdit] = useState<Edit>();
  const [scope,setScope] = useState<Scope>();
  const all=tree.data?.files ?? [];
  const file=path ? all.find(f=>f.path===path) : undefined;
  const folder=file ? parentOf(path) : path;
  const changing=params.has("changes");
  const changes=tree.data?.changes?.length ?? 0;
  const main=ref===source.defaultBranch;
  const onSave=(next:{ref:string;sha:string},path:string)=>{
    setEdit(undefined);
    if(next.ref===ref) tree.retry();
    openQa("flows",{repo,ref:next.ref,path});
    props.update();
  };
  const run=(kind:Scope)=>setScope(kind);
  // Dialog actions are always for the currently displayed file or folder.
  useEffect(()=>{setEdit(undefined);setScope(undefined);},[repo,ref,path,changing]);
  if (tree.data && params.has("sha") && params.get("sha")!==tree.data.sha) return <div className="qa-card qa-stack">
    <h2>This test branch has moved</h2>
    <p>The branch now points to a different commit than the pull request you selected.</p>
    <Link page="flows" selection={{repo,ref}}>Browse the current branch</Link>
  </div>;
  return <>
    <div className="qa-between">
      <h1>Test flows</h1>
      <div className="qa-row">
        {source.write && tree.data && <button className="btn" onClick={()=>setEdit("create")}>＋ New flow</button>}
        {hosted && all.length>0 && <button className={"btn"+(path?"":" primary")} onClick={()=>run("all")}>Run all {all.length}</button>}
      </div>
    </div>
    <div className="qa-between qa-rule">
      <div className="qa-row">
        <RepoSelect list={repositories} active={repo} onChange={repo=>openQa("flows",{repo})}/>
        <select aria-label="Test revision" value={ref} onChange={e=>openQa("flows",{repo,ref:e.target.value})}>
          {refs.map(x=><option key={x} value={x}>{x}</option>)}
        </select>
        {tree.data && <Github url={gitUrl(source,tree.data.sha,"")}><code>{tree.data.sha.slice(0,8)}</code></Github>}
        {!source.write && <Status value="Read only"/>}
      </div>
      {changing ? <Link page="flows" selection={{repo,ref}}>Back to flows</Link> :
        <Link page="flows" selection={{repo,ref,changes:"1"}}>Proposed changes{changes ? " ("+changes+")" : ""}</Link>}
    </div>
    {source.error && <p role="alert" className="qa-warning">{source.error}</p>}
    {!main && <div className="qa-warning">Reviewing a test branch. Runs use verified revisions on {source.defaultBranch}. <Link page="flows" selection={{repo}}>View {source.defaultBranch}</Link></div>}
    {!tree.data ? <Pending resource={tree} label="Git files"/> :
      changing ? <Changes workspace={workspace} source={source} tree={tree.data} reload={tree.retry}/> :
      <div className="qa-grid">
        <aside className="qa-folders">
          <div className="qa-between"><h3>{repo.split("/").at(-1)}</h3><Link page="repositories" selection={{repo}}>Repository</Link></div>
          <small className="qa-root" title={source.root}>{source.root}/</small>
          <FolderTree key={repo+":"+ref} files={all} repo={repo} revision={ref} folder={folder}/>
          <div className="qa-foot">{source.target || "No execution target"}{source.driver && <p>{source.driver}</p>}</div>
        </aside>
        <div>
        {file ?
          <CasePage key={path} file={file} tree={tree.data} source={source} setEdit={setEdit} run={hosted?run:undefined} workspace={workspace}/> :
          <FileList key={repo+":"+ref+":"+folder} tree={tree.data} folder={folder} source={source}
            workspace={workspace} run={hosted?run:undefined}/>}
        </div>
      </div>}
    {edit && tree.data && <Editor workspace={workspace} source={source} tree={tree.data} folder={folder} file={edit==="create"?undefined:file}
      operation={edit} close={()=>setEdit(undefined)} onSave={onSave}/>}
    {scope && hosted && tree.data && <Preview workspace={workspace} repo={repo} tree={tree.data}
      path={scope==="all"?"":path} scope={scope} close={()=>setScope(undefined)}/>}
  </>;
}

function gitUrl(source:Repository,sha:string,path:string) {
  const url="https://github.com/"+source.repo+(path?"/blob/":"/tree/")+sha+"/";
  return url+[source.root,path].join("/").split("/").filter(Boolean).map(encodeURIComponent).join("/");
}

function FolderTree({files,repo,revision,folder}:{files:Flow[];repo:string;revision:string;folder:string}) {
  const [opened,expand]=useState<Set<string>>(new Set());
  const root=useMemo(()=>folderTree(files),[files]);
  useEffect(()=>{
    expand(old=>{
      const next=new Set(old);
      let path=folder;
      while(path){next.add(path);path=parentOf(path);}
      return next;
    });
  },[folder]);
  function node(item:Folder):React.ReactNode {
    const open=!item.path || opened.has(item.path);
    const expandable=item.path && item.children.size>0;
    return <li key={item.path}>
      <div className={folder===item.path?"selected":""}>
        {expandable && <button aria-expanded={open} aria-label={"Toggle "+item.path} onClick={()=>{
          const next=new Set(opened);
          if(open) next.delete(item.path); else next.add(item.path);
          expand(next);
        }}>{open?"⌄":"›"}</button>}
        <Link page="flows" selection={{repo,ref:revision,path:item.path}}>
          <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
            <path d={item.path?"M2 5q0-1 1-1h5l2 2h7q1 0 1 1v8q0 1-1 1H3q-1 0-1-1z":"M6 5h11M6 10h11M6 15h11M2 5h2M2 10h2M2 15h2"}/>
          </svg>
          <span>{item.name}</span><code>{item.count}</code>
        </Link>
      </div>
      {open && item.children.size>0 && <ul>{[...item.children.values()].map(node)}</ul>}
    </li>;
  }
  return <nav aria-label="Suite folders"><ul>{node(root)}</ul></nav>;
}

// Only annotate a file with evidence from this exact repository, path and revision.
function useHistory(workspace:string,source:Repository,tree:Tree) {
  const repo=source.repo;
  const history=useResource(workspace+":"+repo,signal=>library<{runs:Run[]}>(workspace,"runs",{repo},signal),data=>data.runs.some(busy));
  const latest=new Map<string,Run>();
  for(const run of (history.data?.runs ?? []).slice().sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt))) {
    if (run.repo!==repo || run.sha!==tree.sha) continue;
    for (const f of run.files) if(!latest.has(f.path)) latest.set(f.path,run);
  }
  return {latest,error:history.error};
}

type BrowserProps={workspace:string;tree:Tree;source:Repository;run?:(scope:Scope)=>void};
function FileList({workspace,tree,source,folder,run}:BrowserProps & {folder:string}) {
  const {latest,error}=useHistory(workspace,source,tree);
  const [query,search]=useState("");
  const [filter,setFilter]=useState("");
  const files=selectFiles(tree.files,folder?"suite":"all",folder);
  const repo=source.repo;
  const result=(path:string)=>latest.get(path)?.files.find(f=>f.path===path)?.status || "Not run";
  const visible=files.filter(f=>(!filter || filter===result(f.path)) &&
    (titleOf(f)+" "+f.path).toLowerCase().includes(query.trim().toLowerCase()));
  if(!files.length) return <div className="qa-card">
    <h2>{folder?"Folder unavailable":"No saved flows"}</h2>
    <p>{folder?"This folder does not exist at the selected revision.":"This repository can use pull request checks without any saved Twright tests."}</p>
    {folder?<Link page="flows" selection={{repo,ref:tree.ref}}>All flows</Link>:<Link page="pulls" selection={{repo}}>Review pull requests</Link>}
  </div>;
  return <>
    <div className="qa-between">
      <h2>{folder||"All flows"} <span className="qa-count">{files.length}</span></h2>
      {folder && run && <button className="btn primary" onClick={()=>run("suite")}>Run suite · {files.length}</button>}
    </div>
    <p className="qa-sub">{run ? "Results on "+tree.sha.slice(0,8) : "Browse saved Markdown at this revision."}</p>
    {error && <div role="alert" className="qa-warning">Run history unavailable. {error}</div>}
    <div className="qa-row qa-filter">
      <input type="search" aria-label="Find flows" placeholder="Find by ID, name or path" value={query} onChange={e=>search(e.target.value)}/>
      <select aria-label="Run status" value={filter} onChange={e=>setFilter(e.target.value)}>
        <option value="">All outcomes</option>
        {[...new Set(files.map(f=>result(f.path)))].map(v=><option value={v} key={v}>{v}</option>)}
      </select>
    </div>
    {visible.length<files.length && <p>{visible.length} of {files.length} shown · Run scope unchanged</p>}
    <div className="qa-list">
      <div className="qa-line qa-head"><span>Test case</span><span>Latest result</span>{run && <span>Run</span>}</div>
      {visible.map(f=>{
        const previous=latest.get(f.path);
        return <div key={f.path} className="qa-line">
          <Link page="flows" selection={{repo,ref:tree.ref,path:f.path}} className="qa-title">
            <strong>{titleOf(f)}</strong><code>{f.path}</code></Link>
          {previous?<Link page="runs" selection={{repo,result:previous.id,path:f.path}}><Status value={result(f.path)}/></Link>:<small>{error?"Unknown":"Not run"}</small>}
          {run && <RunFileButton file={f} workspace={workspace} tree={tree} repo={repo}/>}
        </div>;
      })}
      {!visible.length && <p className="qa-card">No matching files in this folder.</p>}
    </div>
  </>;
}
function RunFileButton({file,workspace,tree,repo}:{file:Flow;workspace:string;tree:Tree;repo:string}) {
  const [show,setShow]=useState(false);
  return <>
    <button className="btn qa-play" title="Run this case" aria-label={"Run "+file.path} onClick={()=>setShow(true)}>▷</button>
    {show && <Preview workspace={workspace} repo={repo} tree={tree} path={file.path} scope="case" close={()=>setShow(false)}/>}
  </>;
}

function CasePage({file,tree,source,workspace,setEdit,run}:BrowserProps & {file:Flow;setEdit:(op:Edit)=>void}) {
  const {latest}=useHistory(workspace,source,tree);
  const last=latest.get(file.path);
  const repo=source.repo;
  return <article className="qa-stack">
    <Link page="flows" selection={{repo,ref:tree.ref,path:parentOf(file.path)}}>← {parentOf(file.path)||"All flows"}</Link>
    <h2>{titleOf(file)}</h2>
    <Github url={gitUrl(source,tree.sha,file.path)}><code>{file.path}</code></Github>
    <div className="qa-between">
      <div className="qa-row">{source.write && (["edit","move","fork"] as Edit[]).map(op=>
        <button className="btn" key={op} onClick={()=>setEdit(op)}>{labels[op].split(" ")[0]}</button>)}</div>
      {run && <button className="btn primary" onClick={()=>run("case")}>Run case</button>}
    </div>
    {last && <Link page="runs" selection={{repo,result:last.id,path:file.path}}>Inspect latest result · {last.files.find(x=>x.path===file.path)?.status} →</Link>}
    <div className="qa-card qa-markdown">
      {file.markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\s*\r?\n/,"").trim().split(/\r?\n/).map((line,i)=>
        /^#{1,4}\s+/.test(line) ? <h3 key={i}>{line.replace(/^#+\s+/,"")}</h3> : <div key={i}>{line}</div>)}
    </div>
    <details><summary>View Markdown</summary><pre>{file.markdown}</pre></details>
  </article>;
}

function Editor({workspace,source,tree,folder,file,operation,close,onSave}: {
  workspace:string;source:Repository;tree:Tree;folder:string;file?:Flow;operation:Edit;close:()=>void;
  onSave:(next:{ref:string;sha:string},path:string)=>void;
}) {
  const [path,rename]=useState(file?.path.replace(/\.flow\.md$/, operation==="fork"?"-copy.flow.md":".flow.md") ?? (folder?folder+"/":""));
  const [markdown,write]=useState(file?.markdown ?? "---\nname: \"\"\n---\n\n## Steps\n\n1. \n\n## Expected Outcome\n\n- ");
  const {error,pending,submit}=useSubmit();
  const sourcePath=operation==="move"||operation==="fork"?file?.path:undefined;
  const collision=tree.files.some(f=>f.path===path && operation!=="edit");
  return <Dialog title={labels[operation]} close={close} busy={pending}>
    <form className="qa-stack" onSubmit={e=>{
      e.preventDefault();
      void submit(signal=>library<{ref:string;sha:string}>(workspace,"save",{
        repo:source.repo,ref:tree.ref,sha:tree.sha,path,sourcePath,operation,
        ...(operation==="move"?{}:{markdown}),
      },signal),next=>onSave(next,path));
    }}>
      <small>{source.repo} · {source.root}/ · {tree.sha.slice(0,8)}</small>
      {sourcePath && <p>From <code>{sourcePath}</code></p>}
      <label>Path within the suite
        <input required readOnly={operation==="edit"} placeholder="folder/name.flow.md" value={path} onChange={e=>rename(e.target.value)} />
      </label>
      {collision && <small role="alert">That path is already in use. Choose another file name.</small>}
      {operation!=="move" && <label>Markdown
        <textarea rows={14} required spellCheck={false} value={markdown} onChange={e=>write(e.target.value)} />
      </label>}
      <p className="qa-sub">This creates a Git commit on a test branch. The default branch stays unchanged.</p>
      {error && <p className="qa-warning" role="alert">{error}</p>}
      <div className="qa-between">
        <button className="btn" type="button" disabled={pending} onClick={close}>Cancel</button>
        <button className="btn primary" type="submit" disabled={pending||collision||!path.endsWith(".flow.md")||(operation==="edit" && file?.markdown===markdown)}>
          {pending?"Saving…":"Save to draft"}</button>
      </div>
    </form>
  </Dialog>;
}

function Changes({workspace,source,tree,reload}:{workspace:string;source:Repository;tree:Tree;reload:()=>void}) {
  const {error,pending,submit}=useSubmit();
  const repo=source.repo;
  const [pull,setPull]=useState(tree.pull);
  return <div className="qa-stack">
    <div className="qa-between">
      <h2>Proposed changes</h2>
      {pull ? <Github url={pull}>Review test PR</Github> :
        source.write && tree.changes.length>0 && <button className="btn primary" disabled={pending} onClick={()=>
          void submit(signal=>library<{pull:string}>(workspace,"propose",{repo,ref:tree.ref,sha:tree.sha},signal),
            value=>{setPull(value.pull);reload();})}>{pending?"Creating…":"Create test PR"}</button>}
    </div>
    {error && <p className="qa-warning" role="alert">{error}</p>}
    {!tree.changes.length && <div className="qa-card">
      <p>No changes on this revision. Select a test branch to inspect the proposed files.</p>
      {source.branches.filter(b=>b!==tree.ref && b!==source.defaultBranch).map(ref=>
        <Link key={ref} page="flows" selection={{repo,ref,changes:"1"}}>{ref} →</Link>)}
    </div>}
    {tree.changes.map(change=>{
      const after=tree.files.find(f=>f.path===change.path);
      return <section className="qa-card qa-stack" key={change.path}>
        <div className="qa-row"><Status value={change.status}/>{after?
          <Link page="flows" selection={{repo,ref:tree.ref,path:change.path}}>{change.path}</Link>:change.path}</div>
        <div className="qa-split">
          {change.before && <div><h3>{source.defaultBranch}</h3><pre>{change.before}</pre></div>}
          {after && <div><h3>{tree.ref}</h3><pre>{after.markdown}</pre></div>}
        </div>
      </section>;
    })}
  </div>;
}

function Preview({workspace,repo,tree,path,scope,close}:{
  workspace:string; repo:string; tree:Tree; path:string; scope:Scope; close:()=>void;
}) {
  const request={repo,ref:tree.ref,sha:tree.sha,path,scope};
  const resource=useResource(JSON.stringify(request),signal=>library<Plan>(workspace,"preview",request,signal));
  const {error,pending,submit}=useSubmit();
  const plan=resource.data;
  const files=selectFiles(tree.files,scope,path);
  const exact=plan && matchesPlan(plan,request,files);
  const focus=useRef<HTMLButtonElement>(null);
  return <Dialog title={runLabels[scope]} close={close} busy={pending}>
    {!plan ? <Pending resource={resource} label="run preview"/> :
      !exact ? <div role="alert" className="qa-warning">The selected files or revision changed. Refresh the suite before running.</div> :
      <div className="qa-stack">
        <dl><dt>Repository</dt><dd>{repo}</dd><dt>Test source</dt><dd>{plan.ref} · <code>{plan.sha.slice(0,8)}</code></dd>
          <dt>Selection</dt><dd>{path||"Full regression"}</dd><dt>Driver</dt><dd>{plan.driver}</dd>
          <dt>Application</dt><dd>{plan.target}</dd></dl>
        <h3>{files.length} {files.length===1?"case":"cases"} selected</h3>
        {scope==="case"?<p>{titleOf(files[0])}</p>:<div className="qa-manifest">
          {[...groupFiles(files)].map(([folder,items])=>
            <details key={folder}><summary>{folder||"Root"} · {items.length}</summary>
              {items.map(f=><p key={f.path}><code>{f.path}</code> · {titleOf(f)}</p>)}</details>)}
        </div>}
        <p className="qa-sub">Confirm to start a run against the selected build. This uses runner time.</p>
        {error && <p className="qa-warning" role="alert">{error}</p>}
        <div className="qa-between"><button className="btn" disabled={pending} ref={focus} onClick={close}>Cancel</button>
          <button className="btn primary" disabled={pending} onClick={()=>
            void submit(signal=>library<{id:string}>(workspace,"run",request,signal),
              result=>openQa("runs",{repo,result:result.id}))}>{pending?"Starting…":"Start run"}</button></div>
      </div>}
  </Dialog>;
}
