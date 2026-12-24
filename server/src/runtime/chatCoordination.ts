import crypto from "node:crypto";
import db from "../db.js";
import {broadcastToUsers} from "../ws.js";
import {loadChatMessage} from "../lib/chatMessages.js";
import {roomAudience} from "../lib/chatAudience.js";
import {emitCoordinationAnswered} from "./coordinationAnswerBus.js";
import {hasLiveChatTurn} from "./chatLiveTurn.js";

type Origin={chat_id:string;message_id:string;requester_id:string};
/** Вид вызова роли для ленты (владелец 29.11.2026): лента различает, кого и как позвали. */
export type CallKind="subagent"|"role_message"|"plan_help"|"topic_meeting";
export type Coordination={
 question_id:string;recipient_id:string;requester_name:string;recipient_name:string;question:string;
 child_chat_id:string;origin_message_id:string;status:string;activity:string;
 created_at:string;last_activity_at:string;answer?:string;terminal:boolean;task_id?:string;subtask_id?:string;
 /** Вид вызова; нет — старая история, клиент показывает общий вид. */
 call_kind?:CallKind;
};
const parse=(raw:string|null)=>{try{return JSON.parse(raw??"{}");}catch{return {};}};
const title=(id:string)=>(db.prepare("SELECT name FROM users WHERE id=?").get(id) as {name:string}|undefined)?.name??"Роль";
const member=(chat:string,id:string)=>!!db.prepare("SELECT 1 FROM chat_members WHERE chat_id=? AND member_id=?").get(chat,id);
let probing=false;
function publish(id:string){
 if(probing)return;
 const message=loadChatMessage(id);if(!message)return;
 broadcastToUsers(roomAudience(message.chat_id),{type:"chat:new",message});
}
/**
 * Исток вопроса из другой сессии (владелец 29.10.2026): вопрос пришёл из
 * сессии отправителя, а работа идёт в сессии адресата. Карточка живёт в
 * сессии отправителя — там, откуда вопрос поступил.
 */
export function registerCrossSessionOrigin(questionId:string,originChatId:string,requesterId:string){
 const row=db.prepare("SELECT chat_id,steps FROM chat_messages WHERE id=?").get(questionId) as {chat_id:string;steps:string|null}|undefined;
 if(!row||!member(originChatId,requesterId))return;
 const steps={duration_ms:0,items:[],...parse(row.steps),coordination_origin:{chat_id:originChatId,message_id:questionId,requester_id:requesterId}};
 db.prepare("UPDATE chat_messages SET steps=? WHERE id=?").run(JSON.stringify(steps),questionId);
}
export function registerCoordinationOrigin(questionId:string,parentId:string,senderId:string){
 const parent=db.prepare("SELECT chat_id,steps FROM chat_messages WHERE id=?").get(parentId) as {chat_id:string;steps:string|null}|undefined;
 if(!parent || !member(parent.chat_id,senderId))return;
 const origin:Origin=parse(parent.steps).coordination_origin??{chat_id:parent.chat_id,message_id:parentId,requester_id:senderId};
 if(!member(origin.chat_id,origin.requester_id))return;
 const row=db.prepare("SELECT chat_id,steps FROM chat_messages WHERE id=?").get(questionId) as {chat_id:string;steps:string|null}|undefined;if(!row || row.chat_id===parent.chat_id)return;
 const steps={duration_ms:0,items:[],...parse(row.steps),coordination_origin:origin};
 db.prepare("UPDATE chat_messages SET steps=? WHERE id=?").run(JSON.stringify(steps),questionId);
}
function card(questionId:string,recipientId:string){
 return db.prepare("SELECT id,chat_id,steps FROM chat_messages WHERE message_type='system' AND json_valid(steps) AND json_extract(steps,'$.coordination.question_id')=? AND json_extract(steps,'$.coordination.recipient_id')=? LIMIT 1").get(questionId,recipientId) as {id:string;chat_id:string;steps:string}|undefined;
}
/**
 * Карточка обращения.
 *
 * Правило владельца (29.10.2026): карточка появляется РОВНО тогда, когда
 * сообщение пересекает сессии — из одной комнаты в другую. Внутри одной
 * сессии карточки нет: там и так видно, кому написан вопрос, и ответ
 * приходит в ту же нитку.
 *
 * deliveryChatId — комната доставки (где роль реально работает). Если она
 * совпадает с комнатой вопроса — доставка внутри сессии, карточка не
 * заводится. Если отличается — вопрос сам себе исток, карточка живёт в
 * комнате вопроса, а child_chat_id указывает на комнату доставки (там
 * останавливается ход роли).
 */
