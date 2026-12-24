import {describe,it,expect,vi} from "vitest";
vi.mock("../src/runtime/PiRuntimeAdapter.js",async importOriginal=>{
 const original=await importOriginal<typeof import("../src/runtime/PiRuntimeAdapter.js")>();
 return {...original,startChatRun:vi.fn(async()=>{throw Object.assign(Error("Fixture queue worker disabled"),{code:"CHAT_RUN_CANCELLED"});})};
});
vi.mock("../src/runtime/essenceBatch.js",async importOriginal=>({...await importOriginal<typeof import("../src/runtime/essenceBatch.js")>(),maybeDistillEssence:vi.fn(async()=>{})}));
import {Type} from "typebox";
import {readChatContext} from "../src/runtime/chatContextUsage.js";
import type {RemoteThreadRuntimeInput} from "../src/runtime/remoteThreadRuntime.js";
import {promises as fs} from "node:fs";
import path from "node:path";
import os from "node:os";
import {createAssistantMessageEventStream,type Api,type AssistantMessage,type Model,type Provider} from "@earendil-works/pi-ai";
import {ModelRuntime} from "@earendil-works/pi-coding-agent";
import {compactRemoteViaSdk} from "../src/runtime/remoteThreadCompaction.js";
import {buildApp} from "../src/index.js";
import db from "../src/db.js";
import {issueMachineKey} from "../src/host/machines.js";
import {roleTurnSocketForWorkspace} from "../src/host/gateway.js";
import {remoteThreadState} from "../src/runtime/remoteThreadAccess.js";
import {runRemoteAssistantTurn} from "../src/runtime/remoteThreadRuntime.js";
import {withChatModelRequestScope} from "../src/runtime/chatModelRequests.js";
import {currentChatGeneration} from "../src/runtime/chatQueue.js";
import {getChatSessionId,upsertChatSession} from "../src/runtime/chatSession.js";
import {listRoleSkills} from "../src/runtime/instructionResources.js";
import {HostClient} from "../../host/src/client.js";
import {defaultConfig} from "../../host/src/config.js";
import {createLog} from "../../host/src/log.js";
import {createRemoteThreadWorker} from "../../host/src/remoteThreadWorker.js";
import {createRemoteSdkRunner} from "../../host/src/remoteSdkSession.js";

