import type {IntegrationActionAdapter} from "./integrationActionExecution.js";
import type {ActionBinding,ActionFields} from "./integrationActionStore.js";
import type {IntegrationBridge} from "../runtime/integrationActionBridge.js";
export function createGmailDraftAdapter(bridge:IntegrationBridge):IntegrationActionAdapter {
 const fingerprints=new Map<string,string>();
 const call=async(binding:ActionBinding,operation:string,signal:AbortSignal,fields?:ActionFields)=>{
  const r=await bridge(binding.ownerId,{operation,accountId:binding.accountId,resourceId:binding.resourceId,
   ...(fields?{fields}:{}),...(operation==='read'?{}:{expectedFingerprint:fingerprints.get(binding.id)})},signal);
  if(!r||r.error)throw Error("gmail_failed");return r;
 };
 const snapshot=(r:any)=>{if(!r.fields||typeof r.fingerprint!=="string")throw Error("invalid_snapshot");return {fields:r.fields,fingerprint:r.fingerprint};};
 return {
  validate(fields){
   if(!fields||typeof fields!=="object"||Array.isArray(fields)||!['to','cc','bcc','subject'].every(k=>typeof fields[k]==="string")||Object.keys(fields).some(k=>!['to','cc','bcc','subject','body','html'].includes(k))||Object.values(fields).some(v=>typeof v!=="string"||v.length>50_000))throw Error("invalid_fields");
   return {...fields};
  },
  async read(binding,signal){const r=snapshot(await call(binding,"read",signal));fingerprints.set(binding.id,r.fingerprint);return r;},
  async save(binding,fields,signal){return snapshot(await call(binding,"save",signal,fields));},
  async send(binding,signal){const r=await call(binding,"send",signal);if(!r.receipt?.messageId)throw Error("invalid_receipt");return r.receipt;},
 };
}
