import {createHash} from "node:crypto";
import {promises as fs} from "node:fs";
import os from "node:os";
import path from "node:path";
import {createAgentSession,DefaultResourceLoader,SettingsManager,SessionManager,type ModelRuntime} from "@earendil-works/pi-coding-agent";
import type {Api,Message,Model} from "@earendil-works/pi-ai";
import {compactSessionSafely,configuredSummaryModel,COMPACTION_SETTINGS,DEFAULT_COMPACTION_LIMITS} from "./compactionFallback.js";
import {validateCompaction} from "./compactionTransaction.js";
import {configuredContextBudget,tokenThresholdEnabled} from "./tokenCompaction.js";
import {decideCompaction,EMPTY_COMPACTION_STATE,recordCompaction,type CompactionState} from "./compactionPolicy.js";
import {DEFAULT_RESERVE_TOOL_CALL_TOKENS} from "./contextBudget.js";
import {estimateTokens} from "./tokenEstimate.js";
import {providerContextInput} from "./chatContextMeasurement.js";
import {appendEssence} from "./essenceJournal.js";

type Phase="before"|"after"|"manual";
type CompactCandidate={messages:Message[];summary:string};
type CompactInput={messages:Message[];runtime:ModelRuntime;model:Model<Api>;sessionId:string;signal:AbortSignal};
export type RemoteCompactor=(input:CompactInput)=>Promise<CompactCandidate|null>;
const digest=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
export const MAX_REMOTE_PROJECTION_BYTES=600*1024;
const states=new Map<string,CompactionState>();
function remember(key:string,state:CompactionState){states.delete(key);states.set(key,state);if(states.size>500)states.delete(states.keys().next().value!);}
const serializedBytes=(v:unknown)=>Buffer.byteLength(JSON.stringify(v));
const roles=new Set(["user","assistant","toolResult"]);
const validMessages=(v:unknown):v is Message[]=>Array.isArray(v)&&v.length<=2048&&v.every(m=>m&&typeof m==="object"&&roles.has(m.role))&&serializedBytes(v)<=3*1024*1024;

/** Check the actual projected tool pairs before transferring a summary.
 * The SDK compaction validator also checks its own SessionManager branch. */
export function validRemoteProjection(messages:Message[]):boolean{
 const outstanding=new Set<string>();
 for(const m of messages){
  if(m.role==="user"&&outstanding.size)return false;
  if(m.role==="assistant"){
   if(outstanding.size)return false;
   if(!Array.isArray(m.content))return false;
   for(const block of m.content)if(block.type==="toolCall"){
    if(!block.id||outstanding.has(block.id))return false;outstanding.add(block.id);
   }
  }
  if(m.role==="toolResult"&&!outstanding.delete(m.toolCallId))return false;
 }
 return outstanding.size===0;
}

/** Use the very same SDK + TaskFlow compaction implementation in a
 * temporary in-memory session manager, not a second role or work session.
 * The original history and final applied projection still belong to Mac. */
export const compactRemoteViaSdk:RemoteCompactor=async input=>{
 const {messages,runtime,model,sessionId,signal}=input;
 const cwd=await fs.mkdtemp(path.join(os.tmpdir(),"tf-remote-compact-"));
 let session:Awaited<ReturnType<typeof createAgentSession>>["session"]|undefined;
 try{
  signal.throwIfAborted();
  const manager=SessionManager.inMemory(cwd,{id:sessionId});
  for(const message of messages)manager.appendMessage(message);
  const settings=SettingsManager.inMemory({compaction:{...COMPACTION_SETTINGS,enabled:false}});
  const loader=new DefaultResourceLoader({cwd,agentDir:cwd,settingsManager:settings,noExtensions:true,noThemes:true,noSkills:true,noPromptTemplates:true,noContextFiles:true,systemPrompt:"Сжатие контекста TaskFlow."});
  await loader.reload();
  ({session}=await createAgentSession({cwd,agentDir:cwd,model,modelRuntime:runtime,sessionManager:manager,settingsManager:settings,resourceLoader:loader,tools:[],noTools:"all"}));
  signal.throwIfAborted();
  const abort=()=>void session?.abort();
  signal.addEventListener("abort",abort,{once:true});
  try{
   const result=await compactSessionSafely(session,{label:"remote "+sessionId,provider:model.provider,modelRef:configuredSummaryModel()||undefined});
   signal.throwIfAborted();
   if(result.mode==="skipped")return null;
   const entry=[...manager.getBranch()].reverse().find(e=>e.type==="compaction");
   if(!entry||entry.type!=="compaction")return null;
   if(!validateCompaction(session,{summary:entry.summary,firstKeptEntryId:entry.firstKeptEntryId}).ok)return null;
   const projected=(await session.agent.convertToLlm(manager.buildSessionContext().messages)).filter(m=>roles.has(m.role));
   if(!validMessages(projected)||!validRemoteProjection(projected)||serializedBytes(projected)>=serializedBytes(messages)||
     serializedBytes(projected)>MAX_REMOTE_PROJECTION_BYTES)return null;
   return {messages:projected,summary:entry.summary};
  }finally{signal.removeEventListener("abort",abort);}
 }finally{
  try{session?.dispose();}finally{await fs.rm(cwd,{recursive:true,force:true});}
 }
};

