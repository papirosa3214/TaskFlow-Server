import {describe,it,expect} from "vitest";
import {promises as fs} from "node:fs";
import path from "node:path";
import os from "node:os";
import Database from "better-sqlite3";
import {buildApp} from "../src/index.js";
import {issueMachineKey} from "../src/host/machines.js";
import {roleTurnSocketForWorkspace} from "../src/host/gateway.js";
import {remoteThreadTransport} from "../src/runtime/remoteThreadTransport.js";
import {dispatchRemoteRoleTurn} from "../src/runtime/remoteRoleTurnDispatch.js";
import {createRemoteRoleTurnLeases,REMOTE_ROLE_TURN_SCHEMA} from "../src/runtime/remoteRoleTurnLease.js";
import {createRemoteRoleModelRelay} from "../src/runtime/remoteRoleModelRelay.js";
import {withChatModelRequestScope} from "../src/runtime/chatModelRequests.js";
import {HostClient} from "../../host/src/client.js";
import {defaultConfig} from "../../host/src/config.js";
import {createLog} from "../../host/src/log.js";
import {createRemoteThreadWorker} from "../../host/src/remoteThreadWorker.js";
import {createRemoteSdkRunner} from "../../host/src/remoteSdkSession.js";
import {createRemoteScopeVerifier} from "../src/runtime/remoteScopeVerifier.js";
import {createScopeProposal,type ApprovedScope} from "../src/runtime/changeScopePolicy.js";

