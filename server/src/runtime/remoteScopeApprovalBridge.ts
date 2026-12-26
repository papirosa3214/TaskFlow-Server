import {randomUUID} from "node:crypto";
import {operationConfirmation} from "./operationConfirmation.js";
import {approvedScopeFor,assertScopeOwnerRequest,requestScopeApproval,revokeOtherScopes,revokeScope} from "./changeScopeApprovalStore.js";
import {judgeChangeScope} from "./changeScopeArbiter.js";
import {questionById,payloadOf,createQuestionRow,cancelQuestionRowIfOpen,type QuestionPayload} from "../lib/chatQuestions.js";
import {broadcastToUsers} from "../ws.js";
import {roomAudience} from "../lib/chatAudience.js";
import {waitForAnswer,deliverAnswer,liveInterruptEvent,liveResumeEvent} from "../lib/questionWait.js";
import type {ScopeContext} from "./changeScopePolicy.js";
import {createRemoteScopeVerifier} from "./remoteScopeVerifier.js";

/** Same owner question and local-model policy as the existing VM Assistant.
 * The remote worker sends evidence of its staging area, not an approval. */
export function createRemoteScopeApprovalBridge(binding:Omit<ScopeContext,"baseRevision">,signal:AbortSignal){
 let scope:ScopeContext|undefined;
 const confirmed=()=>operationConfirmation(binding.chatId);
 const onAbort=()=>{if(scope)revokeScope(scope);};
 signal.addEventListener("abort",onAbort,{once:true});
 const verifier=createRemoteScopeVerifier(binding,{
  confirmed,judge:judgeChangeScope,grant:approvedScopeFor,
  async askExtension(grant,changes,requestSignal){
   const ctx=grant.proposal.context;signal.throwIfAborted();requestSignal.throwIfAborted();assertScopeOwnerRequest(ctx);
   if(approvedScopeFor(ctx).proposal.id!==grant.proposal.id)throw Error("Пакет изменился.");
   const linkedSignal=AbortSignal.any([signal,requestSignal]),label="Разрешить дополнение";
   const lines=changes.map(c=>c.path+" — "+(c.kind==="delete"?"УДАЛИТЬ":c.kind==="create"?"создать":`строки ${Math.max(1,c.oldStart)}–${Math.max(1,c.oldStart+c.oldCount-1)}`));
   const payload:QuestionPayload={presentation:"composer",ownerOperation:true,questions:[{header:"Область правок",question:"Дополнительные изменения для цели: "+grant.proposal.goal+"\nПапка: "+ctx.root+"\n"+lines.join("\n"),options:[{label,description:"Выполнить ровно указанное дополнение."},{label:"Отклонить",description:"Не выполнять."}],multiSelect:false}],note:"Только этот проверенный набор изменений; исходное согласование сохраняется."};
   const question=createQuestionRow({chatId:ctx.chatId,roleId:ctx.roleId,messageId:randomUUID(),payload});
   const wait=waitForAnswer(question.id,{signal:linkedSignal});
   const latest=questionById(question.id);if(latest?.status==="answered"&&latest.answer_json)deliverAnswer(question.id,JSON.parse(latest.answer_json));
   broadcastToUsers(roomAudience(ctx.chatId),liveInterruptEvent({chatId:ctx.chatId,userId:ctx.roleId,questionId:question.id,messageId:question.message_id!,payload}));
   const answer=await wait;
   broadcastToUsers(roomAudience(ctx.chatId),liveResumeEvent({chatId:ctx.chatId,userId:ctx.roleId,questionId:question.id,outcome:answer?"answered":"expired"}));
   if(!answer)cancelQuestionRowIfOpen(question.id);
   linkedSignal.throwIfAborted();assertScopeOwnerRequest(ctx);
   const row=questionById(question.id),selected=answer?.answers?.[0];
   return !!row&&row.status==="answered"&&row.chat_id===ctx.chatId&&row.role_id===ctx.roleId&&row.payload_json===JSON.stringify(payload)&&!!row.answer_json&&JSON.stringify(answer)===row.answer_json&&answer?.answers?.length===1&&selected?.questionIndex===0&&selected?.selected?.length===1&&selected.selected[0]===label&&!selected.custom&&!answer.note;
  },
  async ask(ctx,goal,rules,snapshot,related,requestSignal){
   signal.throwIfAborted();requestSignal.throwIfAborted();
   assertScopeOwnerRequest(ctx);revokeOtherScopes(ctx);scope=ctx;
   const {question}=requestScopeApproval(ctx,goal,rules,snapshot,related);
   if(!question)throw Error("Вопрос согласования не найден.");
   if(question.status==="open"){
    const wait=waitForAnswer(question.id,{signal:AbortSignal.any([signal,requestSignal])});
    const latest=questionById(question.id);
    if(latest?.status==="answered"&&latest.answer_json)deliverAnswer(question.id,JSON.parse(latest.answer_json));
    broadcastToUsers(roomAudience(ctx.chatId),liveInterruptEvent({chatId:ctx.chatId,userId:ctx.roleId,questionId:question.id,messageId:question.message_id!,payload:payloadOf(question)}));
    const answer=await wait;
    broadcastToUsers(roomAudience(ctx.chatId),liveResumeEvent({chatId:ctx.chatId,userId:ctx.roleId,questionId:question.id,outcome:answer?"answered":"expired"}));
    if(!answer)throw Error("Пакет ещё не подтверждён владельцем.");
   }
   signal.throwIfAborted();requestSignal.throwIfAborted();
   return approvedScopeFor(ctx);
  }
 });
 return {
  async execute(args:Record<string,unknown>,requestSignal:AbortSignal){
   signal.throwIfAborted();requestSignal.throwIfAborted();
   // Verify the originating owner message even when confirmation is disabled.
   assertScopeOwnerRequest({...binding,baseRevision:"remote-request"});
   const response=await verifier.execute(args,AbortSignal.any([signal,requestSignal]));
   if(response.status==="cancelled"&&scope)revokeScope(scope);
   return response;
  },
  dispose(){signal.removeEventListener("abort",onAbort);if(scope)revokeScope(scope);}
 };
}
