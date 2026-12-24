// Private role-turn frames; the WebSocket identity, never an id in a frame,
// authenticates the environment. Both host and server use this same contract.
export const REMOTE_THREAD_WIRE_VERSION=1;
export const REMOTE_THREAD_FRAME_BYTES=768*1024;
// The scope verifier receives three bounded text snapshots (base/stage/live).
const REMOTE_SCOPE_FRAME_BYTES=4*1024*1024;
type JsonObject=Record<string,unknown>;
export type ThreadTicket={attemptId:string;deliveryId:string;chatId:string;roleId:string;machineId:string;generation:number};
export type ThreadService={name:string;description:string;parameters:JsonObject;internal?:boolean};
export type ThreadLaunch={ticket:ThreadTicket;workspaceRoot:string;sessionId:string|null;prompt:string;model:JsonObject;systemPrompt:string;readOnly:boolean;services?:ThreadService[];confirmOperations?:boolean;maxToolCalls?:number;allowBash?:boolean;compactOnly?:boolean;compaction?:{tokenMode:boolean;messageLimit:number;highTokens:number;safeInputTokens:number;lowTokens:number}};
export type RemoteThreadFrame=
 | {type:"thread_start";attemptId:string;launch:ThreadLaunch}
 | {type:"thread_prepared"|"thread_run"|"thread_cancel";attemptId:string}
 | {type:"thread_event"|"thread_model_event";attemptId:string;sequence:number;event:JsonObject}
 | {type:"thread_model_request";attemptId:string;sequence:number;messages:JsonObject[]}
 | {type:"thread_model_end";attemptId:string;sequence:number;state:"complete"|"invalid"|"stopped"|"budget"|"provider_failed"}
 | {type:"thread_tool_request";attemptId:string;sequence:number;name:string;args:JsonObject}
 | {type:"thread_tool_result";attemptId:string;sequence:number;result:JsonObject}
 | {type:"thread_tool_error";attemptId:string;sequence:number;reason:string}
 | {type:"thread_final";attemptId:string;text:string;sessionId:string|null}
 | {type:"thread_failed";attemptId:string;reason:string};

const object=(value:unknown):value is JsonObject=>!!value&&typeof value==="object"&&!Array.isArray(value);
const id=(value:unknown):value is string=>typeof value==="string"&&value.length>0&&value.length<=160&& !/[\u0000-\u001f\u007f]/u.test(value);
const seq=(value:unknown):value is number=>Number.isSafeInteger(value)&&Number(value)>0;
const bounded=(value:unknown,max:number):value is string=>typeof value==="string"&&value.length<=max;
const exact=(value:JsonObject,keys:string[])=>Object.keys(value).sort().join(",")===[...keys].sort().join(",");
const modelKeys=new Set(["id","name","provider","api","reasoning","contextWindow","maxTokens","imageInput"]);
function safeModel(value:unknown):value is JsonObject{
 return object(value)&&Object.entries(value).every(([key,v])=>modelKeys.has(key)&&
  ((key==="reasoning"||key==="imageInput")?typeof v==="boolean":key==="contextWindow"||key==="maxTokens"?typeof v==="number"&&Number.isFinite(v):bounded(v,256)));
}
function serviceName(value:unknown):value is string{
 return typeof value==="string"&&/^[a-z][a-z0-9_]{0,80}$/.test(value);
}
function serviceList(value:unknown):value is ThreadService[]{
 return Array.isArray(value)&&value.length<=50&&
 value.every(s=>object(s)&&exact(s,["name","description","parameters",...(s.internal!==undefined?["internal"]:[])])&&(s.internal===undefined||typeof s.internal==="boolean")&&serviceName(s.name)&&
  !["read","grep","write","edit","bash"].includes(s.name)&&bounded(s.description,8000)&&object(s.parameters))&&
 new Set(value.map(s=>s.name)).size===value.length;
}
function validCompaction(value:unknown){
 return object(value)&&exact(value,["tokenMode","messageLimit","highTokens","safeInputTokens","lowTokens"])&&typeof value.tokenMode==="boolean"&&
  [value.messageLimit,value.highTokens,value.safeInputTokens,value.lowTokens].every(v=>Number.isSafeInteger(v)&&Number(v)>=0)&&Number(value.messageLimit)>0;
}
function launch(value:unknown,attemptId:string):value is ThreadLaunch{
 if(!object(value)||!exact(value,["ticket","workspaceRoot","sessionId","prompt","model","systemPrompt","readOnly",...(value.services!==undefined?["services"]:[]),...(value.confirmOperations!==undefined?["confirmOperations"]:[]),...(value.maxToolCalls!==undefined?["maxToolCalls"]:[]),...(value.allowBash!==undefined?["allowBash"]:[]),...(value.compactOnly!==undefined?["compactOnly"]:[]),...(value.compaction!==undefined?["compaction"]:[])]))return false;
 const t=value.ticket;
 return object(t)&&exact(t,["attemptId","deliveryId","chatId","roleId","machineId","generation"])&&
  t.attemptId===attemptId&&[t.deliveryId,t.chatId,t.roleId,t.machineId].every(id)&&
  Number.isSafeInteger(t.generation)&&Number(t.generation)>=0&&
  bounded(value.workspaceRoot,4096)&&value.workspaceRoot.startsWith("/")&&value.workspaceRoot!=="/"&&
  !/[\u0000-\u001f\u007f]/u.test(value.workspaceRoot)&&
  (value.sessionId===null||id(value.sessionId))&&bounded(value.prompt,256*1024)&&
  bounded(value.systemPrompt,256*1024)&&safeModel(value.model)&&typeof value.readOnly==="boolean"&&(value.services===undefined||serviceList(value.services))&&(value.confirmOperations===undefined||typeof value.confirmOperations==="boolean")&&(value.maxToolCalls===undefined||Number.isSafeInteger(value.maxToolCalls)&&Number(value.maxToolCalls)>0&&Number(value.maxToolCalls)<=10000)&&(value.allowBash===undefined||typeof value.allowBash==="boolean")&&(value.compactOnly===undefined||typeof value.compactOnly==="boolean")&&(value.compaction===undefined||validCompaction(value.compaction));
}

