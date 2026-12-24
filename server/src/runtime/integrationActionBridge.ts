import {spawn} from "node:child_process";
import {composioCommand} from "./composioPolicy.js";
import path from "node:path";
export type IntegrationBridge = (ownerId:string,input:Record<string,unknown>,signal:AbortSignal)=>Promise<any>;
export const integrationActionBridge:IntegrationBridge=(ownerId,input,signal)=>{
 const command=composioCommand({role:"integrations",ownerId,enabled:true,toolkits:["gmail"]},"work","integration-action");
 const args=[...command.args];args[args.length-1]=path.join(process.cwd(),"scripts/composio_integration_action.mjs");
 return new Promise((resolve,reject)=>{
  if(signal.aborted){reject(Error("action_deadline"));return;}
  const child=spawn(command.command,args,{env:{...process.env,...command.env},stdio:["pipe","pipe","ignore"]});
  let output="",settled=false;
  const finish=(error?:Error,value?:unknown)=>{if(settled)return;settled=true;clearTimeout(timer);signal.removeEventListener("abort",abort);if(error){child.kill();reject(error);}else resolve(value);};
  const abort=()=>finish(Error("action_deadline"));const timer=setTimeout(abort,28_000);signal.addEventListener("abort",abort,{once:true});
  child.on("error",()=>finish(Error("bridge_unavailable")));child.stdin.on("error",()=>finish(Error("bridge_unavailable")));
  child.stdout.on("data",chunk=>{output+=chunk;if(output.length>2_000_000)finish(Error("provider_response_too_large"));});
  child.on("close",()=>{try{const result=JSON.parse(output);if(result.error)finish(Error("integration_action_failed"));else finish(undefined,result);}catch{finish(Error("integration_action_failed"));}});
  child.stdin.end(JSON.stringify(input));
 });
};