describe("ordinary Assistant remote runner",()=>{
 it("selects owner draft, resumes Mac SDK and returns actual server skill without a provider request",async()=>{
  const temp=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"tf-runtime-remote-")));
  const physicalReady=process.env.TF_REMOTE_PHYSICAL_READY;
  const root=physicalReady?process.env.TF_REMOTE_PHYSICAL_ROOT!:path.join(temp,"project");
  if(!physicalReady){await fs.mkdir(root);await fs.writeFile(path.join(root,"probe.md"),"MAC_ONLY_PROBE");await fs.writeFile(path.join(root,"server.ts"),"OLD_CODE\n");}
  const old=process.env.TASKFLOW_REMOTE_ASSISTANT_ENABLED;process.env.TASKFLOW_REMOTE_ASSISTANT_ENABLED="1";
  const app=await buildApp();let client:HostClient|undefined;let machineId:string|undefined;let summaryRuntime:ModelRuntime|undefined;
  try{
   await app.listen({port:0,host:"127.0.0.1"});
   const addr=app.server.address() as {port:number};
   const {machine,token}=issueMachineKey({name:"fixture-remote-runtime",allowedRoots:[root],platform:"darwin"});
   machineId=machine.id;
   if(physicalReady){
    await fs.writeFile(physicalReady,JSON.stringify({port:addr.port,token,machineId,root}),{mode:0o600,flag:"wx"});
    for(let i=0;i<200&&!roleTurnSocketForWorkspace(machine.id,root);i++)await new Promise(resolve=>setTimeout(resolve,150));
    expect(roleTurnSocketForWorkspace(machine.id,root)).not.toBeNull();
   }else{
    const runner=createRemoteSdkRunner(path.join(temp,"sessions"));
    client=new HostClient({config:{...defaultConfig(),gatewayUrl:"ws://127.0.0.1:"+addr.port+"/host-ws",machineId:machine.id,roots:[root],worktreesBase:path.join(temp,"worktrees")},key:token,log:createLog("fixture",{level:"error",sink:()=>{}}),platform:"darwin",
     threadWorkerFactory:binding=>createRemoteThreadWorker({...binding,journalDir:path.join(temp,"journal"),run:runner,allowChanges:true})});
    client.start();await client.whenReady();
   }
   const email="remote-owner@fixture.test",password="test-password-123";
   const register=await app.inject({method:"POST",url:"/api/auth/register",payload:{name:"Owner",email,password}});
   expect(register.statusCode).toBeLessThan(300);
   db.prepare("UPDATE users SET role='owner' WHERE email=?").run(email);
   const owner=(db.prepare("SELECT id FROM users WHERE email=?").get(email) as {id:string}).id;
   const role=(db.prepare("SELECT id FROM users WHERE role_key='secretary' AND role='agent' AND type='ai' AND COALESCE(archived,0)=0").get() as {id:string}).id;
   const login=await app.inject({method:"POST",url:"/api/auth/login",payload:{email,password}});
   const headers={authorization:"Bearer "+login.json().token};
   const created=await app.inject({method:"POST",url:"/api/threads",headers,payload:{member_ids:[role],title:"Fixture"}});
   expect(created.statusCode).toBeLessThan(300);
   const chatId=created.json().chat.id;
   const url="/api/threads/"+chatId+"/remote-placement";
   const selected=await app.inject({method:"PUT",url,headers,payload:{environment_id:machine.id,workspace_root:root}});
   expect(selected.statusCode).toBe(200);
   const view=(await app.inject({url,headers})).json();
   expect(view.draft.environmentId).toBe(machine.id);expect(view.placement).toBeNull();
   const workspace=(await app.inject({url:"/api/threads/"+chatId+"/workspace",headers})).json();
   expect(workspace.environment_id).toBe(machine.id);expect(workspace.selected).toBe(root);expect(workspace.environment_locked).toBe(false);

   const state=remoteThreadState()!;
   // The test setup keeps background model workers disabled; the real
   // HTTP first-send still commits the selected environment and message.
   const sent=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/messages",headers,payload:{text:"прочитай файл и навык",work_mode:"work"}});
   expect(sent.statusCode).toBeLessThan(300);
   const messageId=sent.json().message.id;
   const placement=state.placement(chatId)!;
   expect(placement.firstMessageId).toBe(messageId);
   expect(state.getDraft(chatId)).toBeNull();
   const locked=(await app.inject({url:"/api/threads/"+chatId+"/workspace",headers})).json();
   expect(locked.environment_locked).toBe(true);
   const listing=(await app.inject({url:"/api/threads/"+chatId+"/files",headers})).json();
   expect(listing.root).toBe(root);expect(listing.entries.map((entry:any)=>entry.name)).toContain("probe.md");

   expect((await app.inject({method:"PUT",url,headers,payload:{environment_id:null}})).statusCode).toBe(409);
   const skill=(await listRoleSkills("secretary"))[0];
   expect(skill).toBeDefined();
   const model={id:"offline-fixture",provider:"fixture",api:"openai-completions",name:"Fixture",baseUrl:"https://invalid.invalid",input:["text"],reasoning:false,contextWindow:32000,maxTokens:1000,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}} as Model<Api>;
   const usage={input:10,output:1,cacheRead:5,cacheWrite:0,totalTokens:16,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
   let calls=0,sessionId:string|null=null;let phase:"base"|"inflate"|"afterCompact"|"fresh"="base";
   const compactSummary="Цель удалённого треда: сохранить связное состояние и контекст. Согласовали безопасную правку и выполнили её на Mac. Следующий шаг: проверить продолжение после сжатия. Сохранены принятые решения и недавние сообщения.";
   const runtime={streamSimple(_model:any,context:any){
    calls++;const stream=createAssistantMessageEventStream();
    expect(context.systemPrompt).toContain("SERVER_ROLE_CANON");
    const names=context.tools.map((t:any)=>t.name);
    if(calls===8){expect(names).toEqual(expect.arrayContaining(["read","grep","taskflow_skills","taskflow_recall"]));expect(names).not.toContain("write");expect(names).not.toContain("edit");expect(names).not.toContain("bash");}
    else expect(names).toEqual(expect.arrayContaining(["read","grep","write","edit","bash","taskflow_skills","taskflow_use_skill","taskflow_recall","taskflow_remember","taskflow_kb_search","taskflow_integrations"]));
    let content:any[],stopReason:AssistantMessage["stopReason"];
    if(phase==="inflate"){content=[{type:"text",text:"LONG RESPONSE "+calls+" "+("fixture observation and decision "+calls+" ").repeat(400)}];stopReason="stop";}
    else if(phase==="afterCompact"){expect(JSON.stringify(context.messages)).toContain("Цель удалённого треда");expect(JSON.stringify(context.messages)).toContain("LONG RESPONSE");content=[{type:"text",text:"same session after compaction"}];stopReason="stop";}
    else if(phase==="fresh"){expect(JSON.stringify(context.messages)).not.toContain("серверный навык");expect(JSON.stringify(context.messages)).not.toContain("LONG RESPONSE");content=[{type:"text",text:"fresh after deletion"}];stopReason="stop";}
    else if(calls===1){content=[{type:"toolCall",id:"read",name:"read",arguments:{path:"probe.md",limit:2}}];stopReason="toolUse";}
    else if(calls===2){expect(JSON.stringify(context.messages)).toContain("MAC_ONLY_PROBE");if(physicalReady)expect(JSON.stringify(context.messages)).toContain("platform=darwin");content=[{type:"toolCall",id:"skill",name:"taskflow_skills",arguments:{name:skill.name}}];stopReason="toolUse";}
    else if(calls===3){expect(JSON.stringify(context.messages)).toContain(skill.name);expect(JSON.stringify(context.messages)).toContain("instructions");content=[{type:"text",text:"server skill + host file read"}];stopReason="stop";}
    else if(calls===4){expect(JSON.stringify(context.messages)).toContain("server skill + host file read");content=[{type:"toolCall",id:"propose",name:"taskflow_change_scope",arguments:{action:"propose",goal:"Update fixture",files:[{path:"server.ts",type:"modify",ranges:[{start:1,end:1}]}]}}];stopReason="toolUse";}
    else if(calls===5){expect(JSON.stringify(context.messages)).toContain("approved");content=[{type:"toolCall",id:"edit",name:"edit",arguments:{path:"server.ts",edits:[{oldText:"OLD_CODE",newText:"APPROVED_CODE"}]}}];stopReason="toolUse";}
    else if(calls===6){content=[{type:"toolCall",id:"apply",name:"taskflow_change_scope",arguments:{action:"apply"}}];stopReason="toolUse";}
    else if(calls===7){expect(JSON.stringify(context.messages)).toContain("applied");content=[{type:"text",text:"same session"}];stopReason="stop";}
    else if(calls===8){content=[{type:"text",text:"plan only"}];stopReason="stop";}
    else if(calls===9){expect(names).toContain("taskflow_goal_report");content=[{type:"toolCall",id:"goal-report",name:"taskflow_goal_report",arguments:{status:"progress"}}];stopReason="toolUse";}
    else if(calls===10){expect(JSON.stringify(context.messages)).toContain("GOAL_RECORDED");content=[{type:"text",text:"goal intermediate"}];stopReason="stop";}
    else if(calls===11){expect(JSON.stringify(context.messages)).toContain("NEXT GOAL STEP");content=[{type:"text",text:"goal complete"}];stopReason="stop";}
    else{expect(JSON.stringify(context.messages)).not.toContain("server skill + host file read");content=[{type:"text",text:"fresh after deletion"}];stopReason="stop";}
    const answer={role:"assistant",api:model.api,provider:model.provider,model:model.id,content,stopReason,timestamp:Date.now(),usage} as AssistantMessage;
    stream.push({type:"start",partial:answer});stream.push({type:"done",message:answer,reason:stopReason as "stop"|"toolUse"});stream.end();return stream;
   }};
   let generation=currentChatGeneration(chatId,role);
   const invoke=(id:string,deliveryId:string,options:Pick<RemoteThreadRuntimeInput,"mode"|"goal"|"manualCompact"|"compactor">={})=>withChatModelRequestScope({chatId,messageId:id,role:"secretary"},()=>runRemoteAssistantTurn({
    placement,chatId,roleId:role,messageId:id,deliveryId,generation,runId:deliveryId,sessionId,prompt:"read "+id,systemPrompt:"SERVER_ROLE_CANON",model,runtime,signal:AbortSignal.timeout(10000),onEvent:()=>{},onSession:id=>{sessionId=id;upsertChatSession(chatId,role,id,generation);},...options
   }));
   const first=await invoke(messageId,"remote-delivery-1");
   expect(first.text).toBe("server skill + host file read");expect(calls).toBe(3);
   const repeated=await invoke(messageId,"remote-delivery-1");
   expect(repeated).toEqual(first);expect(calls).toBe(3);
   const secondSent=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/messages",headers,payload:{text:"продолжи работу",work_mode:"work"}});
   expect(secondSent.statusCode).toBeLessThan(300);
   const secondId=secondSent.json().message.id;
   const readOriginal=async()=>{
    if(!physicalReady)return fs.readFile(path.join(root,"server.ts"),"utf8");
    const file=await app.inject({url:"/api/files/text?chat_id="+encodeURIComponent(chatId)+"&path=server.ts",headers});
    expect(file.statusCode).toBe(200);return file.json().text;
   };
   const pending=invoke(secondId,"remote-delivery-2");
   let questionId:string|undefined;
   for(let i=0;i<100&&!questionId;i++){
    await new Promise(resolve=>setTimeout(resolve,30));
    try{questionId=(db.prepare("SELECT question_id FROM assistant_change_scopes WHERE chat_id=? AND request_id=? AND revoked_at IS NULL").get(chatId,secondId) as {question_id:string}|undefined)?.question_id;}catch{/* table lazy */}
   }
   expect(questionId).toBeTruthy();
   expect(await readOriginal()).toBe("OLD_CODE\n");
   const answered=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/questions/"+questionId+"/answer",headers,payload:{answers:[{questionIndex:0,selected:["Разрешить пакет"]}]}});
   expect(answered.statusCode).toBe(200);expect(answered.json().resumed).toBe(true);
   const second=await pending;expect(second.text).toBe("same session");expect(second.sessionId).toBe(first.sessionId);expect(calls).toBe(7);
   expect(await readOriginal()).toBe("APPROVED_CODE\n");
   expect(readChatContext(chatId,role).tokens).toBe(15);
   const planSent=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/messages",headers,payload:{text:"составь план",work_mode:"plan"}});
   expect(planSent.statusCode).toBeLessThan(300);
   const plan=await invoke(planSent.json().message.id,"remote-plan",{mode:"plan"});
   expect(plan.text).toBe("plan only");expect(plan.sessionId).toBe(first.sessionId);
   const goalMessage=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/messages",headers,payload:{text:"продолжи тест цели",work_mode:"work"}});
   expect(goalMessage.statusCode).toBeLessThan(300);
   let goalRounds=0;
   const goal=await invoke(goalMessage.json().message.id,"remote-goal",{mode:"goal",goal:{
    tool:{name:"taskflow_goal_report",description:"Fixture report",parameters:Type.Object({status:Type.String()}),async execute(){return {content:[{type:"text",text:"GOAL_RECORDED"}]};}},
    next:text=>{goalRounds++;return text==="goal intermediate"?"NEXT GOAL STEP":null;}
   }});
   expect(goal.text).toBe("goal complete");expect(goalRounds).toBe(2);expect(goal.sessionId).toBe(first.sessionId);expect(calls).toBe(11);
   // Real SDK compaction runs against a native synthetic provider on the VM.
   // The Mac keeps its original journal and accepts the acknowledged projection.
   summaryRuntime=await ModelRuntime.create({allowModelNetwork:false,refreshOnCreate:false});
   let summaryCalls=0;
   const summaryStream=()=>{
    summaryCalls++;
    const s=createAssistantMessageEventStream();
    const m={role:"assistant",api:model.api,provider:model.provider,model:model.id,content:[{type:"text",text:compactSummary}],stopReason:"stop",timestamp:Date.now(),usage} as AssistantMessage;
    s.push({type:"start",partial:m});s.push({type:"done",message:m,reason:"stop"});s.end();return s;
   };
   const summaryProvider:Provider={id:model.provider,name:"Offline fixture",auth:{apiKey:{resolve:async()=>({auth:{apiKey:"fixture-only"}})}},getModels:()=>[model],stream:summaryStream as any,streamSimple:summaryStream};
   summaryRuntime.registerNativeProvider(summaryProvider);
   const compactor:NonNullable<RemoteThreadRuntimeInput["compactor"]>=input=>compactRemoteViaSdk({...input,runtime:summaryRuntime!});
   phase="inflate";
   for(let i=0;i<9;i++){
    const msg=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/messages",headers,payload:{text:"длинный тест "+i,work_mode:"work"}});
    expect(msg.statusCode).toBeLessThan(300);
    await invoke(msg.json().message.id,"remote-inflate-"+i,{compactor});
   }
   const beforeCompact=calls;
   const compacted=await invoke("manual-compact","remote-manual-compact",{manualCompact:true,compactor});
   expect(compacted.sessionId).toBe(first.sessionId);expect(summaryCalls).toBeGreaterThan(0);expect(calls).toBe(beforeCompact);
   expect(readChatContext(chatId,role).status).toBe("after_compaction");
   phase="afterCompact";
   const afterCompact=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/messages",headers,payload:{text:"продолжи после сжатия",work_mode:"work"}});
   const resumedCompact=await invoke(afterCompact.json().message.id,"remote-after-compact",{compactor});
   expect(resumedCompact.text).toBe("same session after compaction");expect(resumedCompact.sessionId).toBe(first.sessionId);

   const branch=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/branch",headers,payload:{message_id:messageId}});
   expect(branch.statusCode).toBe(409);
   const removed=await app.inject({method:"DELETE",url:"/api/threads/"+chatId+"/messages?ids="+encodeURIComponent(messageId),headers});
   expect(removed.statusCode).toBe(200);expect(removed.json().remote_context_reset).toBe(true);
   expect(getChatSessionId(chatId,role)).toBeNull();
   expect(state.placement(chatId)?.environmentId).toBe(machine.id);
   expect(currentChatGeneration(chatId,role)).toBeGreaterThan(generation);
   generation=currentChatGeneration(chatId,role);sessionId=null;phase="fresh";
   const afterDeletion=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/messages",headers,payload:{text:"дальше",work_mode:"work"}});
   expect(afterDeletion.statusCode).toBeLessThan(300);
   const fresh=await invoke(afterDeletion.json().message.id,"remote-fresh");
   expect(fresh.text).toBe("fresh after deletion");expect(fresh.sessionId).not.toBe(first.sessionId);


  }finally{await summaryRuntime?.dispose();await client?.stop();if(physicalReady&&machineId)roleTurnSocketForWorkspace(machineId,root)?.close?.();await app.close();await fs.rm(temp,{recursive:true,force:true});if(old===undefined)delete process.env.TASKFLOW_REMOTE_ASSISTANT_ENABLED;else process.env.TASKFLOW_REMOTE_ASSISTANT_ENABLED=old;}
 },60000);
});