export function ensureCoordinationCard(questionId:string,recipientId:string,deliveryChatId?:string){
 if(card(questionId,recipientId))return;
 const question=db.prepare("SELECT chat_id,text,steps,from_user_id FROM chat_messages WHERE id=?").get(questionId) as {chat_id:string;text:string;steps:string;from_user_id:string}|undefined;
 if(!question)return;
 // Исток — сессия, откуда вопрос поступил. Без истока карточки нет:
 // внутри одной сессии обращения не заводим (владелец 29.10.2026).
 const origin:Origin|undefined=parse(question.steps??null).coordination_origin;
 if(!origin||!member(origin.chat_id,origin.requester_id))return;
 // Пересечение сессий: работа идёт не там, откуда вопрос. Если доставка
 // ушла в ту же сессию — карточка не нужна.
 if(deliveryChatId&&deliveryChatId===origin.chat_id)return;
 const id=crypto.randomUUID(),now=new Date().toISOString();
 // Вид вызова: разговор в комнате задачи — совещание в теме, остальные —
 // адресное сообщение роли (владелец 29.11.2026).
 const originRoom=(db.prepare("SELECT room_kind FROM chats WHERE id=?").get(origin.chat_id) as {room_kind:string|null}|undefined)?.room_kind;
 const callKind:CallKind=originRoom==="task"?"topic_meeting":"role_message";
 const c:Coordination={question_id:questionId,recipient_id:recipientId,requester_name:title(question.from_user_id),recipient_name:title(recipientId),question:question.text,child_chat_id:deliveryChatId??origin.chat_id,origin_message_id:origin.message_id,status:"queued",activity:"Вопрос принят сервером и ожидает обработки",created_at:now,last_activity_at:now,terminal:false,call_kind:callKind};
 db.prepare("INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id,message_type,reply_to_message_id,steps) VALUES(?,?,?,'chat',?,'system',?,?)")
 .run(id,origin.requester_id,c.requester_name+" → "+c.recipient_name+": вопрос в очереди",origin.chat_id,origin.message_id,JSON.stringify({duration_ms:0,items:[],coordination:c}));
 publish(id);
}
/**
 * Карточка обращения вызванной роли: вызов роли внутри хода, без сообщения-вопроса
 * в чате. Идентификатор синтетический ("subagent:…"), поэтому карточка не
 * конфликтует с обычной веткой ensureCoordinationCard.
 */
export function ensureRoleCallCard(input: {
 chatId:string;requesterId:string;recipientId:string;question:string;originMessageId?:string;
 /** Комната, где роль работает (владелец 28.10.2026); нет — исходный чат. */
 roomChatId?:string;
}): string | undefined {
 if(!input.chatId || !input.question.trim() || !input.requesterId || !input.recipientId)return undefined;
 const questionId="subagent:"+crypto.randomUUID(),now=new Date().toISOString();
 const c:Coordination={
  question_id:questionId,recipient_id:input.recipientId,
  requester_name:title(input.requesterId),recipient_name:title(input.recipientId),
  question:input.question,child_chat_id:input.roomChatId??input.chatId,origin_message_id:input.originMessageId??"",
  ...subagentLiveStatus(input.roomChatId, input.recipientId),
  created_at:now,last_activity_at:now,terminal:false,call_kind:"subagent",
 };
 const id=crypto.randomUUID();
 try{
  db.prepare("INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id,message_type,reply_to_message_id,steps) VALUES(?,?,?,'chat',?,'system',?,?)")
   .run(id,input.requesterId,c.requester_name+" → "+c.recipient_name+": "+c.activity,input.chatId,input.originMessageId??null,JSON.stringify({duration_ms:0,items:[],coordination:c}));
 }catch(error){
  console.warn("[chat-coordination] карточка вызова роли не создана:",error instanceof Error?error.message:String(error));
  return undefined;
 }
 publish(id);
 return questionId;
}

