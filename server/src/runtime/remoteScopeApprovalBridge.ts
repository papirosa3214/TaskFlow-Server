import {operationConfirmation} from "./operationConfirmation.js";
import {approvedScopeFor,assertScopeOwnerRequest,requestScopeApproval,revokeOtherScopes,revokeScope} from "./changeScopeApprovalStore.js";
import {judgeChangeScope} from "./changeScopeArbiter.js";
import {questionById,payloadOf} from "../lib/chatQuestions.js";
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
