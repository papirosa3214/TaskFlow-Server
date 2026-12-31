// Direct, deliberately small TaskFlow service allowlist. No host/gateway,
// loader, generic batch, shell or file-write alternative is constructed here.
import {Check,Errors} from "typebox/value";
import {Type} from "typebox";
import db from "../db.js";
import {taskflowTools} from "./inProcessRun.js";
import {createRoleSkillUseTool} from "./roleSkillUse.js";
import {createSkillCallBudget,createTaskflowSkillsTool} from "./roleSkillsTool.js";
import {createRoleCallStatusTool} from "./roleCallStatus.js";
import {createRoleCallTool,createRoleCallSteerTool,resetRoleCallCounters,type RoleCallRunner} from "./roleCallTool.js";
import {createToolResultTool,catalogAuthorize} from "./roleToolCatalog.js";
import {toolResultCapSettings} from "./toolResultCap.js";
import {artifactOwnedBy} from "./toolResultArtifact.js";
import {ownerCommandResultTool} from "./ownerCommandDelivery.js";
import {scopedDiagnosticTools} from "./scopedDiagnostics.js";
import {modeAllowsTool,type ChatWorkMode} from "./chatWorkMode.js";
import {t3AssistantTools} from "./t3AssistantTools.js";
import type {Context,Tool} from "./universalTaskflow.js";

const SERVICES=new Set([
 "taskflow_library","taskflow_kb_search","taskflow_rag_search","taskflow_doc_read","taskflow_doc_write",
 "taskflow_recall","taskflow_remember","taskflow_chat_share_material","taskflow_ask_user_question",
 "taskflow_chat_history","taskflow_agents","taskflow_work_plan","taskflow_work_item_submit",
]);
const PLAN_READ=new Set(["taskflow_library","taskflow_kb_search","taskflow_rag_search","taskflow_doc_read",
 "taskflow_recall","taskflow_chat_read","taskflow_chat_history","taskflow_agents","taskflow_skills","taskflow_use_skill","taskflow_tool_result","taskflow_logs","taskflow_diagnose","taskflow_owner_command_result","taskflow_t3_discover","taskflow_t3_delegation_status"]);
