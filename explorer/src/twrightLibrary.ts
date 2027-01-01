import { useEffect, useRef, useState } from "react";
import { twrightRequest } from "./TwrightRuns";

export interface Repository {
  repo: string;
  root: string;
  defaultBranch: string;
  branches: string[];
  connected?: boolean;
  readOnlyBranches?: string[];
  target: string;
  driver: string;
  write: boolean;
  run: boolean;
  review: "off" | "manual" | "automatic";
  reviewPrefix?: string;
  gitHubSlug?: string;
  installationId?: number;
  error?: string;
}
export interface Inventory { repositories: Repository[]; admin: boolean }
export interface Flow { path: string; markdown: string }
export interface Tree {
  ref: string;
  sha: string;
  files: Flow[];
  changes: Array<{ path: string; status: "added" | "modified" | "removed"; before?: string }>;
  pull?: string;
}
export type Scope = "case" | "suite" | "all";
export interface Plan {
  repo: string; ref: string; sha: string; path: string; scope: Scope;
  target: string; driver: string; files: {path: string}[];
}
export interface Outcome {
  path: string; status: "pending" | "passed" | "failed" | "unverified";
  flowHash?:string; planHash?:string; reviewRevision?:string; evidenceHash?:string;
  pageErrorCount?:number; browserPosts?:number; items?:number; httpStatuses?:number[]; paymentRows?:string[];
  deliveries?:Array<{operation:string;attempt:number;outcome:string|number;traceId:string;deliveredDigest:string}>;
  bagsReturned?:number; purchaseErrorVisible?:boolean; lookupErrorVisible?:boolean;
  checks?: Array<{check:string; status:string}>; traceHash?: string; receipts?: number;
}
export interface Run extends Plan {
  id: string; createdAt: string;
  status: "queued" | "running" | "passed" | "failed" | "error";
  url?: string; error?: string; application?:string; files: Outcome[];
}
export interface Recording {
  id:string; repository:string; head:string; pr?:number; title:string; started:number; count:number; failed:number;
}

export function busy(run: Run) { return run.status === "running" || run.status === "queued"; }
export const parentOf = (path: string) => path.split("/").slice(0, -1).join("/");
export function titleOf(file: Flow) {
  const raw = file.markdown.match(/^name:[ \t]*(.*)$/m)?.[1]?.trim();
  return raw?.replace(/^(["'])(.*)\1$/, "$2") || file.path.split("/").pop()!;
}
export function selectFiles<T extends {path:string}>(files: T[], scope: Scope, path: string): T[] {
  if (scope === "all") return files;
  return files.filter(f => scope === "case" ? f.path === path : f.path.startsWith(path + "/"));
}
export function groupFiles<T extends {path:string}>(files: T[]) {
  const groups = new Map<string,T[]>();
  for (const file of files) {
    const folder = parentOf(file.path);
    if (!groups.has(folder)) groups.set(folder, []);
    groups.get(folder)!.push(file);
  }
  return groups;
}

export interface Folder { name:string; path:string; count:number; children: Map<string, Folder> }
export function folderTree(files: Flow[]) {
  const root: Folder = { name:"All flows", path:"", count:files.length, children:new Map() };
  for (const file of files) {
    let node = root;
    for (const name of file.path.split("/").slice(0, -1)) {
      if (!node.children.has(name)) {
        const path = node.path ? node.path + "/" + name : name;
        node.children.set(name, {name, path, count:0, children:new Map()});
      }
      node = node.children.get(name)!;
      node.count++;
    }
  }
  return root;
}

export function matchesPlan(plan:Plan, request:Pick<Plan,"repo"|"sha"|"ref"|"scope"|"path">, files: Flow[]) {
  const paths = new Set(files.map(f => f.path));
  return plan.repo === request.repo && plan.sha === request.sha && plan.ref === request.ref
    && plan.scope === request.scope && plan.path === request.path && files.length > 0
    && plan.files.length === files.length && plan.files.every(f=>paths.delete(f.path));
}

async function decode<T>(response:Response):Promise<T> {
  if (response.status === 401) throw Error("Your Blackbox session has expired. Reload and sign in.");
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    if (typeof body?.error === "string") throw Error(body.error);
    if (response.status === 403) throw Error("Access denied. Check the selected workspace and your permissions.");
    throw Error("Twright could not load this request (" + response.status + ").");
  }
  if (!body) throw Error("The server returned no results.");
  return body;
}
export async function library<T>(workspace:string, action:string, input:object = {}, signal?:AbortSignal) {
  const response = await twrightRequest(workspace, "/api/library", {
    method:"POST", body:JSON.stringify({...input,action}),
  }, signal ?? new AbortController().signal);
  return decode<T>(response);
}
export async function recordings(workspace:string, signal:AbortSignal) {
  return decode<Recording[]>(await twrightRequest(workspace,"/api/runs",{},signal));
}

// A previous response must never render under a changed workspace, repository or Git ref.
export function useResource<T>(key:string, load:(signal:AbortSignal)=>Promise<T>, poll?:(data:T)=>boolean) {
  const [value,set] = useState<{key:string; data?:T; error?:string}>();
  const [version,refresh] = useState(0);
  const loader = useRef({load,poll});
  loader.current = {load,poll};
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    async function fetchValue() {
      try {
        const data = await loader.current.load(controller.signal);
        if (controller.signal.aborted) return;
        set({key,data});
        if (loader.current.poll?.(data)) timer = window.setTimeout(fetchValue, 10000);
      } catch (e) {
        if (!controller.signal.aborted) set({key,error:(e as Error).message});
      }
    }
    void fetchValue();
    return () => { controller.abort(); window.clearTimeout(timer); };
  },[key,version]);
  return {
    data: value?.key === key ? value.data : undefined,
    error: value?.key === key ? value.error : undefined,
    retry: () => { set(undefined); refresh(n=>n+1); },
  };
}
