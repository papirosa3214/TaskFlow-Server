import {createHash} from "node:crypto";
import db from "../db.js";
import {isOwner} from "../access.js";
import {assertVoiceChat} from "./secretaryVoiceConversation.js";
import {loadChatMessage} from "./chatMessages.js";
import {broadcastToUsers} from "../ws.js";

type Call = {id:string;owner_id:string;chat_id:string;started_at_ms:number;ended_at_ms:number|null;finalized_at_ms:number|null;complete_verified:number;expected_count:number|null;card_id:string;attachment_id:string};
type Entry = {event_id:string;role:string;text:string;occurred_at_ms:number|null;received_at_ms:number};
export class VoiceCallAccessError extends Error {}
const digest=(value:string)=>createHash("sha256").update(value).digest("hex");
export const isVoiceTranscriptAttachment=(id:string)=>id.startsWith("voice-transcript-");
function ownedCall(owner:string,id:string,chatId?:string):Call {
 const call=db.prepare("SELECT * FROM voice_call_sessions WHERE id=? AND owner_id=?").get(id,owner) as Call|undefined;
 if(!call || (chatId!==undefined && call.chat_id!==chatId))throw new VoiceCallAccessError("нет доступа к звонку");
 const chat=db.prepare("SELECT created_by FROM chats WHERE id=?").get(call.chat_id) as {created_by:string}|undefined;
 const members=(db.prepare("SELECT member_id FROM chat_members WHERE chat_id=?").all(call.chat_id) as {member_id:string}[]).map(m=>m.member_id);
 if(!isOwner(owner) || !chat || members.length!==2 || !members.includes(owner) || !members.includes("u-secretary"))throw new VoiceCallAccessError("нет доступа к звонку");
 return call;
}
function entries(id:string):Entry[] {
 return db.prepare("SELECT * FROM voice_call_entries WHERE call_id=? ORDER BY COALESCE(occurred_at_ms,received_at_ms),rowid").all(id) as Entry[];
}
function status(call:Call, rows:Entry[]):"collecting"|"complete"|"incomplete" {
 if(!call.finalized_at_ms && (call.ended_at_ms===null || Date.now()-call.ended_at_ms<30000))return "collecting";
 return call.complete_verified===1 && call.expected_count!==null && call.expected_count===rows.length ? "complete":"incomplete";
}
const statusLabel={collecting:"собирается",complete:"готова",incomplete:"неполная"};
function duration(ms:number):string {
 const seconds=Math.floor(Math.max(0,ms)/1000);
 return Math.floor(seconds/60).toString().padStart(2,"0")+":"+(seconds%60).toString().padStart(2,"0");
}
function transcriptText(call:Call, rows:Entry[]):string {
 const state=status(call,rows);
 const lines=["Стенограмма звонка","Начало (UTC): "+new Date(call.started_at_ms).toISOString(),
  "Окончание (UTC): "+(call.ended_at_ms===null?"звонок продолжается":new Date(call.ended_at_ms).toISOString()),
  "Статус: "+({collecting:"Собирается — это черновик",complete:"Полная",incomplete:"Неполная — полнота распознавания не подтверждена"}[state]),""];
 for(const row of rows){
  const offset=row.occurred_at_ms===null?null:row.occurred_at_ms-call.started_at_ms;
  const time=offset!==null && offset>=0 ? "["+duration(offset)+"."+Math.floor(offset%1000).toString().padStart(3,"0")+"] ":"";
  lines.push(time+(row.role==="user"?"Владелец":"Помощник")+": "+row.text,"");
 }
 if(!rows.length)lines.push("Текстовые реплики пока не получены.");
 return lines.join("\n");
}
function updateCard(call:Call):void {
 if(call.ended_at_ms===null)return;
 const rows=entries(call.id),state=status(call,rows);
 const text=["Звонок завершён","Дата/время (UTC): "+new Date(call.started_at_ms).toISOString(),
 "Длительность: "+duration(call.ended_at_ms-call.started_at_ms),"Стенограмма: "+statusLabel[state]].join("\n");
 const old=db.prepare("SELECT text FROM chat_messages WHERE id=?").get(call.card_id) as {text:string}|undefined;
 const bytes=Buffer.byteLength(transcriptText(call,rows),"utf8");
 db.transaction(()=>{
  db.prepare("INSERT OR IGNORE INTO chat_messages(id,from_user_id,text,channel,chat_id,execution_mode) VALUES (?,'u-secretary',?,'chat',?,'chat')").run(call.card_id,text,call.chat_id);
  db.prepare("UPDATE chat_messages SET text=? WHERE id=? AND text<>?").run(text,call.card_id,text);
  db.prepare("INSERT OR IGNORE INTO attachments(id,user_id,file_name,mime,size,stored_name,chat_message_id) VALUES (?,?,'Стенограмма звонка.txt','text/plain; charset=utf-8',?,?,?)").run(call.attachment_id,call.owner_id,bytes,"private-voice-transcript",call.card_id);
  db.prepare("UPDATE attachments SET size=? WHERE id=?").run(bytes,call.attachment_id);
  if(!old)db.prepare("UPDATE chats SET updated_at=datetime('now') WHERE id=?").run(call.chat_id);
 })();
 // Stable id: an update replaces the same local row; it does not append another card.
 if(!old || old.text!==text)broadcastToUsers([call.owner_id],{type:"chat:new",message:loadChatMessage(call.card_id)});
}
export function beginVoiceCall(owner:string,chatId:string,id:string):void {
 assertVoiceChat(owner,chatId);
 if(typeof id!=="string" || !id || id.length>256)throw new Error("неверный звонок");
 const key=digest(JSON.stringify([owner,chatId,id]));
 db.prepare("INSERT OR IGNORE INTO voice_call_sessions(id,owner_id,chat_id,started_at_ms,card_id,attachment_id) VALUES (?,?,?,?,?,?)")
 .run(id,owner,chatId,Date.now(),"voice-call-"+key,"voice-transcript-"+key);
 ownedCall(owner,id,chatId);
}
export function saveVoiceTranscript(owner:string,chatId:string,id:string,eventID:string,role:string,text:string,occurredAt?:number):string {
 const call=ownedCall(owner,id,chatId);
 if(!["user","assistant"].includes(role) || typeof eventID!=="string" || !eventID || eventID.length>512 ||
 typeof text!=="string" || !text.trim() || text.length>100000 ||
 (occurredAt!==undefined && (!Number.isSafeInteger(occurredAt) || occurredAt<0 || occurredAt>Date.now()+30000)))throw new Error("неверная расшифровка");
 db.prepare("INSERT OR IGNORE INTO voice_call_entries(call_id,event_id,role,text,occurred_at_ms,received_at_ms) VALUES (?,?,?,?,?,?)")
 .run(id,eventID,role,text,occurredAt??null,Date.now());
 updateCard(call);
 return eventID;
}
export function endVoiceCall(owner:string,id:string,options:{chatId?:string;finalized?:boolean;complete?:boolean;expectedCount?:number}={}){
 const call=ownedCall(owner,id,options.chatId);
 if(options.expectedCount!==undefined && (!Number.isSafeInteger(options.expectedCount)||options.expectedCount<0))throw new Error("неверное число событий");
 db.prepare("UPDATE voice_call_sessions SET ended_at_ms=COALESCE(ended_at_ms,?), finalized_at_ms=CASE WHEN ? THEN COALESCE(finalized_at_ms,?) ELSE finalized_at_ms END, complete_verified=CASE WHEN ? AND finalized_at_ms IS NULL THEN ? ELSE complete_verified END, expected_count=CASE WHEN ? AND finalized_at_ms IS NULL THEN ? ELSE expected_count END WHERE id=?")
 .run(Date.now(),options.finalized?1:0,Date.now(),options.finalized?1:0,options.complete===true?1:0,options.finalized?1:0,options.expectedCount??null,id);
 const updated=ownedCall(owner,id);
 if(call.ended_at_ms===null && !options.finalized){
  setTimeout(()=>{try{updateCard(ownedCall(owner,id));}catch{/* чат мог быть удалён */}},30050).unref();
 }
 updateCard(updated);
 return {message_id:updated.card_id,attachment_id:updated.attachment_id,ended_at_ms:updated.ended_at_ms,duration_ms:updated.ended_at_ms!-updated.started_at_ms,status:status(updated,entries(id))};
}
export function canReadVoiceTranscript(owner:string,attachmentID:string):boolean {
 try{
  const c=db.prepare("SELECT id FROM voice_call_sessions WHERE attachment_id=?").get(attachmentID) as {id:string}|undefined;
  if(!c)return false;ownedCall(owner,c.id);return true;
 }catch{return false;}
}
export function downloadVoiceTranscript(owner:string,attachmentID:string):string {
 const c=db.prepare("SELECT id FROM voice_call_sessions WHERE attachment_id=?").get(attachmentID) as {id:string}|undefined;
 if(!c)throw new VoiceCallAccessError("нет доступа к стенограмме");
 const call=ownedCall(owner,c.id);updateCard(call);
 return transcriptText(call,entries(call.id));
}
export function archivedVoiceContext(owner:string,chatId:string){
 assertVoiceChat(owner,chatId);
 return (db.prepare("SELECT e.rowid AS sequence,e.*,c.started_at_ms FROM voice_call_entries e JOIN voice_call_sessions c ON c.id=e.call_id WHERE c.owner_id=? AND c.chat_id=? ORDER BY COALESCE(e.occurred_at_ms,e.received_at_ms) DESC,e.rowid DESC LIMIT 40").all(owner,chatId) as any[])
 .map(e=>({id:e.call_id+":"+e.event_id,role:e.role,text:e.text,time:e.occurred_at_ms??e.received_at_ms,sequence:e.sequence}));
}

/** После перезапуска незавершённый flush не остаётся вечным ожиданием. */
export function reconcileVoiceCallCards():void {
 const calls=db.prepare("SELECT * FROM voice_call_sessions WHERE ended_at_ms IS NOT NULL AND finalized_at_ms IS NULL").all() as Call[];
 for(const candidate of calls){
  let call:Call;
  try {call=ownedCall(candidate.owner_id,candidate.id);}
  catch(error){
   // Удалённый чат или отозванный доступ не восстанавливаем из старого звонка.
   if(error instanceof VoiceCallAccessError)continue;
   throw error;
  }
  const delay=Math.max(0,call.ended_at_ms!+30050-Date.now());
  if(delay===0)updateCard(call);
  else setTimeout(()=>{try{updateCard(ownedCall(call.owner_id,call.id));}catch{}},delay).unref();
 }
}
