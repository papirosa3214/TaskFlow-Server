import {randomUUID} from "node:crypto";
import db from "../db.js";
import {createQuestionRow,cancelQuestionRowIfOpen,payloadOf,type QuestionRow,type AnswerPayload,type QuestionPayload} from "../lib/chatQuestions.js";
import {broadcastToUsers} from "../ws.js";
import {roomAudience} from "../lib/chatAudience.js";
import {waitForAnswer,cancelQuestionWait,deliverAnswer,liveInterruptEvent,liveResumeEvent} from "../lib/questionWait.js";
import {ordinaryRoleThread} from "../lib/threadRoleAccess.js";
import {approvalFingerprint,projectT3Approval,records,type T3Approval,type T3Decision} from "../integrations/t3/approvals.js";
import type {T3Adapter} from "../integrations/t3/adapter.js";

const labels:Record<T3Decision,string>={accept:"Разрешить один раз",decline:"Отклонить",cancel:"Отменить запрос"};
type Entry={chatId:string; roleId:string; payloadJson:string; busy:boolean; dispose:()=>void; respond:(answer:T3Decision)=>Promise<unknown>; finish:(answer:AnswerPayload)=>void; decisions:T3Decision[]};
const pending=new Map<string,Entry>();

/** One TaskFlow projection of a live request, shared by composer and Inbox.
 * An actual owner endpoint forwards the exact source request; the model gets
 * no response tool and no T3 auth credentials. Never approve hidden details. */
export function presentT3Approval(args:{chatId:string;roleId:string;adapter:T3Adapter;threadId:string;approval:T3Approval;signal:AbortSignal;onTimeout:()=>void}):(()=>void)|null {
 const {chatId,roleId,adapter,threadId,approval,signal}=args;
 const item=approval.item,requestId=approval.request.id;
 if(!ordinaryRoleThread(chatId,roleId)||roleId!=="u-secretary"||signal.aborted||typeof requestId!=="string"||!item)return null;
 const fields=[item.title,item.prompt,item.reason,item.appName].filter((v):v is string=>typeof v==="string"&&!!v.trim());
 if(item.pushHooks)fields.push(JSON.stringify(item.pushHooks,null,2));
 const details=fields.join("\n\n");
 // A missing operation description or very large native prompt is a reason
 // to use the original T3 UI; never ask an owner to approve a clipped command.
 if(!details||(!item.prompt&&!item.reason&&!item.pushHooks)||details.length>6000)return null;
 const choices=approval.decisions;
 if(choices.length<2)return null;
 const options=choices.map(decision=>{
  const native=records(item.options).find(v=>v.decision===decision);
  const description=[native?.label,native?.warning].filter((v):v is string=>typeof v==="string"&&!!v.trim()).join("\n");
  return {label:labels[decision],...(description?{description}:{})};
 });
 if(options.some(o=>o.description&&o.description.length>1000))return null;
 const payload:QuestionPayload={presentation:"composer",externalApproval:"t3",questions:[{
  header:"T3 Code",question:"Разрешение T3 Code, "+adapter.host.label+"\n\n"+details,
  options,multiSelect:false,
 }],note:"Исходный тред T3: "+threadId+" · запрос "+requestId};
 const question=createQuestionRow({chatId,roleId,messageId:randomUUID(),deadlineAt:new Date(Date.now()+30*60_000).toISOString(),payload});
 const release=projectT3Approval(adapter.host.id,threadId,requestId,question.id);
 if(!release){cancelQuestionRowIfOpen(question.id);return null;}
 let ended=false,settled=false;
 const close=(outcome:"answered"|"expired")=>{
  if(ended)return;ended=true;pending.delete(question.id);release();
  if(outcome==="expired"){cancelQuestionRowIfOpen(question.id);cancelQuestionWait(question.id);}
  broadcastToUsers(roomAudience(chatId),liveResumeEvent({chatId,userId:roleId,questionId:question.id,outcome}));
 };
 const dispose=()=>{settled=true;if(!entry.busy)close("expired");};
 const entry:Entry={chatId,roleId,payloadJson:question.payload_json,busy:false,dispose,decisions:choices,
  respond:decision=>adapter.respond(threadId,requestId,decision,signal,approvalFingerprint(approval)),
  finish:answer=>{settled=true;deliverAnswer(question.id,answer);close("answered");},
 };
 pending.set(question.id,entry);
 // Registered wait pauses Assistant active work accounting while the provider
 // waits; the stream stays open to observe a Desktop/direct T3 settlement.
 void waitForAnswer(question.id,{signal}).then(answer=>{
  if(!answer&&!settled){dispose();args.onTimeout();}
 }).catch(()=>{dispose();args.onTimeout();});
 broadcastToUsers(roomAudience(chatId),liveInterruptEvent({chatId,userId:roleId,questionId:question.id,messageId:question.message_id!,payload}));
 return dispose;
}

export function isT3Approval(row:QuestionRow){return payloadOf(row).externalApproval==="t3";}
export async function forwardT3Approval(row:QuestionRow,answer:AnswerPayload,ownerId:string):Promise<{ok:true;notifyAnswered:()=>void}|{ok:false;error:string}> {
 const entry=pending.get(row.id);
 if(!entry||row.chat_id!==entry.chatId||row.role_id!==entry.roleId||row.payload_json!==entry.payloadJson||row.status!=="open"||
  (row.deadline_at!=null&&Date.parse(row.deadline_at)<=Date.now())||!ordinaryRoleThread(entry.chatId,entry.roleId,ownerId)){
  if(!entry)cancelQuestionRowIfOpen(row.id);
  return {ok:false,error:"Запрос T3 закрыт, недоступен или относится к другому треду."};
 }
 if(entry.busy)return {ok:false,error:"Решение уже передаётся в T3 Code."};
 const first=answer.answers[0];
 const decision=answer.answers.length===1&&first?.questionIndex===0&&first.selected.length===1&&!first.custom&&!answer.note
  ?entry.decisions.find(choice=>labels[choice]===first.selected[0]):undefined;
 if(!decision)return {ok:false,error:"Выбери один из предложенных вариантов T3 Code."};
 entry.busy=true;
 try{
  await entry.respond(decision);
  return {ok:true,notifyAnswered:()=>entry.finish(answer)};
 }catch{
  // Failure may mean an uncertain native receipt. No automatic resend or
  // fabricated acceptance; the actual T3 thread remains available.
  entry.busy=false;entry.dispose();
  return {ok:false,error:"T3 не подтвердил решение или запрос уже закрыт. Проверь исходный тред T3."};
 }
}
export function discardOrphanT3Approvals(){
 const rows=db.prepare("SELECT id FROM chat_questions WHERE status='open' AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.externalApproval')='t3' ELSE 0 END").all() as {id:string}[];
 for(const {id} of rows)if(!pending.has(id))cancelQuestionRowIfOpen(id);
}