export function remoteCompactionParameters(systemPrompt:string,tools:unknown[],model:Model<Api>){
 const systemTokens=estimateTokens(systemPrompt),toolsTokens=estimateTokens(JSON.stringify(tools));
 const budget=configuredContextBudget({systemTokens,toolsTokens,windowTokens:model.contextWindow,tokens:null});
 return {tokenMode:tokenThresholdEnabled(),messageLimit:DEFAULT_COMPACTION_LIMITS.maxContextMessages,highTokens:budget.highTokens,safeInputTokens:budget.safeInputTokens,lowTokens:budget.lowTokens};
}

function contextTokens(messages:Message[],model:Model<Api>,systemPrompt:string,tools:unknown[]){
 const last=[...messages].reverse().find(m=>m.role==="assistant");
 const exact=providerContextInput(last,model.provider,model.id);
 const estimated=estimateTokens(JSON.stringify(messages))+estimateTokens(systemPrompt)+estimateTokens(JSON.stringify(tools));
 return Math.max(exact??0,estimated);
}

/** Candidate/ack is transactional across the wire: a generated summary is
 * not marked as applied or remembered until the Mac has saved the archive
 * and atomically replaced the working projection. */
export function createRemoteCompactionController(input:{chatId:string;roleId:string;model:Model<Api>;runtime:ModelRuntime;systemPrompt:string;tools:unknown[];compactor?:RemoteCompactor;onApplied:()=>void}){
 const params=remoteCompactionParameters(input.systemPrompt,input.tools,input.model);
 let pending:{id:string;sessionId:string;source:string;candidate:string;summary:string;revision:number;tokensBefore:number;tokensAfter:number;reason:string}|undefined;
 let attempted=new Set<string>();
 async function execute(sessionId:string,args:Record<string,unknown>,signal:AbortSignal){
  signal.throwIfAborted();
  const key=sessionId+":"+input.roleId;
  if(args.phase==="ack"){
   if(!pending||pending.sessionId!==sessionId||args.id!==pending.id||args.source!==pending.source||args.candidate!==pending.candidate)throw Error("Подтверждена другая ревизия сжатия.");
   const p=pending;pending=undefined;
   remember(key,recordCompaction(states.get(key)??EMPTY_COMPACTION_STATE,{ok:true,tokensAfter:p.tokensAfter,now:Date.now(),revision:p.revision}));
   try{appendEssence({chatId:input.chatId,roleId:"secretary",sessionId,source:"compaction",reason:p.reason,summary:p.summary,messagesCovered:p.revision,tokensBefore:p.tokensBefore,tokensAfter:p.tokensAfter});}catch{/* summary already preserved on host */}
   input.onApplied();
   return {status:"applied"};
  }
  const phase=args.phase as Phase;
  if(!["before","after","manual"].includes(phase)||!validMessages(args.messages)||!validRemoteProjection(args.messages))throw Error("Неверная история для сжатия.");
  const messages=args.messages;
  const source=digest(messages),tokens=contextTokens(messages,input.model,input.systemPrompt,input.tools);
  if(pending)throw Error("Предыдущая проекция ещё не подтверждена хостом.");
  const current=states.get(key)??EMPTY_COMPACTION_STATE;
  const decision=decideCompaction({tokens,windowTokens:input.model.contextWindow,highTokens:params.highTokens,lowTokens:params.lowTokens,safeInputTokens:params.safeInputTokens,messages:messages.length,messageLimit:params.messageLimit,forecastTokens:DEFAULT_RESERVE_TOOL_CALL_TOKENS,state:{...current,revision:messages.length},now:Date.now()});
  const emergency=serializedBytes(messages)>MAX_REMOTE_PROJECTION_BYTES||args.transportPressure===true||params.tokenMode&&decision.action==="emergency";
  const ordinary=params.tokenMode?decision.action==="compact":messages.length>params.messageLimit;
  if(phase==="before"&&ordinary&&!emergency&&params.tokenMode)return {status:"deferred"};
  if(phase!=="manual"&&!emergency&&!ordinary)return {status:"skipped"};
  if(attempted.has(source))return {status:"skipped",reason:"same revision"};
  attempted.add(source);
  const reason=phase==="manual"?"manual":emergency?"emergency_budget":params.tokenMode?decision.reason:"message_limit";
  const candidate=await (input.compactor??compactRemoteViaSdk)({messages,runtime:input.runtime,model:input.model,sessionId,signal}).catch(()=>null);
  signal.throwIfAborted();
  if(!candidate||!validMessages(candidate.messages)||!validRemoteProjection(candidate.messages)||
    serializedBytes(candidate.messages)>=serializedBytes(messages)||serializedBytes(candidate.messages)>MAX_REMOTE_PROJECTION_BYTES){
   remember(key,recordCompaction(current,{ok:false,tokensAfter:tokens,now:Date.now(),revision:messages.length}));
   return {status:"skipped",reason:"Сжатие не прошло проверку; исходная история сохранена."};
  }
  const candidateHash=digest(candidate.messages),id=digest([sessionId,source,candidateHash]);
  pending={id,sessionId,source,candidate:candidateHash,summary:candidate.summary,revision:messages.length,tokensBefore:tokens,tokensAfter:contextTokens(candidate.messages,input.model,input.systemPrompt,input.tools),reason};
  return {status:"verified",id,source,candidate:candidateHash,messages:candidate.messages};
 }
 return {params,execute};
}
