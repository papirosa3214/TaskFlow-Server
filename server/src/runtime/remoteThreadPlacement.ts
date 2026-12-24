// T3-style first-turn binding. The selected environment owns the execution
// session; changing a transport route must never change this placement.
// This internal store is deliberately not installed in the live schema yet.
import type Database from "better-sqlite3";
import {posix} from "node:path";
import {LOCAL_MACHINE_ID} from "../host/machines.js";

export type ThreadPlacement=Readonly<{
 chatId:string; environmentId:string; firstMessageId:string;
 workspaceRoot:string|null; workspaceMode:"local"|"worktree"; branch:string|null;
}>;

export const REMOTE_THREAD_PLACEMENT_SCHEMA=
 "CREATE TABLE IF NOT EXISTS remote_thread_placements ("+
 " chat_id TEXT PRIMARY KEY NOT NULL, environment_id TEXT NOT NULL,"+
 " first_message_id TEXT NOT NULL UNIQUE, workspace_root TEXT,"+
 " workspace_mode TEXT NOT NULL CHECK(workspace_mode IN ('local','worktree')), branch TEXT"+
 ") STRICT;";

const safe=(value:unknown,max:number):value is string=>typeof value==="string"&&value.length>0&&value.length<=max&&!/[\x00-\x1f\x7f]/u.test(value);
function validate(p:ThreadPlacement){
 if(!safe(p.chatId,160)||!safe(p.environmentId,160)||!safe(p.firstMessageId,160))
  throw Error("Нет идентификатора треда, среды или первого сообщения.");
 if(p.workspaceMode!=="local"&&p.workspaceMode!=="worktree")throw Error("Неизвестный тип рабочей копии.");
 if(p.workspaceRoot===null){
  if(p.environmentId!==LOCAL_MACHINE_ID||p.workspaceMode!=="local"||p.branch!==null)throw Error("Папка на выбранной машине обязательна.");
 }else if(!safe(p.workspaceRoot,4096)||!posix.isAbsolute(p.workspaceRoot)||p.workspaceRoot==="/"||
          posix.normalize(p.workspaceRoot)!==p.workspaceRoot||p.workspaceRoot.endsWith("/"))
  throw Error("Папка должна быть каноническим абсолютным путём на выбранной машине.");
 if(p.branch!==null&&!safe(p.branch,256))throw Error("Некорректное имя ветки.");
}

function same(a:ThreadPlacement,b:ThreadPlacement):boolean{
 return a.chatId===b.chatId&&a.environmentId===b.environmentId&&a.firstMessageId===b.firstMessageId&&
 a.workspaceRoot===b.workspaceRoot&&a.workspaceMode===b.workspaceMode&&a.branch===b.branch;
}

/** Caller must authenticate the owner and resolve the actual folder on the
 * selected environment, not infer authority from its path or IP address.
 * The ready callback must check exact host capability AND current scope.
 * Install the placement and first message in one outer transaction. */
export function createRemoteThreadPlacements(db:Database.Database,ready:(p:ThreadPlacement)=>boolean){
 const read=db.prepare("SELECT chat_id AS chatId, environment_id AS environmentId, first_message_id AS firstMessageId, workspace_root AS workspaceRoot, workspace_mode AS workspaceMode, branch FROM remote_thread_placements WHERE chat_id=?");
 const insert=db.prepare("INSERT INTO remote_thread_placements(chat_id,environment_id,first_message_id,workspace_root,workspace_mode,branch) VALUES(@chatId,@environmentId,@firstMessageId,@workspaceRoot,@workspaceMode,@branch)");
 const get=(chatId:string):ThreadPlacement|null=>(read.get(chatId) as ThreadPlacement|undefined)??null;
 const assertReady=(p:ThreadPlacement)=>{if(!ready(p))throw Error("Недоступная машина или рабочая папка; тред на другой машине не запускается.");};
 const bind=db.transaction((p:ThreadPlacement):ThreadPlacement=>{
  validate(p);
  const existing=get(p.chatId);
  if(existing){
   if(!same(existing,p))throw Error("Другой запуск, машина или папка для уже созданного треда.");
   return existing;
  }
  assertReady(p);
  insert.run(p);
  return {...p};
 });
 const requireReady=(chatId:string):ThreadPlacement=>{
  const placement=get(chatId);
  if(!placement)throw Error("У треда ещё нет выбранной среды выполнения.");
  assertReady(placement);
  return placement;
 };
 return {bind:bind.immediate,get,requireReady};
}