/** Исток обращения для сообщения владельца: сам вопрос — исток. */
export function registerCoordinationOriginSelf(questionId:string,requesterId:string){
 const row=db.prepare("SELECT chat_id,steps FROM chat_messages WHERE id=?").get(questionId) as {chat_id:string;steps:string|null}|undefined;
 if(!row||!member(row.chat_id,requesterId))return;
 const steps=parse(row.steps);
 if(steps.coordination_origin)return;
 const origin:Origin={chat_id:row.chat_id,message_id:questionId,requester_id:requesterId};
 db.prepare("UPDATE chat_messages SET steps=? WHERE id=?").run(JSON.stringify({duration_ms:0,items:[],...steps,coordination_origin:origin}),questionId);
}

/** Принято рабочим слотом, но ещё не подтверждено событием пользовательского ввода. */
export function queueWorkCoordination(questionId:string,recipientId:string,taskId:string,subtaskId?:string){
 const question=db.prepare("SELECT from_user_id,reply_to_message_id FROM chat_messages WHERE id=?").get(questionId) as {from_user_id:string;reply_to_message_id:string|null}|undefined;
 if(!question)return;
 // Возврат ответа коллеге не создаёт нового встречного обращения.
 if(question.reply_to_message_id && card(question.reply_to_message_id,question.from_user_id))return;
 // Вопрос уходит из комнаты в рабочую сессию роли — это пересечение
 // сессий, карточка нужна: в комнате владелец видит «кто кому», статус
 // («в очереди» → «доставлено в работу») и может остановить ход. Исток —
 // сама комната вопроса (registerCoordinationOriginSelf не перетирает
 // исток, если вопрос уже пришёл из другой сессии).
 registerCoordinationOriginSelf(questionId,question.from_user_id);
 ensureCoordinationCard(questionId,recipientId);
 const task=db.prepare("SELECT title FROM tasks WHERE id=?").get(taskId) as {title:string}|undefined;
 updateCoordination(questionId,recipientId,{status:"queued",activity:`Ожидает завершения текущего действия · ${task?.title??taskId}`,task_id:taskId,subtask_id:subtaskId,last_activity_at:new Date().toISOString()});
}

/** Сообщение доставлено в текущую работу адресата: строка в чате показывает это. */
export function markDeliveredToWork(questionId:string,recipientId:string,requesterId?:string){
 // Вопрос ушёл из комнаты в рабочую сессию роли — пересечение сессий, карточка
 // нужна в комнате вопроса («кто кому», статус, остановить). Исток не
 // перетирается, если вопрос уже пришёл из другой сессии.
 if(requesterId)registerCoordinationOriginSelf(questionId,requesterId);
 ensureCoordinationCard(questionId,recipientId);
 updateCoordination(questionId,recipientId,{status:"delivered",activity:"Доставлено в работу",last_activity_at:new Date().toISOString()});
}

/**
 * Адресат ответил — карточка закрывается.
 *
 * Текст ответа в карточку НЕ копируем: ответ лежит в этой же нитке
 * сообщением, и копия была вторым дублем (владелец 29.10.2026: «внизу ещё
 * пришло, как обычно, в чат… то есть оно задублировалось»). Карточка — это
 * статус обращения, а не вторая копия ответа.
 *
 * Текст в карточке нужен только там, где ответа в нитке нет (вызов роли:
 * ответ приезжает из другой комнаты) — за это отвечает coordinationAnswered.
 */
export function markCoordinationAnswered(questionId:string,recipientId:string,answerChatId?:string){
 const answer=db.prepare("SELECT id,chat_id,text FROM chat_messages WHERE reply_to_message_id=? AND from_user_id=? AND COALESCE(message_type,'')!='system' ORDER BY rowid DESC LIMIT 1").get(questionId,recipientId) as {id:string;chat_id:string;text:string}|undefined;
 if(!answer)return false;
 coordinationAnswered(questionId,recipientId,answer.text,false,answerChatId??answer.chat_id);
 return true;
}

