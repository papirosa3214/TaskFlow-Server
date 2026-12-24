import crypto from "node:crypto";
import type {Database} from "better-sqlite3";
import db from "../db.js";
import {createIntegrationActionStore,type IntegrationAction} from "./integrationActionStore.js";
import {executeIntegrationAction,type ActionCommand} from "./integrationActionExecution.js";
import {createGmailDraftAdapter} from "./gmailDraftAction.js";
import {integrationActionBridge,type IntegrationBridge} from "../runtime/integrationActionBridge.js";
const labels:Record<string,string>={to:"Кому",cc:"Копия",bcc:"Скрытая копия",subject:"Тема",body:"Текст",html:"HTML-версия"};
const messages:Record<string,string>={forbidden:"Нет доступа к действию.",account_unavailable:"Подключение недоступно.",revision_conflict:"Данные изменились. Обновите форму перед сохранением.",external_conflict:"Черновик изменён в Gmail. Обновите форму.",request_conflict:"Этот запрос уже использован для другого изменения.",action_busy:"Предыдущее действие ещё выполняется.",unknown_outcome:"Результат операции неизвестен. Повтор заблокирован, проверьте состояние в приложении сервиса.",preflight_failed:"Не удалось проверить актуальное состояние.",invalid_fields:"Проверьте поля формы.",action_closed:"Действие уже завершено."};
function describe(action:IntegrationAction,meta:any={}){
 const ready=action.state==='ready'&&!meta.readonly&&!meta.error;
 return {id:action.id,title:action.kind==='gmail_draft'?"Черновик Gmail":"Действие приложения",state:action.state,revision:action.revision,
  statusText:action.state==='succeeded'?"Письмо отправлено":action.state==='unknown'?"Результат требует проверки":action.state==='running'?"Выполняется":"Черновик не отправлен",
  fields:Object.entries(action.fields).map(([key,value])=>({key,label:labels[key]??key,value:String(value??''),multiline:['body','html'].includes(key)})),
  operations:ready?[{id:'save',label:'Сохранить',requiresClean:false},{id:'send',label:'Отправить',requiresClean:true}]:[],
  note:meta.error?messages[meta.error]??"Сервис недоступен.":meta.note??(action.state==='unknown'?messages.unknown_outcome:null),
  attachments:meta.attachments??[],receipt:action.receipt??null};
}
export function createIntegrationActionService(database:Database,bridge:IntegrationBridge=integrationActionBridge,instance=crypto.randomUUID()){
 const store=createIntegrationActionStore(database,instance);
 const canAccess=(ownerId:string,chatId:string,scope: "room" | "thread" | "any" = "any")=>{
  if(scope!=="thread" && database.prepare(`SELECT 1 FROM users u JOIN chat_members cm ON cm.member_id=u.id JOIN chats c ON c.id=cm.chat_id WHERE u.id=? AND u.role='owner' AND c.id=?`).get(ownerId,chatId))return true;
  if(scope==="room" || !database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pure_threads'").get())return false;
  return !!database.prepare(`SELECT 1 FROM users u WHERE u.id=? AND u.role='owner' AND u.type='human'
   AND COALESCE(u.archived,0)=0 AND EXISTS(SELECT 1 FROM pure_threads WHERE id=?)`).get(ownerId,chatId);
 };
 const bound=(ownerId:string,chatId:string,id:string)=>{const a=store.get(id);if(!a||a.ownerId!==ownerId||a.chatId!==chatId||!canAccess(ownerId,chatId))throw Error('forbidden');return a;};
 return {
  canAccess,
  async registerGmailDraft(ownerId:string,chatId:string,accountId:string,draftId:string){
   if(!canAccess(ownerId,chatId))throw Error('forbidden');
   const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),28_000);
   try{
    const snapshot=await bridge(ownerId,{operation:'read',accountId,resourceId:draftId},controller.signal);
    if(snapshot.error||!snapshot.fields||!snapshot.fingerprint)throw Error('gmail_unavailable');
    const existing=database.prepare("SELECT id,binding FROM integration_actions WHERE kind='gmail_draft' AND owner_id=? AND account_id=? AND resource_id=?").get(ownerId,accountId,draftId) as {id:string;binding:string}|undefined;
    if(existing){if(JSON.parse(existing.binding).chatId!==chatId)throw Error('draft_already_bound');return existing.id;}
    const id=crypto.randomUUID();store.create({id,kind:'gmail_draft',ownerId,chatId,accountId,resourceId:draftId},snapshot.fields,snapshot.fingerprint);return id;
   }finally{clearTimeout(timer);}
  },
  async load(ownerId:string,chatId:string,id:string){
   let action=bound(ownerId,chatId,id);if(action.state!=='ready')return describe(action);
   const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),28_000);
   try{
    const meta=await bridge(ownerId,{operation:'read',accountId:action.accountId,resourceId:action.resourceId},controller.signal);
    if(meta.error||!meta.fields||!meta.fingerprint)throw Error('unavailable');
    if(meta.fingerprint!==action.fingerprint){store.refresh(id,action.fingerprint,meta);action=bound(ownerId,chatId,id);}
    return describe(action,meta);
   }catch{return describe(action,{error:'account_unavailable'});}finally{clearTimeout(timer);}
  },
  async execute(ownerId:string,chatId:string,id:string,command:ActionCommand){
   bound(ownerId,chatId,id);
   const adapter=createGmailDraftAdapter(bridge);
   const result=await executeIntegrationAction(store,{authorize:async(actor,b)=>canAccess(actor.userId,b.chatId),accountActive:async(b,signal)=>{
    const r=await bridge(b.ownerId,{operation:'account',accountId:b.accountId},signal);return r.active===true;
   },adapter:kind=>kind==='gmail_draft'?adapter:undefined},id,{userId:ownerId,kind:'owner',chatId},command);
   return {...describe(bound(ownerId,chatId,id)),error:result.error??null,message:result.error?messages[result.error]??"Действие не выполнено.":null};
  },
 };
}
export const integrationActionService=createIntegrationActionService(db);
