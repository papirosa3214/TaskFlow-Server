import {createHash,randomUUID} from "node:crypto";
import {Type} from "typebox";
import db from "../db.js";
import {ordinaryRoleThread} from "../lib/threadRoleAccess.js";
import {roomAudience} from "../lib/chatAudience.js";
import {broadcastToUsers} from "../ws.js";
import {createQuestionRow,questionById,cancelQuestionRowIfOpen,type QuestionPayload} from "../lib/chatQuestions.js";
import {waitForAnswer,deliverAnswer,liveInterruptEvent,liveResumeEvent} from "../lib/questionWait.js";
import {configuredT3Hosts} from "../integrations/t3/transport.js";
import {T3Adapter,type LaunchInput} from "../integrations/t3/adapter.js";
import {record,records} from "../integrations/t3/approvals.js";
import {awaitDelegation,delegationView,stopLinkedRun,type DelegationLink} from "../integrations/t3/delegation.js";
import {presentT3Approval} from "./t3ApprovalQuestions.js";
import {operationConfirmation} from "./operationConfirmation.js";
import {toolRequestStore} from "./toolRequestStore.js";
import type {Tool} from "./universalTaskflow.js";

type Context={actor:string;role:string;mode:string;chatId:string;messageId:string;continuation?:boolean};
const TOKEN=Type.String({minLength:1,maxLength:512,pattern:"\\S"});
const OFFSET=Type.Optional(Type.Integer({minimum:0,maximum:1_000_000}));
export const T3_DELEGATE_SELECTION=Type.Object({hostId:TOKEN,projectId:TOKEN,providerInstanceId:TOKEN,model:TOKEN,title:Type.String({minLength:1,maxLength:180}),worktreePath:Type.Optional(Type.String({minLength:1,maxLength:4096}))});
const operation="taskflow_delegate";
const steerOperation="taskflow_delegate_steer";
const storeScope=(ctx:Context)=>JSON.stringify(["t3-delegation",ctx.chatId]);
const response=(value:unknown)=>({content:[{type:"text",text:JSON.stringify(value)}],details:value,
 ...(["failed","interrupted","cancelled","rolled_back","unknown"].includes(String(record(value).status))?{isError:true}:{})});