export function hasCoordinationCard(questionId:string,recipientId:string):boolean { return !!card(questionId,recipientId); }

const workingSubagent = {status:"working",activity:"Дочерняя сессия запущена"} as const;
function subagentLiveStatus(chatId: string | undefined, roleId: string) {
 return chatId && hasLiveChatTurn(chatId,roleId)
  ? workingSubagent
  : {status:"queued",activity:"Вопрос принят и передан роли"};
}

/** A child may start after its parent card was already inserted. */
export function markLiveSubagentCard(chatId: string, roleId: string) {
 const room=db.prepare(`SELECT COALESCE(branch_of_chat_id,parent_chat_id) AS parent
  FROM chats WHERE id=? AND closed_at IS NULL AND archived_at IS NULL
  AND (call_role_id=? OR call_role_id IS NULL)`).get(chatId,roleId) as {parent:string|null}|undefined;
 if(!room?.parent)return;
 const row=db.prepare(`SELECT steps FROM chat_messages
  WHERE chat_id=? AND message_type='system' AND json_valid(steps)
    AND json_extract(steps,'$.coordination.child_chat_id')=?
    AND json_extract(steps,'$.coordination.recipient_id')=?
    AND json_extract(steps,'$.coordination.call_kind')='subagent'
    AND json_extract(steps,'$.coordination.status') IN ('queued','starting')
    AND json_extract(steps,'$.coordination.terminal')=0
  ORDER BY rowid DESC LIMIT 1`).get(room.parent,chatId,roleId) as {steps:string}|undefined;
 const questionId=row&&parse(row.steps).coordination?.question_id;
 if(questionId)updateCoordination(questionId,roleId,{...workingSubagent,last_activity_at:new Date().toISOString()});
}

export function storedCoordinationCardData(row:{steps?:string|null}):Coordination|undefined{
 return parse(row.steps??null).coordination;
}