export function boundedResultTool(scope:{role:string;chatId:string;sessionId:string}):Tool {
 const tool=createToolResultTool(scope);
 return {...tool,description:"Read a bounded piece of an earlier tool output from this exact chat session. Use id from the result, offset (character) and limit, or query (up to 200 chars). Continue only at the returned next_offset. No other session is accessible.",
  async execute(id,args,signal,onUpdate){
   if(!artifactOwnedBy(String(args?.id??""),scope))throw Error("Артефакт не принадлежит этой сессии.");
   const cap=toolResultCapSettings();
   const max=Math.min(3500,Math.max(1,cap.maxChars-300));
   const offset=args.offset??0,limit=args.limit??max;
   if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||
      (args.query!==undefined&&(typeof args.query!=="string"||!args.query.trim()||args.query.length>200)))
    throw Error('taskflow_tool_result: offset >= 0, limit >= 1, query до 200 символов. Пример: {"id":"ID из сводки","offset":0,"limit":1000}.');
   const result=await tool.execute(id,{...args,offset,limit:Math.min(limit,max)},signal,onUpdate);
   if(args.query && !result.isError){
    const data=JSON.parse(result.content[0].text);
    if(Array.isArray(data.matches)){
     const count=data.matches.length;
     while(data.matches.length && JSON.stringify({...data,truncated_matches:count-data.matches.length}).length>max)data.matches.pop();
     return {...result,content:[{type:"text",text:JSON.stringify({...data,truncated_matches:count-data.matches.length})}]};
    }
   }
   return result;
  }
 };
}
export function scopedAssistantServiceTools(input:Context&{chatId:string;messageId:string;sessionId:string;continuation?:boolean},runner?:RoleCallRunner):Tool[]{
 if(input.role!=="secretary"||!input.chatId||!input.messageId)return [];
 const authorize=catalogAuthorize({role:input.role,executionMode:"chat"});
 const context:Context={...input,executionMode:"chat",authorize};
 const skillReads=new Set<string>(),skillBudget=createSkillCallBudget();
 const childRead:Tool={name:"taskflow_chat_read",description:"Прочитать итог и последние сообщения вызванной роли из её дочернего треда. Передай chat_id из taskflow_delegate. Не читает посторонние чаты.",
  parameters:Type.Object({chat_id:Type.String(),limit:Type.Optional(Type.Integer({minimum:1,maximum:8}))}),
  async execute(_id,args){
   const room=db.prepare(`SELECT call_state FROM chats c WHERE c.id=? AND c.call_role_id IS NOT NULL AND COALESCE(c.branch_of_chat_id,c.parent_chat_id)=?
     AND EXISTS(SELECT 1 FROM chat_members m WHERE m.chat_id=c.id AND m.member_id=?)`).get(args.chat_id,input.chatId,input.actor) as {call_state:string}|undefined;
   if(!room)throw Error("Укажи ID дочерней сессии из ответа taskflow_delegate; чужие чаты недоступны.");
   const rows=db.prepare(`SELECT id,from_user_id,text,created_at FROM chat_messages WHERE chat_id=? AND COALESCE(is_session_marker,0)=0 ORDER BY created_at DESC,rowid DESC LIMIT ?`)
     .all(args.chat_id,args.limit??4).reverse();
   return {content:[{type:"text",text:JSON.stringify({chat_id:args.chat_id,state:room.call_state,messages:rows})}]};
  }};
 const helpers=[...scopedDiagnosticTools(),ownerCommandResultTool({chatId:input.chatId,actor:input.actor}),childRead,createRoleSkillUseTool(context,skillReads,skillBudget),createTaskflowSkillsTool(context,skillReads,skillBudget),
   boundedResultTool({role:input.role,chatId:input.chatId,sessionId:input.sessionId}),...t3AssistantTools(input)];
 if(!input.continuation&&input.mode!=="plan"){
  resetRoleCallCounters(input.role,input.chatId);
  helpers.push(createRoleCallTool(context,runner),createRoleCallSteerTool(context),createRoleCallStatusTool(context));
 }
 const writes=new Map<string,Promise<any>>();
 const direct=taskflowTools(input.role,input.model??null,undefined,undefined,false,{chatId:input.chatId,messageId:input.messageId})
  .filter(t=>SERVICES.has(t.name));
 return [...direct,...helpers].filter(t=>authorize(t.name)&&
  (input.mode==="plan"?PLAN_READ.has(t.name):modeAllowsTool(input.mode as ChatWorkMode,t.name)))
  .map(t=>({...t,async execute(id:string,args:any,signal?:AbortSignal,onUpdate?:any){
    if(!authorize(t.name))throw Error("Инструмент недоступен в этом треде.");
    signal?.throwIfAborted();
    if(!Check(t.parameters,args??{})){
     const issues=[...Errors(t.parameters,args??{})].slice(0,3).map((e:any)=>String(e.instancePath??e.path??"")+": "+e.message).join("; ");
     throw Error(t.name+": исправь аргументы: "+issues+". Операция не выполнялась.");
    }
    if(!["taskflow_doc_write","taskflow_remember","taskflow_chat_share_material"].includes(t.name))
     return t.execute(id,args??{},signal,onUpdate);
    const key=JSON.stringify([t.name,Object.entries(args??{}).sort(([a],[b])=>a.localeCompare(b))]);
    const old=writes.get(key);
    if(old)return old;
    const result=t.execute(id,args??{},signal,onUpdate);
    writes.set(key,result);
    try{
     const value=await result;
     if(value?.isError===true)writes.delete(key);
     return value;
    }catch(error){writes.delete(key);throw error;}
  }}));
}