const digest=(data:unknown)=>createHash("sha256").update(JSON.stringify(data)).digest("hex");
const launching=new Set<string>();
const watching=new Set<string>();
const ownerRequest=(ctx:Context)=>!ctx.continuation&&ordinaryRoleThread(ctx.chatId,ctx.actor)&&!!db.prepare(
 "SELECT 1 FROM chat_messages m JOIN users u ON u.id=m.from_user_id WHERE m.chat_id=? AND m.id=? AND u.type='human' AND u.role='owner'"
).get(ctx.chatId,ctx.messageId);
function assertAssistant(ctx:Context){
 if(ctx.actor!=="u-secretary"||ctx.role!=="secretary"||!ordinaryRoleThread(ctx.chatId,ctx.actor))throw Error("T3 доступен только в обычном треде Помощника.");
}
function assertLaunch(ctx:Context){
 assertAssistant(ctx);
 if(!ownerRequest(ctx)||!["work","goal","deep_research"].includes(ctx.mode))throw Error("Делегировать можно только по исходному поручению владельца в режиме работы.");
}
function configured(){
 try{return configuredT3Hosts(process.env);}catch{return [];}
}
function apiFor(hostId:string){const host=configured().find(h=>h.id===hostId);if(!host)throw Error("Хост T3 не настроен. Используй taskflow_t3_discover.");return new T3Adapter(host);}
function page(values:unknown[],offset=0){return {items:values.slice(offset,offset+8),total:values.length,nextOffset:offset+8<values.length?offset+8:null};}
function linkFor(ctx:Context,id:string):DelegationLink|undefined{
 const prior=toolRequestStore.get(ctx.actor,id);
 if(!prior||prior.scope!==storeScope(ctx)||![operation,"taskflow_t3_delegate",steerOperation].includes(prior.operation))return undefined;
 const data=record(prior.result);
 if(typeof data.threadId!=="string"||typeof data.hostId!=="string"||data.delegationId!==id||typeof data.userMessageId!=="string")return undefined;
 if(data.parentChatId!==undefined&&data.parentChatId!==ctx.chatId)return undefined;
 if(data.childThreadId!==undefined&&data.childThreadId!==data.threadId)return undefined;
 // Old records already bind the exact parent through their immutable scope.
 return {...prior.result,parentChatId:ctx.chatId,childThreadId:data.threadId} as DelegationLink;
}
// T3 does not publish trustworthy pricing. Turning off TaskFlow operation
// questions is not an unlimited spending authorization. Reuse an explicit
// provider/model selection in the owner's own task; otherwise one exact
// launch question discloses the unknown cost even with confirmations off.
export function explicitOwnerT3Selection(text:string,providerId:string,model:string){
 const words=text.toLowerCase().split(/\s+/).filter(Boolean).map(word=>word.replace(/^[«"'(]+|[»"'),;!?]+$/gu,""));
 if(words.some(word=>["не","без","not","never","avoid"].includes(word)))return false;
 if(!words.some(word=>["делегируй","поручи","запусти","delegate","launch"].includes(word)))return false;
 const selects=(labels:string[],value:string)=>words.some((word,index)=>
  labels.includes(word.replace(/[:=]$/,""))&&words[index+1]===value.toLowerCase());
 return selects(["через","провайдер","провайдером","provider"],providerId)&&
   selects(["модель","модели","моделью","model"],model);
}
async function approveLaunch(ctx:Context,link:DelegationLink,input:LaunchInput,projectPath:string,signal:AbortSignal,followUp=false){
 assertLaunch(ctx);signal.throwIfAborted();
 const source=db.prepare("SELECT text FROM chat_messages WHERE id=? AND chat_id=?").get(ctx.messageId,ctx.chatId) as {text:string}|undefined;
 if(!operationConfirmation(ctx.chatId)&&(followUp||source&&explicitOwnerT3Selection(source.text,input.providerInstanceId,input.model)))return true;
 const label=followUp?"Отправить уточнение":"Разрешить делегирование";
 const payload:QuestionPayload={presentation:"composer",ownerOperation:true,questions:[{
  header:"Делегирование",question:(followUp?"Продолжить работу в существующем треде T3 Code?":"Передать поручение внешнему агенту T3 Code?")+"\n\nМашина: "+link.hostLabel+"\nПроект: "+projectPath+"\nМодель: "+link.providerInstanceId+" / "+link.model+"\nНазвание: "+input.title+"\nСтоимость этой модели T3 не сообщает. При запуске возможна тарификация провайдера.\n\n"+input.text,
  options:[{label,description:followUp?"Отправить текст в тот же тред.":"Запустить ровно это поручение."},{label:"Отклонить",description:"Не отправлять поручение."}],multiSelect:false,
 }],note:"Внешний агент исполняет задачу в T3 и использует его подтверждения; стоимость зависит от выбранного провайдера."};
 const q=createQuestionRow({chatId:ctx.chatId,roleId:ctx.actor,messageId:randomUUID(),payload});
 try{
  const wait=waitForAnswer(q.id,{signal});
  const latest=questionById(q.id);
  if(latest?.status==="answered"&&latest.answer_json)deliverAnswer(q.id,JSON.parse(latest.answer_json));
  broadcastToUsers(roomAudience(ctx.chatId),liveInterruptEvent({chatId:ctx.chatId,userId:ctx.actor,questionId:q.id,messageId:q.message_id!,payload}));
  const answer=await wait;
  assertLaunch(ctx);signal.throwIfAborted();
  const row=questionById(q.id),selected=answer?.answers[0];
  return !!row&&row.status==="answered"&&row.chat_id===ctx.chatId&&row.role_id===ctx.actor&&row.payload_json===JSON.stringify(payload)&&
   row.answer_json===JSON.stringify(answer)&&answer?.answers.length===1&&selected?.questionIndex===0&&selected.selected.length===1&&
   selected.selected[0]===label&&!selected.custom&&!answer.note;
 }finally{
  const closed=cancelQuestionRowIfOpen(q.id);
  broadcastToUsers(roomAudience(ctx.chatId),liveResumeEvent({chatId:ctx.chatId,userId:ctx.actor,questionId:q.id,outcome:closed?"expired":"answered"}));
 }
}
/**
 * Same public delegate_steer, same durable parent link, same native T3 thread.
 * A follow-up is a new message/turn in that thread, not a second launch.
 */
export async function steerT3Delegation(ctx:Context,delegationId:string,text:string,signal=new AbortController().signal){
 assertLaunch(ctx);signal.throwIfAborted();
 if(!text.trim()||text.length>4000)throw Error("Уточнение T3 должно быть непустым, до 4000 символов.");
 const previous=linkFor(ctx,delegationId);
 if(!previous)throw Error("Связь с поручением не найдена в этом треде.");
 const api=apiFor(previous.hostId);
 const root=previous.rootDelegationId??previous.delegationId;
 const id="t3:"+digest([ctx.chatId,ctx.messageId,root,text]);
 const existing=toolRequestStore.get(ctx.actor,id);
 if(existing){
  if(existing.scope!==storeScope(ctx)||existing.operation!==steerOperation||!existing.result)throw Error("Исход отправки уточнения неизвестен; повтор запрещён.");
  return response(existing.result);
 }
 const snapshot=await api.snapshot(previous.threadId,signal);
 const thread=record(record(snapshot.projection).thread);
 if(thread.id!==previous.threadId||thread.archivedAt!=null||thread.deletedAt!=null)throw Error("Исходный тред T3 недоступен.");
 const {messageId}=api.messageIdentity(previous.threadId,id);
 const link:DelegationLink={parentChatId:ctx.chatId,childThreadId:previous.threadId,rootDelegationId:root,
  delegationId:id,hostId:previous.hostId,hostLabel:previous.hostLabel,threadId:previous.threadId,
  userMessageId:messageId,providerInstanceId:previous.providerInstanceId,model:previous.model,title:previous.title};
 // If the original T3 thread changed provider/model in its own UI, present
 // the current selection rather than silently reverting or choosing one.
 const selection=record(thread.modelSelection);
 if(typeof selection.instanceId!=="string"||typeof selection.model!=="string"||selection.instanceId!==thread.providerInstanceId)throw Error("Текущая модель T3 не подтверждена.");
 link.providerInstanceId=selection.instanceId;link.model=selection.model;
 const input:LaunchInput={requestId:id,projectId:String(thread.projectId??""),title:link.title,providerInstanceId:link.providerInstanceId,model:link.model,text};
 if(!await approveLaunch(ctx,link,input,String(thread.worktreePath??thread.projectId??""),signal,true))return response({status:"not_approved"});
 assertLaunch(ctx);signal.throwIfAborted();
 if(!toolRequestStore.begin({actor:ctx.actor,id,scope:storeScope(ctx),hash:digest([root,text]),operation:steerOperation,state:"running"}))throw Error("Уточнение уже зарегистрировано.");
 const uncertain={...link,status:"unknown",notice:"Проверяй статус исходного треда; не повторяй отправку."};
 toolRequestStore.finish(ctx.actor,id,"submitted",uncertain);
 try{
  await api.send(link.threadId,id,text,signal,"server");
 }catch{
  // Ambiguous ACK: no second dispatch. A native message/run may be visible.
  try{
   const fresh=await api.snapshot(link.threadId,signal);
   const p=record(fresh.projection);
   const view=delegationView(link,p);
   if(view.runId){toolRequestStore.finish(ctx.actor,id,"succeeded",view);return response(view);}
   if(!records(p.messages).some(m=>m.id===messageId&&m.threadId===link.threadId))return response(uncertain);
  }catch{return response(uncertain);}
 }
 const accepted={...link,status:"queued",applied:true,notice:"Уточнение принято T3 в том же треде; выполнение не подтверждено."};
 toolRequestStore.finish(ctx.actor,id,"succeeded",accepted);
 return response(accepted);
}

async function watch(ctx:Context,api:T3Adapter,link:DelegationLink,signal:AbortSignal,onUpdate?:any){
 if(watching.has(link.delegationId))return response({...link,status:"observing",notice:"Делегирование уже отслеживается в исходном действии."});
 watching.add(link.delegationId);
 try{
  return response(await awaitDelegation(api,link,{
   signal,present:(approval,onTimeout)=>presentT3Approval({chatId:ctx.chatId,roleId:ctx.actor,adapter:api,threadId:link.threadId,approval,signal,onTimeout}),
   onUpdate:view=>onUpdate?.(response(view)),
  }));
 }finally{watching.delete(link.delegationId);}
}

/** Shared T3 tools and launch implementation used by the scoped Assistant and orchestration.
 * A model can never construct T3 credentials, arbitrary native RPC calls or
 * answer permissions. Opt-in hosts are configured by the operator. */
function buildT3AssistantTools(ctx:Context,includeDelegation:boolean):Tool[]{
 if(ctx.actor!=="u-secretary"||ctx.role!=="secretary"||!ordinaryRoleThread(ctx.chatId,ctx.actor)||!configured().length)return [];
 const discover:Tool={name:"taskflow_t3_discover",
  description:"Настроенные внешние агенты T3 Code. section=hosts; projects/providers требуют hostId; models требует также providerInstanceId. offset — следующая страница. Точные значения для taskflow_delegate(external=…), без доступа к паролям.",
  parameters:Type.Object({section:Type.Union([Type.Literal("hosts"),Type.Literal("projects"),Type.Literal("providers"),Type.Literal("models")]),hostId:Type.Optional(TOKEN),providerInstanceId:Type.Optional(TOKEN),offset:OFFSET}),
  async execute(_id,args,signal){
   assertAssistant(ctx);signal?.throwIfAborted();
   if(args.section==="hosts")return response(page(configured().map(h=>({hostId:h.id,label:h.label})),args.offset));
   const api=apiFor(args.hostId);
   if(args.section==="projects"){
    const shell=record(await api.shell(signal));
    return response(page(records(shell.projects).filter(p=>p.archivedAt==null).map(p=>({projectId:p.id,title:p.title,workspaceRoot:p.workspaceRoot})),args.offset));
   }
   const providers=await api.providers(signal);
   if(args.section==="providers")return response(page(providers.map(p=>({providerInstanceId:p.instanceId,driver:p.driver,name:p.displayName,enabled:p.enabled,installed:p.installed,status:p.status,availability:p.availability,modelCount:p.models.length})),args.offset));
   const provider=providers.find(p=>p.instanceId===args.providerInstanceId);
   if(!provider)throw Error("Нет такого провайдера. Сначала section=providers.");
   return response(page(provider.models.map(m=>({model:m.slug,name:m.name,isDefault:m.isDefault})),args.offset));
  }};
 const status:Tool={name:"taskflow_t3_delegation_status",
  description:"Статус и результат точного поручения T3 этого треда по delegationId из taskflow_delegate; offset для продолжения результата. wait=true ждёт его журнал событий в текущем рабочем ходе. Не запускает агента повторно.",
  parameters:Type.Object({delegationId:TOKEN,offset:OFFSET,wait:Type.Optional(Type.Boolean())}),
  async execute(_id,args,signal= new AbortController().signal,onUpdate){
   assertAssistant(ctx);signal.throwIfAborted();
   const link=linkFor(ctx,args.delegationId);
   if(!link)throw Error("Связь с поручением не найдена в этом треде.");
   const api=apiFor(link.hostId);
   if(args.wait===true&&ownerRequest(ctx)&&["work","goal","deep_research"].includes(ctx.mode))return watch(ctx,api,link,signal,onUpdate);
   const snapshot=await api.snapshot(link.threadId,signal);
   const view=delegationView(link,record(snapshot.projection),args.offset);
   const receipt=toolRequestStore.get(ctx.actor,args.delegationId);
   if(!view.runId&&receipt?.operation===steerOperation&&record(receipt.result).status==="queued"){
    return response({...view,status:"queued",notice:"T3 подтвердил отправку; выполнение ещё не подтверждено."});
   }
   return response(view);
  }};
 const delegate:Tool={name:operation,
  description:"Исполнить внешнюю часть taskflow_delegate через настроенный T3. Передай одно ограниченное поручение отдельному реальному агенту T3 Code. Сначала taskflow_t3_discover: hostId, projectId, providerInstanceId, model. Отправляется только text; не передавай секреты/лишний контекст. Не выбирай возможно платную модель без согласия владельца. Точное согласование TaskFlow действует при включённых разрешениях; Режим разрешений наследуется из настроек T3 проекта/машины; модель его не задаёт. Дождись итога, затем используй его в ответе владельцу. Повтор того же задания не создаёт новый запуск; для статуса используй delegationId.",
  parameters:Type.Object({...T3_DELEGATE_SELECTION.properties,text:Type.String({minLength:1,maxLength:4000})}),
  async execute(_id,args,signal=new AbortController().signal,onUpdate){
   assertLaunch(ctx);signal.throwIfAborted();
   const api=apiFor(args.hostId);
   const input:LaunchInput={requestId:"",projectId:args.projectId,title:args.title,providerInstanceId:args.providerInstanceId,model:args.model,text:args.text,...(args.worktreePath?{worktreePath:args.worktreePath}:{})};
   const id="t3:"+digest([ctx.chatId,ctx.messageId,api.host.id,input]);
   input.requestId=id;
   const previous=linkFor(ctx,id);
   if(previous){
    const stored=toolRequestStore.get(ctx.actor,id)!;
    if(stored.operation!==operation){
     // Legacy receipts are returned as recorded; only the status tool may read a fresh native result.
     return response(stored.result);
    }
    return watch(ctx,api,previous,signal,onUpdate);
   }
   if(toolRequestStore.get(ctx.actor,id))throw Error("Неизвестный исход прежнего делегирования. Повторный запуск запрещён; проверь T3.");
   if(launching.has(id))throw Error("Такое поручение уже согласуется. Не повторяй запуск.");
   launching.add(id);
   try{
    const [shell,providers]=await Promise.all([api.shell(signal),api.providers(signal)]);
    const project=records(record(shell).projects).find(p=>p.id===input.projectId&&p.archivedAt==null);
    if(!input.text.trim()||!input.title.trim())throw Error("Укажи название и текст поручения.");
    if(!project||typeof project.workspaceRoot!=="string")throw Error("Проект T3 не найден или архивирован.");
    if(input.worktreePath&&!records(record(shell).threads).some(t=>t.projectId===input.projectId&&t.worktreePath===input.worktreePath))throw Error("Рабочая папка не зарегистрирована T3 в выбранном проекте.");
    const provider=providers.find(p=>p.instanceId===input.providerInstanceId&&p.enabled===true&&p.installed===true);
    if(!provider||provider.status==="error"||provider.status==="disabled"||provider.availability==="unavailable"||!provider.models.some(m=>m.slug===input.model))throw Error("Провайдер или модель T3 недоступны. Уточни через taskflow_t3_discover.");
    const identity=api.launchIdentity(id);
    const link:DelegationLink={...identity,parentChatId:ctx.chatId,childThreadId:identity.threadId,delegationId:id,hostId:api.host.id,hostLabel:api.host.label,providerInstanceId:input.providerInstanceId,model:input.model,title:input.title};
    if(!await approveLaunch(ctx,link,input,input.worktreePath??String(project.workspaceRoot),signal))return response({status:"not_approved"});
    assertLaunch(ctx);signal.throwIfAborted();
    // Existing durable operation ledger stores only the bounded parent link,
    // before contacting T3. A crash/lost RPC never creates a second launch.
    if(!toolRequestStore.begin({actor:ctx.actor,id,scope:storeScope(ctx),hash:digest(input),operation,state:"running"}))throw Error("Поручение уже зарегистрировано.");
    toolRequestStore.finish(ctx.actor,id,"submitted",link);
    onUpdate?.(response({...link,status:"starting"}));
    try{await api.launch(input,signal,"server");}
    catch{
     if(signal.aborted){const stopped=await stopLinkedRun(api,link);return response({...link,status:"unknown",notice:stopped?"T3 принял остановку исходного хода.":"Остановку T3 подтвердить не удалось. Проверь исходный тред."});}
     // Reconcile once through the authoritative read surface, never issue
     // a second launch after an ambiguous acknowledgement.
     try{await api.snapshot(link.threadId,signal);}catch{return response({...link,status:"unknown",notice:"T3 не подтвердил запуск. Не повторяй его; проверь статус или исходный тред."});}
    }
    return watch(ctx,api,link,signal,onUpdate);
   }finally{launching.delete(id);}
  }};
 return [discover,status,...(includeDelegation&&ownerRequest(ctx)&&["work","goal","deep_research"].includes(ctx.mode)?[delegate]:[])];
}

/** Public scoped T3 surface: discovery and existing result/status read only. */
export function t3AssistantTools(ctx:Context):Tool[]{return buildT3AssistantTools(ctx,false);}
/** Internal launch implementation of the sole public taskflow_delegate operation. */
export function t3DelegationTool(ctx:Context):Tool|undefined {
 return buildT3AssistantTools(ctx,true).find(tool=>tool.name===operation);
}