export function coordinationCardData(row:{steps?:string|null;chat_id?:string}):Coordination|undefined{
 const c=storedCoordinationCardData(row);
 if(!c || c.terminal)return c;
 const q=db.prepare("SELECT status FROM chat_message_queue WHERE message_id=? AND role_id=?").get(c.question_id,c.recipient_id) as {status:string}|undefined;
 if(q?.status==="failed" || q?.status==="superseded")return {...c,status:q.status==="failed"?"error":"cancelled",activity:q.status==="failed"?"Не удалось получить ответ":"Обращение отменено или относится к завершённой сессии",terminal:true};
 // Сохранённое terminal могло не обновиться после позднего ответа или
 // архивации комнаты. Карточка и тучки читают один фактический исход;
 // чтение не переписывает историю и не будит отправителя повторно.
 const answer=db.prepare("SELECT chat_id,text FROM chat_messages WHERE reply_to_message_id=? AND from_user_id=? AND COALESCE(message_type,'')!='system' ORDER BY rowid DESC LIMIT 1")
   .get(c.question_id,c.recipient_id) as {chat_id:string,text:string}|undefined
   // Вызов роли: ответ ложится в дочернюю комнату, а не ответом на
   // синтетический subagent:ID. Берём последнее сообщение получателя там.
   ?? (c.child_chat_id && c.child_chat_id!==(row.chat_id??"")
     ? db.prepare("SELECT chat_id,text FROM chat_messages WHERE chat_id=? AND from_user_id=? AND COALESCE(message_type,'')!='system' ORDER BY rowid DESC LIMIT 1")
       .get(c.child_chat_id,c.recipient_id) as {chat_id:string,text:string}|undefined
     : undefined);
 if(answer){
  const originChat=row.chat_id??card(c.question_id,c.recipient_id)?.chat_id;
  return {...c,status:"answered",activity:"Ответ получен",answer:answer.chat_id===originChat?undefined:answer.text,terminal:true};
 }
 const room=c.child_chat_id?db.prepare("SELECT closed_at,archived_at FROM chats WHERE id=?").get(c.child_chat_id) as {closed_at:string|null;archived_at:string|null}|undefined:undefined;
 if(room?.closed_at||room?.archived_at)return {...c,status:"cancelled",activity:"Обращение закрыто вместе с комнатой",terminal:true};
 if(c.call_kind==="subagent" && c.child_chat_id && c.child_chat_id!==row.chat_id &&
    ["queued","starting"].includes(c.status) && hasLiveChatTurn(c.child_chat_id,c.recipient_id))return {...c,...workingSubagent};
 if(q?.status==="pending" && !["delivered","busy"].includes(c.status))return {...c,status:"queued",activity:"Вопрос находится в очереди; запуск ещё не подтверждён"};
 return c;
}
export function updateCoordination(questionId:string,recipientId:string,patch:Partial<Coordination>){
 const row=card(questionId,recipientId);if(!row)return;
 const c:Coordination=parse(row.steps).coordination;
 // Late tokens from a cancelled/superseded run cannot resurrect it.
 if(c.terminal && patch.status!=='cancelled')return;
 Object.assign(c,patch);
 db.prepare("UPDATE chat_messages SET text=?,steps=? WHERE id=?").run(c.requester_name+" → "+c.recipient_name+": "+c.activity,JSON.stringify({duration_ms:0,items:[],coordination:c}),row.id);
 publish(row.id);
}
// Реестр подписчиков живёт в листовом модуле (coordinationAnswerBus.ts), чтобы
// не замыкать цикл chatCoordination ↔ roleCrossSessionMessage (12.11.2026).
export { onCoordinationAnswered } from "./coordinationAnswerBus.js";
export function coordinationDeliveryChanged(deliveryId:string){
 const q=db.prepare("SELECT message_id,role_id,status,delivery_id FROM chat_message_queue WHERE id=?").get(deliveryId) as {message_id:string;role_id:string;status:string;delivery_id:string}|undefined;if(!q?.message_id)return;
 ensureCoordinationCard(q.message_id,q.role_id);
 const now=new Date().toISOString();
 if(q.status==="picked")updateCoordination(q.message_id,q.role_id,{status:"starting",activity:"Вопрос взят из очереди; готовится запуск",last_activity_at:now});
 if(q.status==="failed"||q.status==="superseded")updateCoordination(q.message_id,q.role_id,{status:q.status==="failed"?"error":"cancelled",activity:q.status==="failed"?"Не удалось получить ответ":"Обращение остановлено или отменено",terminal:true,last_activity_at:now});
 if(q.status==="done"){
  const reply=db.prepare("SELECT text FROM chat_messages WHERE reply_to_message_id=? AND from_user_id=? ORDER BY rowid DESC LIMIT 1").get(q.message_id,q.role_id) as {text:string}|undefined;
  updateCoordination(q.message_id,q.role_id,reply?{status:"answered",activity:"Ответ получен",answer:reply.text,terminal:true,last_activity_at:now}:{status:"delivered",activity:"Вопрос доставлен в рабочую сессию; ответ ещё не получен",last_activity_at:now});
  if(reply)emitCoordinationAnswered({deliveryKey:q.delivery_id,questionId:q.message_id,recipientId:q.role_id,answer:reply.text});
 }
}
const lastUpdate=new Map<string,number>();
export function coordinationActivity(questionId:string|undefined,recipientId:string,event:any){
 if(!questionId)return;
 const sub=event?.assistantMessageEvent?.type;
 let status:string|undefined,activity:string|undefined;
 if(sub==="thinking_start"||sub==="thinking_delta"){status="thinking";activity="Роль думает над вопросом";}
 if(sub==="text_delta"){status="responding";activity="Роль пишет ответ";}
 if(event?.type==="tool_execution_start"){status="working";activity="Выполняет: "+String(event.toolName??"действие");if(event.args?.operation)activity+=" · "+String(event.args.operation);}
 if(!status)return;
 const key=questionId+":"+recipientId,now=Date.now();
 if(event.type!=="tool_execution_start" && now-(lastUpdate.get(key)??0)<2000)return;
 lastUpdate.set(key,now);if(lastUpdate.size>1000)lastUpdate.delete(lastUpdate.keys().next().value!);
 updateCoordination(questionId,recipientId,{status,activity,last_activity_at:new Date(now).toISOString()});
}
/**
 * Обращение закрыто: ответ получен (или ход сорвался).
 *
 * Где лежит ответ — важно (владелец 29.10.2026):
 *  - ответ в ДРУГОЙ комнате, чем карточка (обращение роли к роли: карточка
 *    у отправителя, ответ — в личке получателя) → текст ответа КЛАДЁМ в
 *    карточку: в нитке отправителя ответа нет, иначе итог нигде не виден;
 *  - ответ в ТОЙ ЖЕ комнате, где карточка (обычный разговор) → текст в
 *    карточку НЕ кладём: он уже рядом, и копия была вторым дублем.
 *
 * answerChatId — комната, куда лег ответ. Не передан — считаем, что ответ
 * в другой комнате (текст кладём).
 *
 * При сбое причина сходит в activity: ответа нет нигде, иначе её негде
 * показать.
 */