describe("registered host gateway with opt-in SDK thread runner",()=>{
 it("selects the authenticated capability and executes a real SDK tool in the assigned directory",async()=>{
  const temp=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"tf-gateway-thread-")));
  const root=path.join(temp,"project");await fs.mkdir(root);await fs.writeFile(path.join(root,"probe.ts"),"GATEWAY_SDK_FILE");
  const db=new Database(":memory:");db.exec(REMOTE_ROLE_TURN_SCHEMA);const leases=createRemoteRoleTurnLeases(db,()=>1);
  const app=await buildApp();let client:HostClient|undefined;
  try{
   await app.listen({port:0,host:"127.0.0.1"});
   const address=app.server.address() as {port:number};
   const {machine,token}=issueMachineKey({name:"fixture-remote-sdk",allowedRoots:[root],platform:"darwin"});
   const runner=createRemoteSdkRunner(path.join(temp,"sessions"));
   // Linux CI emulates the Darwin capability here; the separate hardware pilot
   // uses the same runner on the physical Mac with a real control file.
   client=new HostClient({config:{...defaultConfig(),gatewayUrl:"ws://127.0.0.1:"+address.port+"/host-ws",machineId:machine.id,roots:[root],worktreesBase:path.join(temp,"worktrees")},key:token,log:createLog("fixture",{level:"error",sink:()=>{}}),platform:"darwin",
    threadWorkerFactory:binding=>createRemoteThreadWorker({...binding,journalDir:path.join(temp,"journal"),run:runner,allowChanges:true})});
   client.start();await client.whenReady();
   const socket=roleTurnSocketForWorkspace(machine.id,root);expect(socket).not.toBeNull();
   const model={id:"offline-fixture",provider:"fixture",api:"openai-completions",name:"Fixture",contextWindow:32000,maxTokens:1000};
   const usage={input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
   let calls=0,files=0,servicesCalled=0,asked=0,grant:ApprovedScope|undefined;
   const scope=createRemoteScopeVerifier({chatId:"chat",roleId:"u-secretary",requestId:"message",machineId:machine.id,root},{
    confirmed:()=>true,async ask(ctx,goal,rules,snapshot,related){asked++;grant={proposal:createScopeProposal(ctx,goal,rules,snapshot,related),questionId:"fixture-owner-grant",approvedAt:Date.now()};return grant;},
    grant:()=>{if(!grant)throw Error("No grant");return grant;},judge:async()=>null});
   const services=[{name:"taskflow_fixture_lookup",description:"Fixture",parameters:{type:"object",properties:{query:{type:"string"}},required:["query"],additionalProperties:false}},{name:"taskflow_remote_scope_internal",description:"Internal authenticated scope evidence",parameters:{type:"object"},internal:true}];
   const output=await withChatModelRequestScope({chatId:"chat",messageId:"message",role:"secretary"},()=>{
    const target=remoteThreadTransport.target({machineId:machine.id,socket:socket!,executeTool:async(name,args,signal)=>{
      if(name==="taskflow_remote_scope_internal"){
       expect(await fs.readFile(path.join(root,"probe.ts"),"utf8")).toBe("GATEWAY_SDK_FILE");
       return scope.execute(args,signal);
      }
      expect(name).toBe("taskflow_fixture_lookup");expect(args).toEqual({query:"memory"});servicesCalled++;return {content:[{type:"text",text:"VM_SERVICE_RESULT"}],details:{}};},isStillReady:()=>roleTurnSocketForWorkspace(machine.id,root)===socket,onEvent:()=>{},
     makeRelay:(ticket,s,isActive,signal)=>createRemoteRoleModelRelay({chatId:"chat",messageId:"message",role:"secretary",attemptId:ticket.attemptId,socket:s,isActive,signal,
      transform:messages=>messages,async run({context},send){calls++;let m:any;
       if(calls===1)m={role:"assistant",api:model.api,provider:model.provider,model:model.id,content:[{type:"toolCall",id:"read-id",name:"read",arguments:{path:"probe.ts",limit:1}}],stopReason:"toolUse",timestamp:Date.now(),usage};
       else if(calls===2){expect(JSON.stringify(context)).toContain("GATEWAY_SDK_FILE");files++;m={role:"assistant",api:model.api,provider:model.provider,model:model.id,content:[{type:"toolCall",id:"service-id",name:"taskflow_fixture_lookup",arguments:{query:"memory"}}],stopReason:"toolUse",timestamp:Date.now(),usage};}
       else if(calls===3){expect(JSON.stringify(context)).toContain("VM_SERVICE_RESULT");
        m={role:"assistant",api:model.api,provider:model.provider,model:model.id,content:[{type:"toolCall",id:"propose",name:"taskflow_change_scope",arguments:{action:"propose",goal:"update fixture",files:[{path:"probe.ts",type:"modify",ranges:[{start:1,end:1}]}]}}],stopReason:"toolUse",timestamp:Date.now(),usage};}
       else if(calls===4){expect(JSON.stringify(context)).toContain("approved");
        m={role:"assistant",api:model.api,provider:model.provider,model:model.id,content:[{type:"toolCall",id:"edit",name:"edit",arguments:{path:"probe.ts",edits:[{oldText:"GATEWAY_SDK_FILE",newText:"GATEWAY_APPROVED_CHANGE"}]}}],stopReason:"toolUse",timestamp:Date.now(),usage};}
       else if(calls===5){
        expect(await fs.readFile(path.join(root,"probe.ts"),"utf8")).toBe("GATEWAY_SDK_FILE");
        m={role:"assistant",api:model.api,provider:model.provider,model:model.id,content:[{type:"toolCall",id:"search-stage",name:"grep",arguments:{pattern:"GATEWAY_APPROVED_CHANGE",path:"probe.ts"}}],stopReason:"toolUse",timestamp:Date.now(),usage};}
       else if(calls===6){
        expect(JSON.stringify(context.at(-1))).toContain("GATEWAY_APPROVED_CHANGE");
        expect(JSON.stringify(context.at(-1))).toContain("probe.ts:1");
        expect(await fs.readFile(path.join(root,"probe.ts"),"utf8")).toBe("GATEWAY_SDK_FILE");
        m={role:"assistant",api:model.api,provider:model.provider,model:model.id,content:[{type:"toolCall",id:"apply",name:"taskflow_change_scope",arguments:{action:"apply"}}],stopReason:"toolUse",timestamp:Date.now(),usage};}
       else{expect(JSON.stringify(context)).toContain("applied");m={role:"assistant",api:model.api,provider:model.provider,model:model.id,content:[{type:"text",text:"confirmed"}],stopReason:"stop",timestamp:Date.now(),usage};}
       send({type:"start",partial:m});send({type:"done",message:m,reason:m.stopReason});
      }})});
    return dispatchRemoteRoleTurn({turn:{deliveryId:"delivery",chatId:"chat",roleId:"u-secretary",machineId:machine.id,generation:1},payload:{workspaceRoot:root,sessionId:null,prompt:"read",model,systemPrompt:"fixture",readOnly:false,confirmOperations:true,services},signal:AbortSignal.timeout(6000)},
     {leases,resolveTarget:()=>target,persistFinal:()=>{}});
   });
   // Only numeric/enum fixture diagnostics: CI never prints model or tool content.
   if(output.state!=="completed") console.info("TF_GATEWAY_DIAGNOSTIC state="+output.state+" calls="+calls+" files="+files+" services="+servicesCalled+" asked="+asked);
   expect(output.state).toBe("completed");expect(calls).toBe(7);expect(files).toBe(1);expect(servicesCalled).toBe(1);expect(asked).toBe(1);expect(await fs.readFile(path.join(root,"probe.ts"),"utf8")).toBe("GATEWAY_APPROVED_CHANGE");
  }finally{await client?.stop();await app.close();db.close();await fs.rm(temp,{recursive:true,force:true});}
 });
});
