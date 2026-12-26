import type {ActiveTurnCeiling} from "../lib/activeTurnCeiling.js";
import {readRemoteThreadAttachment} from "./remoteThreadAttachments.js";
import {hygienicMessages} from "./contextHygiene.js";
import {chatPlanView} from "../lib/subtaskWorkPlan.js";
import {registerProviderSession} from "./providerDiagnostics.js";
import {createRemoteCompactionController,type RemoteCompactor} from "./remoteThreadCompaction.js";
import {safeReviewDiagnostic} from "./chatReviewDiagnostics.js";
import {remoteSkillResources} from "./remoteSkillResources.js";
import type {Api,AssistantMessageEvent,Context,Message,Model,ThinkingLevel} from "@earendil-works/pi-ai";
import type {ModelRuntime} from "@earendil-works/pi-coding-agent";
import db from "../db.js";
import {roleTurnSocketForWorkspace} from "../host/gateway.js";
import {ordinaryRoleThread} from "../lib/threadRoleAccess.js";
import {currentChatGeneration} from "./chatQueue.js";
import {createRemoteRoleTurnLeases} from "./remoteRoleTurnLease.js";
import {dispatchRemoteRoleTurn} from "./remoteRoleTurnDispatch.js";
import {createRemoteRoleModelRelay} from "./remoteRoleModelRelay.js";
import {remoteThreadTransport} from "./remoteThreadTransport.js";
import {remoteThreadPilotEnabled,remoteThreadState} from "./remoteThreadAccess.js";
import type {ThreadPlacement} from "./remoteThreadPlacement.js";
import {createRemoteServiceCatalog} from "./remoteServiceCatalog.js";
import {createRemoteScopeApprovalBridge} from "./remoteScopeApprovalBridge.js";
import {operationConfirmation} from "./operationConfirmation.js";
import {scopedAssistantServiceTools} from "./scopedAssistantServiceTools.js";
import {isScopedRoleResult} from "./scopedAssistantTask.js";
import {chatMcpOnDemand} from "./chatMcpOnDemand.js";
import {catalogAuthorize} from "./roleToolCatalog.js";
import {modeAllowsTool,MODE_SPEC,type ChatWorkMode} from "./chatWorkMode.js";
import type {Tool} from "./universalTaskflow.js";
import {capToolResult} from "./toolResultArtifact.js";
import {withBuiltinResultCap} from "./toolResultCap.js";
import {withBuiltinToolAudit} from "./builtinToolAudit.js";
import {withTurnBudget,turnBudgetLimit} from "./turnBudget.js";
import {bindChatModelRequestBudget} from "./chatModelRequests.js";
import {providerContextInput} from "./chatContextMeasurement.js";
import {recordToolAudit} from "./toolAuditStore.js";
import {remoteThreadLocalCatalog} from "./remoteThreadLocalCatalog.js";

export type RemoteThreadRuntimeInput={
 placement:ThreadPlacement;chatId:string;roleId:string;messageId:string;deliveryId:string;
 generation:number;runId:string;sessionId:string|null;prompt:string;systemPrompt:string;
 manualCompact?:boolean;compactor?:RemoteCompactor;mode?:ChatWorkMode;goal?:{tool:Tool;next(text:string):string|null};
 model:Model<Api>;runtime:Pick<ModelRuntime,"streamSimple">;thinking?:ThinkingLevel;
 signal:AbortSignal;activeCeiling?:ActiveTurnCeiling;onEvent:(event:Record<string,unknown>)=>void;onStep?:(name:string)=>void;
 onSession:(sessionId:string)=>void;
};

/** All role resources, permissions, model selection and provider credentials
 * remain on the VM. The selected Mac owns SDK execution and its local files.
 * No normal local runtime may be entered if this operation fails. */
