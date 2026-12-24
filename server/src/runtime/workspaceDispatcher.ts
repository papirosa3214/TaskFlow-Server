// One authoritative dispatcher for ordinary project work on a connected host.
// Never infer that a folder is free merely because git status is empty: an
// active or unfinished lease also reserves it. Only GitHub-merged clean work
// is released. The old card-task merge queue is not involved.
import {randomUUID} from "node:crypto";
import type Database from "better-sqlite3";
import db from "../db.js";
import {resolveMachine,runOperation,isMachineOnline} from "../host/gateway.js";

export type WorkspaceLease={
 id:string;machineId:string;repo:string;holder:string;branch:string;
 path:string|null;mode:"primary"|"worktree";state:"allocating"|"active"|"idle"|"released";baseSha:string|null;
};
export type WorkspaceHostResult={path?:string|null;branch:string;mode?:"primary"|"worktree";base?:string;state?:"pending"|"released";main?:string};
type Host=(machineId:string,args:Record<string,unknown>,signal?:AbortSignal)=>Promise<WorkspaceHostResult>;
export const WORKSPACE_LEASE_SCHEMA=`CREATE TABLE IF NOT EXISTS project_workspace_leases(
 id TEXT PRIMARY KEY,machine_id TEXT NOT NULL,repo TEXT NOT NULL,holder TEXT NOT NULL,branch TEXT NOT NULL UNIQUE,
 path TEXT,mode TEXT NOT NULL CHECK(mode IN ('primary','worktree')),
 state TEXT NOT NULL CHECK(state IN ('allocating','active','idle','released')),base_sha TEXT,
 updated_at TEXT NOT NULL DEFAULT(datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS project_workspace_active_holder ON project_workspace_leases(machine_id,repo,holder) WHERE state<>'released';
CREATE UNIQUE INDEX IF NOT EXISTS project_workspace_primary ON project_workspace_leases(machine_id,repo) WHERE state<>'released' AND mode='primary';`;
const fields="id,machine_id machineId,repo,holder,branch,path,mode,state,base_sha baseSha";
export function createWorkspaceDispatcher(database:Database.Database,host:Host){
 database.exec(WORKSPACE_LEASE_SCHEMA);
 const byId=(id:string)=>database.prepare("SELECT "+fields+" FROM project_workspace_leases WHERE id=?").get(id) as WorkspaceLease|undefined;
 const holder=(machineId:string,repo:string,owner:string)=>database.prepare("SELECT "+fields+" FROM project_workspace_leases WHERE machine_id=? AND repo=? AND holder=? AND state<>'released'").get(machineId,repo,owner) as WorkspaceLease|undefined;
 const serials=new Map<string,Promise<void>>();
 async function serial<T>(machineId:string,repo:string,fn:()=>Promise<T>):Promise<T>{
  const key=JSON.stringify([machineId,repo]);
  const prev=serials.get(key)??Promise.resolve();
  let resolve!:()=>void;
  const gate=new Promise<void>(r=>resolve=r),tail=prev.then(()=>gate);
  serials.set(key,tail);await prev;
  try{return await fn();}finally{resolve();if(serials.get(key)===tail)serials.delete(key);}
 }
 const reserve=database.transaction((machineId:string,repo:string,owner:string)=>{
  const prior=holder(machineId,repo,owner);if(prior)return prior;
  const busy=database.prepare("SELECT 1 FROM project_workspace_leases WHERE machine_id=? AND repo=? AND mode='primary' AND state<>'released'").get(machineId,repo);
  const id=randomUUID(),branch="taskflow/"+id;
  database.prepare("INSERT INTO project_workspace_leases(id,machine_id,repo,holder,branch,mode,state) VALUES(?,?,?,?,?,?,'allocating')").run(id,machineId,repo,owner,branch,busy?"worktree":"primary");
  return byId(id)!;
 });
 async function releaseInside(row:WorkspaceLease,signal?:AbortSignal){
  if(row.state==="released")return true;
  // Do not release running or uncertain allocations from a background sweep.
  if(row.state!=="idle")return false;
  const r=await host(row.machineId,{action:"release",repo:row.repo,taskId:row.id,branch:row.branch},signal);
  if(r.branch!==row.branch||r.state!=="released")return false;
  database.prepare("UPDATE project_workspace_leases SET state='released',updated_at=datetime('now') WHERE id=? AND state='idle'").run(row.id);
  return true;
 }
 async function acquire(input:{machineId:string;repo:string;holder:string},signal?:AbortSignal):Promise<WorkspaceLease>{
  return serial(input.machineId,input.repo,async()=>{
   signal?.throwIfAborted();
   // Reconcile finished work before allocating a new branch. Active/dirty
   // leases are never stolen, including after a server crash.
   const idle=database.prepare("SELECT "+fields+" FROM project_workspace_leases WHERE machine_id=? AND repo=? AND state='idle'").all(input.machineId,input.repo) as WorkspaceLease[];
   for(const row of idle)try{await releaseInside(row,signal);}catch{/* remote unavailable or changed; keep lease */}
   const row=reserve(input.machineId,input.repo,input.holder);
   const r=await host(row.machineId,{action:"acquire",repo:row.repo,taskId:row.id,branch:row.branch,preferPrimary:row.mode==="primary",baseSha:row.baseSha},signal);
   if(r.branch!==row.branch||typeof r.path!=="string"||!r.path.startsWith("/")||
     (r.mode!=="primary"&&r.mode!=="worktree")||typeof r.base!=="string"||!/^[a-f0-9]{40,64}$/.test(r.base)||
     (r.mode==="primary"&&(row.mode!=="primary"||r.path!==row.repo))||
     (r.mode==="worktree"&&r.path===row.repo))throw Error("Хост вернул непроверенное назначение рабочей папки.");
   if(row.path&&(row.path!==r.path||row.mode!==r.mode))throw Error("Назначенная рабочая папка изменилась вне диспетчера.");
   database.prepare("UPDATE project_workspace_leases SET path=?,mode=?,state='active',base_sha=COALESCE(base_sha,?),updated_at=datetime('now') WHERE id=?").run(r.path,r.mode,r.base,row.id);
   return byId(row.id)!;
  });
 }
 async function idle(id:string,signal?:AbortSignal){
  const row=byId(id);if(!row||row.state==="released")return true;
  return serial(row.machineId,row.repo,async()=>{
   const current=byId(id);if(!current||current.state==="released")return true;
   if(current.state==="allocating")return false;
   database.prepare("UPDATE project_workspace_leases SET state='idle',updated_at=datetime('now') WHERE id=?").run(id);
   return releaseInside(byId(id)!,signal);
  });
 }
 async function reconcile(online:(id:string)=>boolean=()=>true){
  const rows=database.prepare("SELECT "+fields+" FROM project_workspace_leases WHERE state='idle'").all() as WorkspaceLease[];
  for(const row of rows)if(online(row.machineId))try{await serial(row.machineId,row.repo,async()=>releaseInside(byId(row.id)!));}catch{/* preserve and try next time */}
 }
 return {acquire,idle,reconcile,byId};
}
const dispatcher=createWorkspaceDispatcher(db,async(machineId,args,signal)=>{
 const result=await runOperation(machineId,"git_worktree",args,{signal,timeoutMs:120_000});
 if(!result.ok)throw Error(result.error);
 if(!result.data||typeof result.data!=="object")throw Error("Машина не поддерживает серверный диспетчер рабочих папок.");
 return result.data as WorkspaceHostResult;
});
export function resolveWorkspaceMachine(name:string,cwd?:string){
 const machine=resolveMachine(name);
 if(!machine||machine.revoked_at||machine.id==="server-110"||!isMachineOnline(machine.id))throw Error("Выбранная удалённая машина не на связи.");
 const root=cwd?machine.allowed_roots.filter(p=>cwd===p||cwd.startsWith(p+"/")).sort((a,b)=>b.length-a.length)[0]:
  machine.allowed_roots.length===1?machine.allowed_roots[0]:undefined;
 if(!root)throw Error("Укажи рабочую папку из подключённых корней машины.");
 if(cwd&&(cwd.split("/").includes("..")||cwd.includes("\x00")))throw Error("Укажи канонический путь рабочей папки.");
 return {machine,root,relative:cwd&&cwd!==root?cwd.slice(root.length+1):""};
}
export const acquireProjectWorkspace=dispatcher.acquire;
export const settleProjectWorkspace=dispatcher.idle;
export const reconcileProjectWorkspaces=()=>dispatcher.reconcile(isMachineOnline);
