import {randomUUID} from "node:crypto";
import {createQuestionRow,cancelQuestionRowIfOpen,payloadOf,type QuestionRow,type AnswerPayload} from "../lib/chatQuestions.js";
import db from "../db.js";
import {broadcastToUsers} from "../ws.js";
import {roomAudience} from "../lib/chatAudience.js";
import {liveInterruptEvent,liveResumeEvent} from "../lib/questionWait.js";
import {observeDeliveryActivity} from "./chatQueue.js";
import type {HermesApproval,HermesApprovalChoice,HermesApprovalResponder} from "./hermesNativeChat.js";

const labels:Record<HermesApprovalChoice,string>={
  once:"Разрешить один раз",deny:"Отклонить",session:"Разрешить на сессию",always:"Разрешить всегда",
};
const desktopLabel="Решить в Hermes Desktop";
type Entry={respond:HermesApprovalResponder;labelChoices:Map<string,HermesApprovalChoice>;busy:boolean;notifyClosed?:(outcome:"answered"|"expired")=>void};
const pending=new Map<string,Entry>();

/** One TaskFlow question, two views: ordinary composer state and ownerInbox.
 * The Hermes gateway remains the authority. Never journal a secret prompt. */
export function presentHermesApproval(chatId:string,roleId:string,request:HermesApproval,respond:HermesApprovalResponder):()=>void {
  const options=request.requiresDesktop
    ? [{label:desktopLabel,description:"Полные детали доступны только в Hermes Desktop."},{label:labels.deny}]
    : request.choices.map(choice=>({label:labels[choice]}));
  const deadlineAt=new Date(Math.min(request.deadlineAt??Infinity,Date.now()+30*60_000)).toISOString();
  const text=request.requiresDesktop
    ?"Гермес запрашивает разрешение. Полные детали операции доступны в Hermes Desktop; здесь можно отклонить запрос."
    :["Гермес запрашивает разрешение",request.description,request.command].filter(Boolean).join("\n\n");
  const messageId=randomUUID();
  const question=createQuestionRow({chatId,roleId,messageId,deadlineAt,payload:{
    presentation:"composer",externalApproval:"hermes",
    questions:[{header:"Hermes",question:text,options,multiSelect:false}],
  }});
  const labelChoices=new Map(request.choices.filter(c=>!request.requiresDesktop||c==="deny").map(c=>[labels[c],c]));
  const entry:Entry={respond,labelChoices,busy:false};
  pending.set(question.id,entry);
  // An owner approval is an actual blocking activity, not idle preparation.
  // Keep the existing FIFO delivery lease alive until native settlement.
  // This is internal activity only; no fictitious tool card is sent to the UI.
  const toolCallId="hermes-approval:"+question.id;
  observeDeliveryActivity(chatId,roleId,{type:"tool_execution_start",toolCallId});
  let waiting=true;
  const releaseLease=()=>{
    if(!waiting)return;
    waiting=false;
    observeDeliveryActivity(chatId,roleId,{type:"tool_execution_end",toolCallId});
  };
  const notifyClosed=(outcome:"answered"|"expired")=>{
    releaseLease();
    broadcastToUsers(roomAudience(chatId),liveResumeEvent({chatId,userId:roleId,questionId:question.id,outcome}));
  };
  entry.notifyClosed=notifyClosed;
  broadcastToUsers(roomAudience(chatId),liveInterruptEvent({chatId,userId:roleId,questionId:question.id,messageId,payload:payloadOf(question)}));
  return ()=>{
    releaseLease();
    // The local HTTP handler persists the answer only after the native ACK.
    // Keep its single-flight lock even if Desktop broadcasts settlement first.
    if(entry.busy)return;
    pending.delete(question.id);
    if(cancelQuestionRowIfOpen(question.id))notifyClosed("expired");
  };
}

export function isHermesApproval(row:QuestionRow):boolean {return payloadOf(row).externalApproval==="hermes";}
export async function forwardHermesApproval(row:QuestionRow,answer:AnswerPayload):Promise<{ok:true;notifyAnswered:()=>void}|{ok:false;error:string}> {
  const entry=pending.get(row.id);
  if(!entry){
    cancelQuestionRowIfOpen(row.id);
    return {ok:false,error:"Запрос Гермеса уже закрыт или соединение завершено."};
  }
  if(entry.busy)return {ok:false,error:"Решение уже передаётся в Гермес."};
  const item=answer.answers[0];
  const choice=answer.answers.length===1&&item?.questionIndex===0&&item.selected.length===1&&!item.custom
    ?entry.labelChoices.get(item.selected[0]):undefined;
  if(!choice)return {ok:false,error:"Для этого запроса выбери разрешение в Hermes Desktop."};
  entry.busy=true;
  try {
    const result=await entry.respond(choice);
    if(result==="resolved")return {ok:true,notifyAnswered:()=>{
      pending.delete(row.id);
      entry.notifyClosed?.("answered");
    }};
    pending.delete(row.id);
    cancelQuestionRowIfOpen(row.id);
    entry.notifyClosed?.("expired");
    return {ok:false,error:"Запрос уже решён в Hermes Desktop или истёк."};
  } catch {
    // An uncertain native acknowledgement is never retried automatically.
    pending.delete(row.id);
    cancelQuestionRowIfOpen(row.id);
    entry.notifyClosed?.("expired");
    return {ok:false,error:"Не удалось подтвердить решение в Гермесе. Проверь Hermes Desktop."};
  }
}

/** A restart invalidates the process-local native RPC. Do not leave a phantom
 * approval in the inbox or treat a later click as a new model prompt. */
export function discardOrphanHermesApprovals():void {
  const rows=db.prepare("SELECT id FROM chat_questions WHERE status='open' AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,'$.externalApproval')='hermes' ELSE 0 END").all() as {id:string}[];
  for(const {id} of rows)if(!pending.has(id))cancelQuestionRowIfOpen(id);
}