export async function runRemoteAssistantTurn(input:RemoteThreadRuntimeInput){
 const {placement,chatId,roleId,messageId,deliveryId,generation,runId,model,signal}=input;
 const mode=input.mode??"work";
 const allowBash=mode!=="plan";
 if(!remoteThreadPilotEnabled()||placement.chatId!==chatId||!placement.workspaceRoot||!ordinaryRoleThread(chatId,roleId))
  throw Error("Удалённый тред Помощника недоступен.");
 const state=remoteThreadState();
 if(!state)throw Error("Хранилище удалённых тредов отсутствует.");
 const turn={deliveryId,chatId,roleId,machineId:placement.environmentId,generation};
 const receipt=state.receipt(turn);
 if(receipt){input.onSession(receipt.sessionId);return receipt;}
 const root=placement.workspaceRoot;
 const socket=roleTurnSocketForWorkspace(placement.environmentId,root);
 if(!socket)throw Error("Выбранный Mac недоступен. Запуск на ВМ не выполнен.");
 signal.throwIfAborted();
 const budget=bindChatModelRequestBudget({chatId,messageId,role:"secretary"});
 const request={chatId,roleId,requestId:messageId};
 const continuation=isScopedRoleResult(request);
 const readOnly=!!input.manualCompact||mode==="plan"||continuation||!db.prepare(`SELECT 1 FROM chat_messages m JOIN users u ON u.id=m.from_user_id
   WHERE m.chat_id=? AND m.id=? AND u.type='human' AND u.role='owner'`).get(chatId,messageId);
 const fields={actor:roleId,role:"secretary",mode,runId,chatId,messageId,model:model.id,continuation:readOnly} as const;
 const authorize=catalogAuthorize({role:"secretary",executionMode:"chat"});
 const external=chatMcpOnDemand({role:"secretary",mode,chatId,restricted:false,directOnly:true,remoteWorkspace:true},
  {authorize:name=>authorize(name)&&modeAllowsTool(mode,name)});
 const scope=readOnly?null:createRemoteScopeApprovalBridge({...request,machineId:placement.environmentId,root},signal);
 const makeCatalog=(id:string)=>createRemoteServiceCatalog(withBuiltinResultCap(
  withTurnBudget(withBuiltinToolAudit([...scopedAssistantServiceTools({...fields,sessionId:id}),...external.tools,...(authorize("taskflow_skills")?[remoteSkillResources("secretary")]:[]),...(input.goal?[input.goal.tool]:[])],
   {role:"secretary",model:model.provider+"/"+model.id,mode,runId,chatId,sessionId:id}),runId,mode),
  {role:"secretary",chatId,sessionId:id}));
 let sessionId=input.sessionId;
 let catalog=makeCatalog(sessionId??"remote-pending");
 const serviceDefs=[...catalog.services,{name:"taskflow_remote_attachment_internal",description:"Internal thread attachment read",parameters:{type:"object"},internal:true},{name:"taskflow_remote_compaction_internal",description:"Internal server context compaction",parameters:{type:"object"},internal:true},...(input.goal?[{name:"taskflow_remote_goal_internal",description:"Internal server goal continuation",parameters:{type:"object"},internal:true}]:[]),{name:"taskflow_remote_tool_result_internal",description:"Internal output artifact",parameters:{type:"object"},internal:true},...(scope?[{name:"taskflow_remote_scope_internal",description:"Internal server verification",parameters:{type:"object"},internal:true}]:[])];
 const systemPrompt=input.systemPrompt+"\n\nРежим: "+MODE_SPEC[mode].title+". "+MODE_SPEC[mode].responseFormat+" "+MODE_SPEC[mode].stopWhen+"\n\nРабочая среда: выбранный Mac. Абсолютный корень: "+root+
  ". Файловые операции и Bash исполняются на Mac. Вложения этого треда, которые лежат на ВМ, доступны тем же read по их точным путям; остальные пути ВМ не доступны. Инструкции роли, навыки, память, база знаний, вызовы ролей и отдельно подключаемые MCP обслуживает TaskFlow на ВМ. Не ищи серверные навыки в рабочей папке Mac: используй taskflow_skills / taskflow_use_skill; дополнительные текстовые материалы навыка читай через taskflow_skill_resource. Смена сетевого маршрута не переносит тред. "+
  (readOnly?"Это продолжение только для чтения.":"Код и конфигурацию изменяй одним согласованным пакетом taskflow_change_scope; завершай проверенным apply.");
 const modelTools=[...remoteThreadLocalCatalog(root,readOnly,allowBash),...catalog.services.map(s=>({name:s.name,description:s.description,parameters:s.parameters as any}))];
 const compaction=createRemoteCompactionController({chatId,roleId,model,runtime:input.runtime as ModelRuntime,systemPrompt,tools:modelTools,compactor:input.compactor,
  onApplied:()=>{if(sessionId&&currentChatGeneration(chatId,roleId)===generation)state.markCompacted(chatId,roleId,generation,sessionId);}});

 const allowedNames=new Set(modelTools.map(t=>t.name));
 const localNames=new Set(remoteThreadLocalCatalog(root,readOnly,allowBash).map(t=>t.name));
 const completedLocal=new Set<string>();
 let sessionReady=false;
 const live=()=>!signal.aborted&&currentChatGeneration(chatId,roleId)===generation&&roleTurnSocketForWorkspace(placement.environmentId,root)===socket;
 try{
  const target=remoteThreadTransport.target({machineId:placement.environmentId,socket,isStillReady:live,
   makeRelay:(ticket,source,active,relaySignal)=>createRemoteRoleModelRelay<Context,Record<string,unknown>>({
    chatId,messageId,role:"secretary",attemptId:ticket.attemptId,socket:source,signal:relaySignal,isActive:active,
    transform(messages){
     if(!sessionReady||!sessionId)throw Error("Сессия ещё не подтверждена.");
     // Authenticated host owns context messages, but never system tools,
     // endpoint, auth, provider options or another model's metadata.
     for(const m of messages as Message[]){
      if(m.role==="assistant"&&(!Array.isArray(m.content)||m.content.some(b=>b.type==="toolCall"&&(!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,100}$/.test(b.name)||b.name.startsWith("taskflow_remote_")))))
       throw Error("Контекст содержит неизвестный инструмент.");
      if(m.role==="toolResult"&&(!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,100}$/.test(m.toolName)||m.toolName.startsWith("taskflow_remote_")))throw Error("Контекст содержит результат неизвестного инструмента.");
     }
     const plan=chatPlanView(chatId,roleId);
     const turnFacts=plan?.items.length?"\n\nЧек-лист: "+JSON.stringify(plan):"";
     const projected=hygienicMessages(messages,{provider:model.provider}).messages as Message[];
     return {systemPrompt:systemPrompt+turnFacts,messages:projected,tools:modelTools};
    },
    async run({context,signal},emit){
     const stream=input.runtime.streamSimple(model,context,{signal,sessionId:sessionId!,reasoning:input.thinking});
     for await(const event of stream){
      if(event.type==="done"&&sessionId&&live()){
       const tokens=providerContextInput(event.message,model.provider,model.id);
       if(tokens!==null)try{state.measure({chatId,roleId,generation,sessionId,provider:model.provider,model:model.id,tokens,contextWindow:model.contextWindow,measuredAt:new Date().toISOString()});}catch{/* telemetry must not affect response */}
      }
      emit(event as unknown as Record<string,unknown>);
     }
    }
   }),
   onEvent:event=>{
    if(!live())throw Error("Тред остановлен.");
    if(event.type==="session_ready"){
     if(sessionReady||typeof event.sessionId!=="string"||!event.sessionId||event.sessionId.length>160||
       (sessionId&&sessionId!==event.sessionId))throw Error("Некорректная сессия Mac.");
     sessionId=event.sessionId;sessionReady=true;
     registerProviderSession(sessionId,{role:"secretary",chat_id:chatId,message_id:messageId,run_id:runId,origin:"chat"},allowedNames);
     catalog=makeCatalog(sessionId);input.onSession(sessionId);return;
    }
    if(!sessionReady)throw Error("Событие до подтверждения сессии.");
    if(event.type==="text_delta"||event.type==="thinking_delta"){
     if(typeof event.delta!=="string")throw Error("Некорректный поток.");
     input.onEvent({type:"message_update",assistantMessageEvent:{type:event.type,delta:event.delta}});return;
    }
    if(event.type==="tool_execution_start"){
     if(typeof event.toolName!=="string"||!allowedNames.has(event.toolName)||typeof event.toolCallId!=="string")throw Error("Неизвестный инструмент.");
     input.onStep?.(event.toolName);input.onEvent(event);
    }else if(event.type==="tool_execution_end"){
     if(typeof event.toolCallId==="string"&&typeof event.toolName==="string"&&localNames.has(event.toolName)&&!completedLocal.has(event.toolCallId)){
      completedLocal.add(event.toolCallId);
      try{recordToolAudit({role:"secretary",model:model.provider+"/"+model.id,mode,runId,chatId,action:"invoke",tool:event.toolName,operation:event.toolName,
       outcome:event.isError?"error":"ok",errorCode:event.isError?"REMOTE_TOOL_FAILED":null,errorMessage:event.isError?"Локальный инструмент удалённой среды не завершён":null,
       durationMs:typeof event.durationMs==="number"?Math.max(0,event.durationMs):0});}catch{/* audit only */}
     }
     input.onEvent(event);
    }
   },
   executeTool:(name,args,requestSignal)=>{const work=()=>budget(async()=>{
    if(!sessionReady||!live())throw Error("Удалённая сессия остановлена.");
    if(name==="taskflow_remote_attachment_internal"){
     if(!sessionId)throw Error("Сессия ещё не подтверждена.");
     return readRemoteThreadAttachment({chatId,sessionId,args,signal:requestSignal});
    }
    if(name==="taskflow_remote_compaction_internal"){
     if(!sessionId)throw Error("Сессия ещё не подтверждена.");
     return compaction.execute(sessionId,args,requestSignal);
    }
    if(name==="taskflow_remote_goal_internal"){
     if(!input.goal||typeof args.text!=="string")throw Error("Нет активной цели.");
     return {nextPrompt:input.goal.next(args.text)};
    }
    if(name==="taskflow_remote_tool_result_internal"){
     if(!["read","grep","write","edit","bash","taskflow_change_scope"].includes(String(args.name))||!args.output||typeof args.output!=="object")throw Error("Некорректный результат локального инструмента.");
     const output=capToolResult(args.output,{maxChars:4000,tool:String(args.name),scope:{role:"secretary",chatId,sessionId:sessionId!}});
     return output;
    }
    if(name==="taskflow_remote_scope_internal"){
     if(!scope)throw Error("Правки не разрешены.");
     return scope.execute(args,requestSignal);
    }
    return catalog.execute(name,args,requestSignal);
   });return input.activeCeiling?input.activeCeiling.runRemoteTool(work):work();}
  });
  const maxToolCalls=turnBudgetLimit(mode);
  let failureDetail:string|undefined;
  const result=await dispatchRemoteRoleTurn({turn,payload:{
   workspaceRoot:root,sessionId:input.sessionId,prompt:input.prompt,systemPrompt,readOnly,
   confirmOperations:operationConfirmation(chatId),...(maxToolCalls===null?{}:{maxToolCalls}),allowBash,compactOnly:!!input.manualCompact,compaction:compaction.params,services:serviceDefs,
   model:{id:model.id,name:model.name,provider:model.provider,api:model.api,reasoning:model.reasoning,imageInput:model.input.includes("image"),contextWindow:model.contextWindow,maxTokens:model.maxTokens}
  },signal},{leases:createRemoteRoleTurnLeases(db,currentChatGeneration),resolveTarget:()=>target,onFailure:error=>{failureDetail=safeReviewDiagnostic(error instanceof Error?error.message:String(error));},
   persistFinal(ticket,final){
    if(!sessionReady||final.sessionId!==sessionId)throw Error("Итог из другой сессии.");
    state.saveReceipt(ticket,final);
   }});
  if(result.state!=="completed")throw Object.assign(Error("Удалённый ход не завершён: "+result.state+(failureDetail?": "+failureDetail:"")+". На ВМ не запускался."),{code:result.state==="stopped"?"CHAT_RUN_CANCELLED":"REMOTE_TURN_UNCERTAIN"});
  return result.final;
 }finally{scope?.dispose();await external.close();}
}