export function coordinationAnswered(questionId:string,recipientId:string,answer:string,failed=false,answerChatId?:string){
 const row=card(questionId,recipientId);
 if(!row)return;
 const sameRoom=!!answerChatId&&answerChatId===row.chat_id;
 updateCoordination(questionId,recipientId,{
   status:failed?"error":"answered",
   activity:failed?("Ход завершился ошибкой: "+String(answer).slice(0,200)):"Ответ получен",
   answer:sameRoom?undefined:answer,
   terminal:true,
   last_activity_at:new Date().toISOString(),
 });
}

// Probe writes and reads the same card mechanism inside a rolled-back transaction.
// No role is launched and no probe messages are broadcast.
export function checkChatCoordination(){
 const rollback=new Error("probe_complete");probing=true;
 try{db.transaction(()=>{
  const owner=db.prepare("SELECT id FROM users WHERE role='owner' LIMIT 1").get() as {id:string}|undefined;
  const roles=db.prepare("SELECT id FROM users WHERE role_key IS NOT NULL LIMIT 2").all() as {id:string}[];
  if(!owner || roles.length<2)throw new Error("Нет владельца или двух ролей для пробы");
  const id="coord-probe-"+crypto.randomUUID(),child=id+"-child";
  for(const c of [id,child])db.prepare("INSERT INTO chats(id,kind,title,created_by) VALUES(?,'direct','Проба обращения',?)").run(c,owner.id);
  for(const [c,u] of [[id,owner.id],[id,roles[0].id],[child,roles[0].id],[child,roles[1].id]])
   db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(c,u);
  const insert=db.prepare("INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id) VALUES(?,?,'Проба','chat',?)");
  insert.run(id,owner.id,id);insert.run(child,roles[0].id,child);
  registerCoordinationOrigin(child,id,roles[0].id);ensureCoordinationCard(child,roles[1].id);
  coordinationAnswered(child,roles[1].id,"Проба ответа");
  const row=card(child,roles[1].id);
  if(!row || coordinationCardData(row)?.answer!=="Проба ответа")throw new Error("Обращение/ответ не вернулись в исходный чат");
  throw rollback;
 })();}catch(error){return error===rollback?{ok:true}:{ok:false,reason:String(error)};}finally{probing=false;}
 return {ok:false,reason:"Проба не завершилась"};
}
export function startChatCoordinationWatcher(){
 const check=()=>{const r=checkChatCoordination();if(r.ok)return;
  const type="chat_coordination_watch";
  if(db.prepare("SELECT 1 FROM notifications WHERE type=? AND created_at>=datetime('now','-1 day')").get(type))return;
  for(const owner of db.prepare("SELECT id FROM users WHERE role='owner'").all() as {id:string}[])
   db.prepare("INSERT INTO notifications(id,user_id,type,text) VALUES(?,?,?,?)").run(crypto.randomUUID(),owner.id,type,"Цепочка обращений в чате не сохраняется: "+r.reason+". Статусы коллег могут быть не видны. Проверить chatCoordination.ts и выполнить checkChatCoordination.");
 };
 check();const timer=setInterval(check,15*60*1000);timer.unref();return ()=>clearInterval(timer);
}

export function traceCoordination(action:()=>unknown){try{action();}catch(error){console.warn("[chat-coordination] status update failed:",error instanceof Error?error.message:String(error));}}
