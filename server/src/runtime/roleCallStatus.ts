// Read the same coordination receipt from any interface; no new run is created.
import {Type} from "typebox";
import db from "../db.js";
import {storedCoordinationCardData,coordinationCardData} from "./chatCoordination.js";
import {openQuestionOfChat,payloadOf} from "../lib/chatQuestions.js";
import type {Context,Tool} from "./universalTaskflow.js";

export function readRoleCallStatus(parentChatId:string,questionId:string){
 const row=db.prepare(`SELECT chat_id,steps FROM chat_messages WHERE chat_id=? AND message_type='system'
   AND json_valid(steps) AND json_extract(steps,'$.coordination.question_id')=? LIMIT 1`)
  .get(parentChatId,questionId) as {chat_id:string;steps:string}|undefined;
 const card=row&&storedCoordinationCardData(row);
 if(!row||!card||card.call_kind!=="subagent")throw Error("Поручение не найдено в текущем треде.");
 const child=db.prepare(`SELECT id,call_state,closed_at,archived_at FROM chats WHERE id=? AND
   COALESCE(branch_of_chat_id,parent_chat_id)=? AND call_role_id=?`).get(card.child_chat_id,parentChatId,card.recipient_id) as
   {id:string;call_state:string|null;closed_at:string|null;archived_at:string|null}|undefined;
 if(!child)throw Error("Не подтверждена связь поручения с дочерним тредом.");
 const base={question_id:questionId,parent_chat_id:parentChatId,child_chat_id:child.id,recipient_id:card.recipient_id,recipient_name:card.recipient_name,question:card.question.slice(0,500)};
 const closed=!!(child.closed_at||child.archived_at||["finished","failed"].includes(child.call_state??""));
 if(!closed&&!card.terminal){
   const q=openQuestionOfChat(child.id);
   if(q&&q.role_id===card.recipient_id){
     const payload=payloadOf(q);
     const approval=!!(payload.ownerOperation||payload.externalApproval);
     return {...base,status:approval?"awaiting_approval":"awaiting_input",terminal:false,clarification_id:q.id,...(!approval?{questions:payload.questions}:{}),
       spoken_text:approval?"Исполнитель ждёт подтверждения в интерфейсе.":payload.questions.map(item=>item.question).join(" ")};
   }
   // Intermediate agent text is not a completion receipt.
   return {...base,status:card.status,terminal:false,spoken_text:card.activity??""};
 }
 const result=card.terminal?card:coordinationCardData(row)??card;
 return {...base,status:child.call_state==="failed"?"error":result.status,terminal:true,
   spoken_text:result.answer??result.activity??"Поручение закрыто."};
}
/** Restore existing delegates in the current parent thread without new executions. */
export function listRoleCallStatuses(parentChatId:string){
 const rows=db.prepare(`SELECT json_extract(m.steps,'$.coordination.question_id') AS id
   FROM chat_messages m JOIN chats c ON c.id=json_extract(m.steps,'$.coordination.child_chat_id')
   WHERE m.chat_id=? AND m.message_type='system' AND json_valid(m.steps)
   AND json_extract(m.steps,'$.coordination.call_kind')='subagent'
   AND COALESCE(c.branch_of_chat_id,c.parent_chat_id)=m.chat_id
   ORDER BY (c.closed_at IS NULL AND c.archived_at IS NULL AND COALESCE(c.call_state,'open')='open') DESC,m.rowid DESC LIMIT 24`)
  .all(parentChatId) as {id:string}[];
 const jobs=[];
 for(const row of rows){
   try { const status=readRoleCallStatus(parentChatId,row.id);
    jobs.push({...status,spoken_text:status.spoken_text.slice(0,240)});
   }catch{/* stale or unrelated historical record */}
 }
 return jobs;
}
export function createRoleCallStatusTool(context:Context):Tool{
 return {name:"taskflow_delegate_status",description:"Узнать состояние поручения по question_id или без параметров получить список поручений текущего треда с их связями. Не проси владельца сообщать технические ID. Не запускает новую работу. Ответ роли не равнозначен подтверждению достижения результата.",
  parameters:Type.Object({question_id:Type.Optional(Type.String())}),
  async execute(_id,args){
   if(!context.chatId||!db.prepare("SELECT 1 FROM chat_members WHERE chat_id=? AND member_id=?").get(context.chatId,context.actor))
     throw Error("Нет доступа к треду поручения.");
   const result=args?.question_id?readRoleCallStatus(context.chatId,String(args.question_id)):{jobs:listRoleCallStatuses(context.chatId)};
   return {content:[{type:"text",text:JSON.stringify(result)}],details:result};
  }};
}
