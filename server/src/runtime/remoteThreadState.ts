import type Database from "better-sqlite3";
import {createRemoteThreadPlacements,REMOTE_THREAD_PLACEMENT_SCHEMA,type ThreadPlacement} from "./remoteThreadPlacement.js";
import {REMOTE_ROLE_TURN_SCHEMA,type RemoteRoleTurn,type RemoteRoleTurnTicket} from "./remoteRoleTurnLease.js";

export const REMOTE_THREAD_STATE_SCHEMA=REMOTE_THREAD_PLACEMENT_SCHEMA+REMOTE_ROLE_TURN_SCHEMA+`
 CREATE TABLE IF NOT EXISTS remote_thread_drafts (
   chat_id TEXT PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL,
   environment_id TEXT NOT NULL, workspace_root TEXT NOT NULL
 ) STRICT;
 CREATE TABLE IF NOT EXISTS remote_thread_receipts (
   delivery_id TEXT PRIMARY KEY NOT NULL, chat_id TEXT NOT NULL,
   role_id TEXT NOT NULL, generation INTEGER NOT NULL,
   machine_id TEXT NOT NULL, attempt_id TEXT NOT NULL UNIQUE,
   session_id TEXT NOT NULL, text TEXT NOT NULL
  ) STRICT;
 CREATE TABLE IF NOT EXISTS remote_thread_context (
  chat_id TEXT NOT NULL, role_id TEXT NOT NULL, generation INTEGER NOT NULL,
  session_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
  tokens INTEGER NOT NULL, context_window INTEGER NOT NULL, measured_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'measured' CHECK(status IN ('measured','after_compaction')),
  PRIMARY KEY(chat_id,role_id)
 ) STRICT;
`;
export type RemoteThreadDraft={chatId:string;ownerId:string;environmentId:string;workspaceRoot:string};

export class RemoteThreadConflict extends Error{}
const id=(s:unknown):s is string=>typeof s==="string"&&s.length>0&&s.length<=160&&!/[\x00-\x1f\x7f]/u.test(s);

/** The caller supplies authoritative auth/membership and actual capability,
 * not values accepted from the request body. Binding and message insertion
 * are performed in the same outer transaction. */
