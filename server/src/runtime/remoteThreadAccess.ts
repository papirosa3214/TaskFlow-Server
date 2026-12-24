import db from "../db.js";
import {ordinaryRoleThread} from "../lib/threadRoleAccess.js";
import {roleTurnSocketForWorkspace,runOperation} from "../host/gateway.js";
import {LOCAL_MACHINE_ID,listMachines,getMachine} from "../host/machines.js";
import {createRemoteThreadState} from "./remoteThreadState.js";
import type {ThreadPlacement} from "./remoteThreadPlacement.js";

export const remoteThreadPilotEnabled=()=>process.env.TASKFLOW_REMOTE_ASSISTANT_ENABLED==="1";
const assistantId=()=> (db.prepare("SELECT id FROM users WHERE role_key='secretary' AND role='agent' AND type='ai' AND COALESCE(archived,0)=0").get() as {id:string}|undefined)?.id;
export function isRemoteThreadOwner(chatId:string,ownerId:string){
 const role=assistantId();
 return !!role&&ordinaryRoleThread(chatId,role,ownerId);
}
const empty=(chatId:string)=>!db.prepare("SELECT 1 FROM chat_messages WHERE chat_id=? AND COALESCE(is_session_marker,0)=0 LIMIT 1").get(chatId);
const ready=(p:ThreadPlacement)=>remoteThreadPilotEnabled()&&p.environmentId!==LOCAL_MACHINE_ID&&
 p.workspaceRoot!==null&&!p.workspaceRoot.split("/").some(part=>part.startsWith("."))&&
 p.workspaceMode==="local"&&p.branch===null&&!!roleTurnSocketForWorkspace(p.environmentId,p.workspaceRoot);
let savedState:ReturnType<typeof createRemoteThreadState>|undefined;
export function remoteThreadState(){
 // Migrations run before live routing. Older isolated unit fixtures that
 // intentionally do not run migrations never get an implicit remote bind.
 if(savedState)return savedState;
 return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='remote_thread_drafts'").get()
  ? (savedState=createRemoteThreadState(db,ready,isRemoteThreadOwner,empty)):null;
}
export function remoteThreadEnvironments(){
 if(!remoteThreadPilotEnabled())return [];
 return listMachines().filter(m=>m.id!==LOCAL_MACHINE_ID&&!m.revoked_at).map(m=>({
  id:m.id,name:m.name,roots:m.allowed_roots.filter(root=>ready({chatId:"draft",firstMessageId:"draft",environmentId:m.id,workspaceRoot:root,workspaceMode:"local",branch:null}))
 }));
}

/** Owner folder browser on the selected machine, within currently agreed
 * roots. No arbitrary command and no secret-file contents. */
export async function remoteWorkspaceListing(machineId:string,requested:string,files=false,within?:string){
 const roots=remoteThreadEnvironments().find(m=>m.id===machineId)?.roots??[];
 const root=within??roots.find(root=>requested===root||requested.startsWith(root+"/"));
 const allowed=(candidate:string)=>roots.some(base=>candidate===base||candidate.startsWith(base+"/"))&&
  (!within||candidate===within||candidate.startsWith(within+"/"))&&
  !candidate.split("/").some(part=>part.startsWith(".")||part==="node_modules")&&!!roleTurnSocketForWorkspace(machineId,candidate);
 if(!requested&&!files)return {path:"",parent:null,entries:roots.map(path=>({name:path.split("/").at(-1)??path,path,git:false}))};
 if(!root||!allowed(requested))throw Error("Папка вне разрешённых корней или машина недоступна.");
 const response=await runOperation(machineId,"ls",{path:requested},{timeoutMs:5000});
 if(!response.ok||!allowed(requested))throw Error("Папка недоступна.");
 const data=response.data as {path?:unknown;entries?:unknown};
 if(data?.path!==requested||!Array.isArray(data.entries))throw Error("Неверный список папок.");
 const entries=data.entries.filter((e:any)=>e&&typeof e.name==="string"&&!e.name.includes("/")&&!e.name.startsWith(".")&&e.name!=="node_modules"&&
  !/^credentials(?:\.|$)|\.(?:pem|p12|pfx|key|age)$/i.test(e.name)&&e.path===requested+"/"+e.name&&
  (e.type==="dir"||files&&e.type==="file")).slice(0,2000).map((e:any)=>files
  ? {name:e.name,path:e.path,kind:e.type==="dir"?"directory":"file",size:Number.isFinite(e.size)?e.size:0}
  : {name:e.name,path:e.path,git:false});
 const parent=requested===root?(files?null:""):requested.slice(0,requested.lastIndexOf("/"));
 return files?{path:requested,root,parent,kind:"directory",entries}:{path:requested,parent,entries};
}
export function remoteWorkspaceOf(chatId:string){
 const state=remoteThreadState();const placement=state?.placement(chatId),draft=state?.getDraft(chatId);
 const selected=placement??draft;
 return selected?{environmentId:selected.environmentId,workspaceRoot:selected.workspaceRoot!,locked:!!placement,name:getMachine(selected.environmentId)?.name??"Mac"}:null;
}
