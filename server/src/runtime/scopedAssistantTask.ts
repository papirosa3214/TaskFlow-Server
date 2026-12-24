// Toolset factory for a controlled task. This is the single extra control
// operation; ordinary work uses the five native SDK tools. A runtime must
// expose only this toolset during the controlled task, never an unrestricted
// alternate write/host/bash/gateway or executable extension.
import {Type} from "typebox";
import db from "../db.js";
import {operationConfirmation} from "./operationConfirmation.js";
import {ScopedGitStage} from "./scopedGitStage.js";
import {ScopeVerifier,type ScopeContext,type FileRule,type ExtensionJudge} from "./changeScopePolicy.js";
import {judgeChangeScope} from "./changeScopeArbiter.js";
import {approvedScopeFor,requestScopeApproval,revokeScope,assertScopeOwnerRequest,revokeOtherScopes} from "./changeScopeApprovalStore.js";
import {questionById,payloadOf} from "../lib/chatQuestions.js";
import {broadcastToUsers} from "../ws.js";
import {roomAudience} from "../lib/chatAudience.js";
import {waitForAnswer,deliverAnswer,liveInterruptEvent,liveResumeEvent} from "../lib/questionWait.js";
import type {Tool} from "./universalTaskflow.js";

const response=(value:unknown)=>({content:[{type:"text",text:JSON.stringify(value)}]});
const name="taskflow_change_scope";
const rule=Type.Object({path:Type.String({minLength:1,maxLength:500}),type:Type.Union([Type.Literal("modify"),Type.Literal("create"),Type.Literal("delete")]),
 ranges:Type.Optional(Type.Array(Type.Object({start:Type.Integer({minimum:1}),end:Type.Integer({minimum:1})},{additionalProperties:false}),{maxItems:100}))},{additionalProperties:false});