export function createRemoteThreadState(db:Database.Database,ready:(placement:ThreadPlacement)=>boolean,
 canPlace:(chatId:string,ownerId:string)=>boolean,empty:(chatId:string)=>boolean){
 const placements=createRemoteThreadPlacements(db,ready);
 const getDraft=(chatId:string)=>(db.prepare("SELECT chat_id chatId,owner_id ownerId,environment_id environmentId,workspace_root workspaceRoot FROM remote_thread_drafts WHERE chat_id=?").get(chatId) as RemoteThreadDraft|undefined)??null;
 const asPlacement=(draft:RemoteThreadDraft,firstMessageId:string):ThreadPlacement=>({
  chatId:draft.chatId,environmentId:draft.environmentId,workspaceRoot:draft.workspaceRoot,
  firstMessageId,workspaceMode:"local",branch:null
 });
 const assertDraft=(draft:RemoteThreadDraft)=>{
  if(!id(draft.chatId)||!id(draft.ownerId)||!id(draft.environmentId)||typeof draft.workspaceRoot!=="string"||
     !canPlace(draft.chatId,draft.ownerId)||!empty(draft.chatId)||placements.get(draft.chatId))
   throw new RemoteThreadConflict("Среда выбирается владельцем до первого сообщения Помощнику.");
  if(!ready(asPlacement(draft,"draft")))throw new RemoteThreadConflict("Выбранная машина или папка недоступна.");
 };
 const select=db.transaction((draft:RemoteThreadDraft)=>{
  assertDraft(draft);
  db.prepare("INSERT INTO remote_thread_drafts VALUES (@chatId,@ownerId,@environmentId,@workspaceRoot) ON CONFLICT(chat_id) DO UPDATE SET owner_id=excluded.owner_id,environment_id=excluded.environment_id,workspace_root=excluded.workspace_root").run(draft);
  return draft;
 });
 const clear=db.transaction((chatId:string,ownerId:string)=>{
  if(!canPlace(chatId,ownerId)||!empty(chatId)||placements.get(chatId))throw new RemoteThreadConflict("Уже созданный тред не переносится между средами.");
  db.prepare("DELETE FROM remote_thread_drafts WHERE chat_id=? AND owner_id=?").run(chatId,ownerId);
 });
 function bindFirst(chatId:string,ownerId:string,messageId:string){
  const existing=placements.get(chatId);
  if(existing)return existing;
  const draft=getDraft(chatId);
  if(!draft)return null;
  if(draft.ownerId!==ownerId)throw new RemoteThreadConflict("Черновик принадлежит владельцу.");
  assertDraft(draft);
  try{
   const bound=placements.bind(asPlacement(draft,messageId));
   db.prepare("DELETE FROM remote_thread_drafts WHERE chat_id=?").run(chatId);
   return bound;
  }catch(e){throw new RemoteThreadConflict(e instanceof Error?e.message:String(e));}
 }
 // Durable receipt is part of the lease's same transaction. The exact
 // delivery/generation can recover a saved answer, never execute again.
 function saveReceipt(ticket:RemoteRoleTurnTicket,final:{text:string;sessionId:string|null}){
  if(!id(final.sessionId)||typeof final.text!=="string")throw new RemoteThreadConflict("Итог не содержит сессию удалённой среды.");
  db.prepare("INSERT INTO remote_thread_receipts VALUES (@deliveryId,@chatId,@roleId,@generation,@machineId,@attemptId,@sessionId,@text)").run({...ticket,sessionId:final.sessionId,text:final.text});
 }
 function receipt(turn:RemoteRoleTurn){
  return (db.prepare(`SELECT r.session_id AS sessionId,r.text FROM remote_thread_receipts r JOIN remote_role_turn_leases l ON l.attempt_id=r.attempt_id
   WHERE r.delivery_id=@deliveryId AND r.chat_id=@chatId AND r.role_id=@roleId AND r.machine_id=@machineId AND r.generation=@generation AND l.phase='completed'`).get(turn) as {sessionId:string;text:string}|undefined)??null;
 }
 function measure(input:{chatId:string;roleId:string;generation:number;sessionId:string;provider:string;model:string;tokens:number;contextWindow:number;measuredAt:string}){
  if(!Number.isSafeInteger(input.tokens)||input.tokens<=0||!Number.isSafeInteger(input.contextWindow)||input.contextWindow<=0)return;
  db.prepare(`INSERT INTO remote_thread_context VALUES (@chatId,@roleId,@generation,@sessionId,@provider,@model,@tokens,@contextWindow,@measuredAt,'measured')
   ON CONFLICT(chat_id,role_id) DO UPDATE SET generation=excluded.generation,session_id=excluded.session_id,
    provider=excluded.provider,model=excluded.model,tokens=excluded.tokens,context_window=excluded.context_window,measured_at=excluded.measured_at,status='measured'
   WHERE excluded.generation>=remote_thread_context.generation`).run(input);
 }
 function context(chatId:string,roleId:string,generation:number){
  return (db.prepare("SELECT session_id sessionID,provider,model,CASE WHEN status='measured' THEN tokens ELSE NULL END tokens,context_window contextWindow,measured_at measuredAt,status FROM remote_thread_context WHERE chat_id=? AND role_id=? AND generation=?").get(chatId,roleId,generation) as {sessionID:string;provider:string;model:string;tokens:number|null;contextWindow:number;measuredAt:string;status:"measured"|"after_compaction"}|undefined)??null;
 }
 function markCompacted(chatId:string,roleId:string,generation:number,sessionId:string){
  db.prepare("UPDATE remote_thread_context SET status='after_compaction',measured_at=datetime('now') WHERE chat_id=? AND role_id=? AND generation=? AND session_id=?").run(chatId,roleId,generation,sessionId);
 }
 return {getDraft,placement:placements.get,select:select.immediate,clear:clear.immediate,bindFirst,saveReceipt,receipt,measure,context,markCompacted};
}