export function parseRemoteThreadFrame(raw:unknown):RemoteThreadFrame|null{
 let v:unknown=raw;
 if(Buffer.isBuffer(raw)||typeof raw==="string"){
  if(Buffer.byteLength(raw as string|Buffer)>REMOTE_SCOPE_FRAME_BYTES)return null;
  try{v=JSON.parse(String(raw));}catch{return null;}
 }
 if(!object(v)||typeof v.type!=="string"||!id(v.attemptId))return null;
 try{const max=v.type==="thread_tool_request"&&["taskflow_remote_scope_internal","taskflow_remote_compaction_internal"].includes(String(v.name))?REMOTE_SCOPE_FRAME_BYTES:REMOTE_THREAD_FRAME_BYTES;if(Buffer.byteLength(JSON.stringify(v))>max)return null;}catch{return null;}
 const base=["type","attemptId"];
 switch(v.type){
  case "thread_start":if(exact(v,[...base,"launch"])&&launch(v.launch,v.attemptId))return v as RemoteThreadFrame;break;
  case "thread_prepared":case "thread_run":case "thread_cancel":
   if(exact(v,base))return v as RemoteThreadFrame;break;
  case "thread_event":case "thread_model_event":
   if(exact(v,[...base,"sequence","event"])&&seq(v.sequence)&&object(v.event))return v as RemoteThreadFrame;break;
  case "thread_model_request":
   if(exact(v,[...base,"sequence","messages"])&&seq(v.sequence)&&Array.isArray(v.messages)&&v.messages.length>0&&v.messages.length<=512&&
    v.messages.every(m=>object(m)&&["user","assistant","toolResult"].includes(String(m.role))))return v as RemoteThreadFrame;break;
  case "thread_model_end":
   if(exact(v,[...base,"sequence","state"])&&seq(v.sequence)&&["complete","invalid","stopped","budget","provider_failed"].includes(String(v.state)))return v as RemoteThreadFrame;break;
  case "thread_tool_request":
   if(exact(v,[...base,"sequence","name","args"])&&seq(v.sequence)&&serviceName(v.name)&&object(v.args))return v as RemoteThreadFrame;break;
  case "thread_tool_result":
   if(exact(v,[...base,"sequence","result"])&&seq(v.sequence)&&object(v.result))return v as RemoteThreadFrame;break;
  case "thread_tool_error":
   if(exact(v,[...base,"sequence","reason"])&&seq(v.sequence)&&bounded(v.reason,1000))return v as RemoteThreadFrame;break;
  case "thread_final":
   if(exact(v,[...base,"text","sessionId"])&&bounded(v.text,512*1024)&&(v.sessionId===null||id(v.sessionId)))return v as RemoteThreadFrame;break;
  case "thread_failed":if(exact(v,[...base,"reason"])&&bounded(v.reason,1000))return v as RemoteThreadFrame;break;
 }
 return null;
}