export function isScopedRoleResult(ctx:Pick<ScopeContext,"chatId"|"roleId"|"requestId">):boolean {
 return !!db.prepare(`SELECT 1 FROM chat_messages m JOIN chat_message_queue q ON q.chat_id=m.chat_id AND q.message_id=m.id
  WHERE m.id=? AND m.chat_id=? AND m.from_user_id='taskflow_system' AND m.message_type='system'
   AND q.role_id=? AND (q.delivery_id LIKE 'subagent:%' OR q.delivery_id LIKE 'owner-command:%')`).get(ctx.requestId,ctx.chatId,ctx.roleId);
}
export async function createScopedAssistantTask(ctx:ScopeContext,judge:ExtensionJudge=judgeChangeScope,resume?:{stageDir:string;baselineHash:string;questionId:string},readOnlyContinuation=false){
 if(readOnlyContinuation){
  if(!isScopedRoleResult(ctx)||resume)throw Error("Не подтверждён серверный результат вызванной роли.");
 }else{
  assertScopeOwnerRequest(ctx);
  revokeOtherScopes(ctx);
 }
 const stage=resume
  ? await ScopedGitStage.reopen(ctx,resume.stageDir,resume.baselineHash,()=>approvedScopeFor(ctx),()=>operationConfirmation(ctx.chatId))
  : await ScopedGitStage.prepare(ctx,()=>{if(readOnlyContinuation)throw Error("Это результат роли, не новое поручение владельца на изменение файлов.");return approvedScopeFor(ctx);},()=>readOnlyContinuation||operationConfirmation(ctx.chatId),readOnlyContinuation);
 const verifier=new ScopeVerifier(judge);
 let closed=false;
 let terminal:"cancelled"|"applied"|"closed"="closed";
 let terminalCalls=0;
 let waitingId:string|undefined=resume?.questionId;
 let busy=false;
 const dispose=async()=>{
  if(closed)return;
  if(!readOnlyContinuation)revokeScope(ctx);
  await stage.dispose();
  closed=true;
 };
 // The same server-owned question is used for explicit proposals and protected changes discovered at apply.
 const askScope=async(goal:string,rules:FileRule[],related:boolean,signal?:AbortSignal)=>{
     const {proposal,question}=requestScopeApproval(ctx,goal,rules,stage.baseline,related,stage.dir);
     if(!question)throw Error("Вопрос не найден.");
     if(question.status==="open"){
      waitingId=question.id;
      const wait=waitForAnswer(question.id,{signal});
      const latest=questionById(question.id);
      if(latest?.status==="answered"&&latest.answer_json)deliverAnswer(question.id,JSON.parse(latest.answer_json));
      broadcastToUsers(roomAudience(ctx.chatId),liveInterruptEvent({chatId:ctx.chatId,userId:ctx.roleId,questionId:question.id,messageId:question.message_id!,payload:payloadOf(question)}));
      const answer=await wait;
      broadcastToUsers(roomAudience(ctx.chatId),liveResumeEvent({chatId:ctx.chatId,userId:ctx.roleId,questionId:question.id,outcome:answer?"answered":"expired"}));
      if(!operationConfirmation(ctx.chatId)){waitingId=undefined;return {status:"confirmation_disabled"};}
      if(!answer)return {status:"open",question_id:question.id,scope:proposal.id};
      waitingId=undefined; // a resolved question no longer pins the temporary stage
     }
     try{approvedScopeFor(ctx);return {status:"approved",scope:proposal.id,question_id:question.id};}
     catch{return {status:"not_approved",scope:proposal.id,question_id:question.id};}
 };
 const control:Tool={
  name,
  description:"Единое согласование области изменения кода для текущего поручения. Обычные документы вне кода и серверной конфигурации не требуют согласования; сохрани их в копии и вызови apply. Для проекта или защищённых файлов сначала исследуй через read/grep/bash; propose — один список защищённых файлов и диапазонов исходных строк с целью, сервер задаёт владельцу один вопрос. После подтверждения пять штатных инструментов работают в изолированной копии. apply — по завершении проверок проверить полный фактический diff и применить разрешённый патч в выбранной папке; reason — доказательство необходимости дополнительных связанных правок, если такие возникли. Не проси отдельного согласия на каждую команду. cancel — отозвать пакет и закрыть копию. status — проверить сохранённое состояние согласия. Путь files[].path всегда относительный к /workspace, например REPORT.md, а не /home/... или /workspace/REPORT.md. После applied/cancelled пакет завершён; не вызывай его снова.",
  parameters:Type.Object({action:Type.Union([Type.Literal("propose"),Type.Literal("status"),Type.Literal("apply"),Type.Literal("cancel")]),
   goal:Type.Optional(Type.String({minLength:1,maxLength:2000})),files:Type.Optional(Type.Array(rule,{minItems:1,maxItems:50})),
   related:Type.Optional(Type.Boolean({description:"Разрешить необходимые дополнительные зависимые правки в этой же папке с проверкой локальной Qwen."})),
   reason:Type.Optional(Type.String({maxLength:2500}))},{additionalProperties:false}),
  async execute(_id,args,signal){
   if(closed){
    terminalCalls++;
    return response({status:terminal,terminal:true,hint:"Пакет завершён. Больше не вызывай taskflow_change_scope и инструменты этой копии; дай итог или продолжай с доступными инструментами документов/памяти.",repeated:terminalCalls>1});
   }
   if(busy)throw Error("Дождись завершения текущего действия над пакетом.");
   signal?.throwIfAborted();busy=true;
   try{
    if(args.action==="propose"){
     if(stage.writeBlockReason)return response({status:"workspace_read_only",hint:stage.writeBlockReason});
     if(!operationConfirmation(ctx.chatId))return response({status:"confirmation_disabled",hint:"Работай в текущей изолированной копии; Qwen и вопрос владельцу отключены."});
     if(typeof args.goal!=="string"||!Array.isArray(args.files))throw Error("Передай цель и весь список files с диапазонами.");
     // Normalize only exact, known workspace prefixes: never accept a guessed host path.
     const requested=(args.files as FileRule[]).map(rule=>{
      if(typeof rule.path!=="string")return rule;
      const prefix=["/workspace/",stage.cwd+"/",ctx.root+"/"].find(p=>rule.path.startsWith(p));
      return prefix?{...rule,path:rule.path.slice(prefix.length)}:rule;
     });
     const rules:FileRule[]=[];
     for(const rule of requested){if(!await stage.isFreeDocument(rule.path))rules.push(rule);}
     if(!rules.length)return response({status:"approval_not_needed",hint:"Обычные документы не требуют разрешения. Создай или измени их, затем apply."});
     return response(await askScope(args.goal,rules,args.related===true,signal));
    }
    if(args.action==="status"){
     if(stage.writeBlockReason)return response({status:"workspace_read_only",hint:stage.writeBlockReason});
     if(!operationConfirmation(ctx.chatId))return response({status:"confirmation_disabled"});
     try{return response({status:"approved",scope:approvedScopeFor(ctx).proposal.id});}
     catch{return response({status:"not_approved",question_id:waitingId,hint:waitingId?"Дождись решения владельца; не повторяй status в цикле.":"Если надо изменить файлы, вызови propose один раз; иначе завершай чтение."});}
    }
    if(args.action==="apply"){
     if(stage.writeBlockReason)return response({status:"workspace_read_only",hint:stage.writeBlockReason});
     const reason=typeof args.reason==="string"?args.reason:"";
     let result=await stage.apply(verifier,reason);
     let hasGrant=false;try{approvedScopeFor(ctx);hasGrant=true;}catch{/* no grant */}
     if(!result.allowed&&operationConfirmation(ctx.chatId)&&!hasGrant){
      const blocked=result.changes.filter(c=>c.decision==="owner");
      // A Bash edit in a plain directory may change a source/config file in the disposable copy.
      // Derive exact ranges from the server-generated diff, and ask once instead of a dead-end rejection.
      if(blocked.length&&blocked.every(c=>c.kind==="create"||c.kind==="delete"||c.kind==="modify")){
       const map=new Map<string,FileRule>();
       for(const c of blocked){
        if(c.kind==="modify"){
         const start=Math.max(1,c.oldStart),end=c.oldCount?Math.max(start,c.oldStart+c.oldCount-1):start;
         const rule=map.get(c.path)??{path:c.path,type:"modify",ranges:[]};rule.ranges!.push({start,end});map.set(c.path,rule);
        }else map.set(c.path,{path:c.path,type:c.kind as "create"|"delete"});
       }
       if(map.size<=50&&[...map.values()].every(r=>(r.ranges?.length??0)<=100)){
        const decision=await askScope("Применить подготовленные защищённые изменения к текущему поручению",[...map.values()],false,signal);
        if(decision.status!=="approved"&&decision.status!=="confirmation_disabled")return response(decision);
        result=await stage.apply(verifier,reason);
       }
      }
     }
     const summary=result.changes.map(({patch,...change})=>change);
     if(result.allowed){terminal="applied";await dispose();return response({status:"applied",terminal:true,changes:summary,hint:"Изменения применены. Не повторяй apply."});}
     return response({status:"rejected",changes:summary,hint:"Защищённые изменения не применены. Если нет согласованного пакета, вызови propose один раз для файлов с decision=owner и точных исходных диапазонов; иначе убери несогласованные изменения."});
    }
    if(args.action==="cancel"){terminal="cancelled";await dispose();return response({status:"cancelled",terminal:true,hint:"Пакет закрыт, изменения не применены. Не повторяй status/cancel; дай итог."});}
    throw Error("Неизвестное действие.");
   }finally{busy=false;}
  },
 };
 return {tools:readOnlyContinuation?stage.tools().filter(t=>["read","grep","bash"].includes(t.name)):[...stage.tools(),control],cwd:stage.cwd,dispose,stage,readOnlyContinuation,isClosed:()=>closed,
  finishTurn:async(cancelled:boolean)=>{if(!closed&&(cancelled||!waitingId))await dispose();},
 };
}
