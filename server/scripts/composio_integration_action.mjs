// Private owner-action bridge. Never registered as a role tool or arbitrary proxy.
import {Composio} from '@composio/core';
import {composioClientConfig} from './composio_mcp.mjs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
export function mime(raw,fields){
 const r=spawnSync('python3',[fileURLToPath(new URL('./gmail_action_mime.py',import.meta.url))],{input:JSON.stringify({raw,...(fields===undefined?{}:{fields})}),encoding:'utf8',timeout:5000,maxBuffer:16_000_000});
 if(r.status!==0)throw Error('unsupported_mime');return JSON.parse(r.stdout);
}
export async function manageIntegrationAction(c,userId,input,signal){
 if(!['read','save','send','account'].includes(input.operation)||typeof input.accountId!=='string')throw Error('invalid_action');
 const accounts=await c.connectedAccounts.list({userIds:[userId],toolkitSlugs:['gmail'],limit:50},{signal});
 if(!accounts.items.some(a=>a.id===input.accountId&&a.status==='ACTIVE'))throw Error('account_unavailable');
 if(input.operation==='account')return {active:true};
 if(typeof input.resourceId!=='string'||input.resourceId.length>200||!input.resourceId.length)throw Error('invalid_resource');
 const endpoint='https://gmail.googleapis.com/gmail/v1/users/me/drafts/'+encodeURIComponent(input.resourceId);
 const proxy=async(method,url,body)=>{
  const r=await c.tools.proxyExecute({connectedAccountId:input.accountId,endpoint:url,method,...(body===undefined?{parameters:[{in:'query',name:'format',value:'raw'}]}:{body})},{signal});
  if(r.status<200||r.status>=300)throw Error('gmail_failed');return r.data;
 };
 const current=await proxy('GET',endpoint);if(current.id!==input.resourceId||!current.message?.raw)throw Error('invalid_draft');
 const before=mime(current.message.raw);
 if(input.operation==='read')return before;
 if(!input.expectedFingerprint||input.expectedFingerprint!==before.fingerprint)throw Error('external_conflict');
 if(before.readonly)throw Error('unsupported_mime');
 if(input.operation==='send'){
  if(!before.fields.to?.trim()&&!before.fields.cc?.trim()&&!before.fields.bcc?.trim())throw Error('missing_recipient');
  const sent=await proxy('POST','https://gmail.googleapis.com/gmail/v1/users/me/drafts/send',{id:input.resourceId});
  if(typeof sent.id!=='string')throw Error('invalid_receipt');return {receipt:{messageId:sent.id,threadId:sent.threadId??null}};
 }
 const edited=mime(current.message.raw,input.fields);
 const saved=await proxy('PUT',endpoint,{id:input.resourceId,message:{raw:edited.raw,threadId:current.message.threadId}});
 if(saved.id!==input.resourceId)throw Error('invalid_draft');
 const confirmed=await proxy('GET',endpoint);if(confirmed.id!==input.resourceId||confirmed.message?.threadId!==current.message.threadId)throw Error('draft_binding_changed');
 const after=mime(confirmed.message.raw);
 if(after.fingerprint!==edited.fingerprint)throw Error('save_verification_failed');
 return after;
}
async function main(){
 let raw='';for await(const chunk of process.stdin){raw+=chunk;if(raw.length>500_000)throw Error('input_too_large');}
 const config=await composioClientConfig();const c=new Composio(config);
 const value=await manageIntegrationAction(c,process.env.TASKFLOW_COMPOSIO_USER_ID,JSON.parse(raw),AbortSignal.timeout(27_000));
 process.stdout.write(JSON.stringify(value));
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().then(()=>process.exit(0)).catch(()=>{process.stdout.write(JSON.stringify({error:'integration_action_failed'}));process.exit(1);});
