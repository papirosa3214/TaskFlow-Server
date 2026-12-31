/** Exact non-secret identity of a delegated T3 thread. The text of a tool
 * result is intentionally clipped/redacted and must never serve as a URL. */
export type T3ActionLink={
 hostId:string;threadId:string;runId?:string;providerInstanceId:string;model:string;
 delegationId:string;status:string;hostLabel?:string;title?:string;
 parentChatId?:string;childThreadId?:string;
};
const t3Tools=new Set(["taskflow_delegate","taskflow_delegate_steer","taskflow_call_role","taskflow_t3_delegate","taskflow_t3_delegation_status"]);
export const isT3ActionTool=(name:unknown):boolean=>typeof name==="string"&&t3Tools.has(name);
const stringField=(value:unknown,max=512):value is string=>typeof value==="string"&&!!value.trim()&&value.length<=max&&!/[\x00-\x1f\x7f]/.test(value);
export function t3ActionLink(value:unknown):T3ActionLink|undefined{
 if(!value||typeof value!=="object"||Array.isArray(value))return;
 const data=value as Record<string,unknown>;
 if(!stringField(data.hostId)||typeof data.threadId!=="string"||!/^taskflow:thread:[0-9a-f]{64}$/.test(data.threadId)||
  typeof data.delegationId!=="string"||!/^t3:[0-9a-f]{64}$/.test(data.delegationId)||
  !stringField(data.providerInstanceId)||!stringField(data.model)||!stringField(data.status,40))return;
 if(data.parentChatId!==undefined&&!stringField(data.parentChatId))return;
 if(data.childThreadId!==undefined&&data.childThreadId!==data.threadId)return;
 return {hostId:data.hostId,threadId:data.threadId,delegationId:data.delegationId,providerInstanceId:data.providerInstanceId,model:data.model,status:data.status,
  ...(stringField(data.runId,4096)?{runId:data.runId}:{}),
  ...(stringField(data.parentChatId)?{parentChatId:data.parentChatId}:{}),
  ...(data.childThreadId===data.threadId?{childThreadId:data.threadId}:{}),
  ...(stringField(data.hostLabel)?{hostLabel:data.hostLabel}:{}),
  ...(stringField(data.title)?{title:data.title}:{}),
 };
}
