import {describe,it,expect,vi} from "vitest";
import {promises as fs} from "node:fs";
import path from "node:path";
import os from "node:os";
import {ModelRuntime} from "@earendil-works/pi-coding-agent";
import {createAssistantMessageEventStream,type Api,type AssistantMessage,type Model,type Provider} from "@earendil-works/pi-ai";
import {buildApp} from "../src/index.js";
import db from "../src/db.js";
import {ensureRoleHome} from "../src/runtime/roleHome.js";
import {issueMachineKey} from "../src/host/machines.js";
import {roleTurnSocketForWorkspace,revokeHostMachine} from "../src/host/gateway.js";
import {UPLOAD_DIR} from "../src/routes/attachments.js";
import {getChatSessionId} from "../src/runtime/chatSession.js";
import {resetModelRuntime} from "../src/runtime/PiRuntimeAdapter.js";
import {HostClient} from "../../host/src/client.js";
import {defaultConfig} from "../../host/src/config.js";
import {createLog} from "../../host/src/log.js";
import {createRemoteThreadWorker} from "../../host/src/remoteThreadWorker.js";
import {createRemoteSdkRunner} from "../../host/src/remoteSdkSession.js";
vi.mock("../src/runtime/essenceBatch.js",async importOriginal=>({...await importOriginal<typeof import("../src/runtime/essenceBatch.js")>(),maybeDistillEssence:vi.fn(async()=>{})}));

describe("remote Assistant actual ordinary delivery queue",()=>{
 it("takes a real owner message through PiRuntimeAdapter to the registered host; one canonical answer",async()=>{
  const temp=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),"tf-remote-queue-")));
  const physicalReady=process.env.TF_REMOTE_PHYSICAL_READY;
  const root=physicalReady?process.env.TF_REMOTE_PHYSICAL_ROOT!:path.join(temp,"project");if(!physicalReady){await fs.mkdir(root);await fs.writeFile(path.join(root,"probe.md"),"LIVE_REMOTE_FILE");}
  const home=ensureRoleHome("secretary");await fs.writeFile(path.join(home.dir,"ROLE.md"),"ROLE_CANON_FIXTURE\n");
  const runtime=await ModelRuntime.create({allowModelNetwork:false,refreshOnCreate:false});
  const model={id:"remote-live-fixture",provider:"fixture-remote-live",api:"openai-completions",name:"Live fixture",baseUrl:"https://invalid.invalid",input:["text"],reasoning:false,contextWindow:64000,maxTokens:4000,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}} as Model<Api>;
  const usage={input:100,output:15,cacheRead:0,cacheWrite:0,totalTokens:115,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
  let calls=0,phase:"base"|"hold"|"resume"|"offline"="base",attachmentPath="",unattachedPath="";
  const stream=(_model:any,context:any,options?:any)=>{
   calls++;const s=createAssistantMessageEventStream();expect(JSON.stringify(context)).toContain("ROLE_CANON_FIXTURE");
   let content:any[],stopReason:AssistantMessage["stopReason"];
   if(phase==="hold"){
    const partial={role:"assistant",api:model.api,provider:model.provider,model:model.id,content:[],stopReason:"stop",timestamp:Date.now(),usage} as AssistantMessage;
    s.push({type:"start",partial});
    const abort=()=>{s.push({type:"error",reason:"aborted",error:{...partial,stopReason:"aborted",errorMessage:"stopped"}});s.end();};
    options?.signal?.addEventListener("abort",abort,{once:true});if(options?.signal?.aborted)abort();
    return s;
   }
   if(phase==="resume"){expect(JSON.stringify(context)).toContain("REMOTE LIVE VERIFIED");content=[{type:"text",text:"REMOTE AFTER STOP"}];stopReason="stop";}
   else if(calls===1){expect(JSON.stringify(context)).toContain(root);expect(JSON.stringify(context)).toContain(attachmentPath);
    content=[{type:"toolCall",id:"real-read",name:"read",arguments:{path:"probe.md",limit:2}},{type:"toolCall",id:"attachment-read",name:"read",arguments:{path:attachmentPath,limit:1}},{type:"toolCall",id:"unattached-read",name:"read",arguments:{path:unattachedPath,limit:1}}];stopReason="toolUse";}
   else{expect(JSON.stringify(context)).toContain("LIVE_REMOTE_FILE");if(physicalReady)expect(JSON.stringify(context)).toContain("platform=darwin");expect(JSON.stringify(context)).toContain("ATTACHED_FIXTURE");expect(JSON.stringify(context)).not.toContain("UNATTACHED_PRIVATE_FIXTURE");expect(JSON.stringify(context)).toContain("не является вложением");content=[{type:"text",text:"REMOTE LIVE VERIFIED"}];stopReason="stop";}
   const answer={role:"assistant",api:model.api,provider:model.provider,model:model.id,content,stopReason,timestamp:Date.now(),usage} as AssistantMessage;
   s.push({type:"start",partial:answer});s.push({type:"done",message:answer,reason:stopReason as "stop"|"toolUse"});s.end();return s;
  };
  const provider:Provider={id:model.provider,name:"Offline fixture",auth:{apiKey:{resolve:async()=>({auth:{apiKey:"fixture-only"}})}},getModels:()=>[model],stream:stream as any,streamSimple:stream};
  runtime.registerNativeProvider(provider);
  const spy=vi.spyOn(ModelRuntime,"create").mockResolvedValue(runtime);
  process.env.TASKFLOW_REMOTE_ASSISTANT_ENABLED="1";process.env.TASKFLOW_KICK_IN_TESTS="1";
  resetModelRuntime();
  const app=await buildApp();let client:HostClient|undefined;let machineId:string|undefined;
  try{
   await app.listen({port:0,host:"127.0.0.1"});const addr=app.server.address() as {port:number};
   const {machine,token}=issueMachineKey({name:"fixture-queue-role-host",allowedRoots:[root],platform:"darwin"});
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
   const email="remote-live-owner@fixture.test",password="test-password-123";
   const register=await app.inject({method:"POST",url:"/api/auth/register",payload:{name:"Owner",email,password}});expect(register.statusCode).toBe(200);
   db.prepare("UPDATE users SET role='owner' WHERE email=?").run(email);
   const role=(db.prepare("SELECT id FROM users WHERE role_key='secretary' AND role='agent' AND type='ai' AND COALESCE(archived,0)=0").get() as {id:string}).id;
   db.prepare("UPDATE jev_settings SET chat_intent_enabled=0 WHERE id=1").run();
   const login=await app.inject({method:"POST",url:"/api/auth/login",payload:{email,password}});
   const headers={authorization:"Bearer "+login.json().token};
   const created=await app.inject({method:"POST",url:"/api/threads",headers,payload:{member_ids:[role],title:"Live fixture"}});
   const chatId=created.json().chat.id;
   const selected=await app.inject({method:"PUT",url:"/api/threads/"+chatId+"/remote-placement",headers,payload:{environment_id:machine.id,workspace_root:root}});
   expect(selected.statusCode).toBe(200);
   const upload=async(name:string,text:string)=>{
    const uploaded=await app.inject({method:"POST",url:"/api/threads/attachments?name="+name,headers:{...headers,"content-type":"application/octet-stream"},payload:Buffer.from(text)});
    expect(uploaded.statusCode).toBeLessThan(300);
    const id=uploaded.json().attachment.id;
    const row=db.prepare("SELECT stored_name FROM attachments WHERE id=?").get(id) as {stored_name:string};
    return {id,path:path.join(UPLOAD_DIR,row.stored_name)};
   };
   const attached=await upload("probe.txt","ATTACHED_FIXTURE\n");
   const unrelated=await upload("private.txt","UNATTACHED_PRIVATE_FIXTURE\n");
   attachmentPath=attached.path;unattachedPath=unrelated.path;
   const sent=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/messages",headers,payload:{text:"прочитай probe.md и вложение",attachment_ids:[attached.id],work_mode:"work",model:model.provider+"/"+model.id}});
   expect(sent.statusCode).toBeLessThan(300);const messageId=sent.json().message.id;
   await vi.waitFor(()=>{
    const answers=db.prepare("SELECT text FROM chat_messages WHERE chat_id=? AND from_user_id=? AND reply_to_message_id=?").all(chatId,role,messageId) as {text:string}[];
    expect(answers.length).toBe(1);expect(answers[0]!.text).toContain("REMOTE LIVE VERIFIED");
   },{timeout:10000,interval:100});
   expect(calls).toBe(2);expect(getChatSessionId(chatId,role)).toBeTruthy();
   const receipt=db.prepare("SELECT chat_id,role_id,machine_id,session_id FROM remote_thread_receipts WHERE chat_id=?").get(chatId) as any;
   expect(receipt.machine_id).toBe(machine.id);expect(receipt.session_id).toBe(getChatSessionId(chatId,role));
   const session=getChatSessionId(chatId,role);
   phase="hold";
   const held=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/messages",headers,payload:{text:"проверка остановки",work_mode:"work",model:model.provider+"/"+model.id}});
   expect(held.statusCode).toBeLessThan(300);
   await vi.waitFor(()=>expect(calls).toBe(3),{timeout:10000});
   const stop=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/stop",headers,payload:{role_id:role}});
   expect(stop.statusCode).toBe(200);expect(stop.json().stopped).toBeGreaterThan(0);
   expect(getChatSessionId(chatId,role)).toBe(session);
   phase="resume";
   const resumed=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/messages",headers,payload:{text:"продолжай",work_mode:"work",model:model.provider+"/"+model.id}});
   expect(resumed.statusCode).toBeLessThan(300);
   await vi.waitFor(()=>{
    const row=db.prepare("SELECT text FROM chat_messages WHERE chat_id=? AND from_user_id=? AND reply_to_message_id=?").get(chatId,role,resumed.json().message.id) as {text:string}|undefined;
    expect(row?.text).toContain("REMOTE AFTER STOP");
   },{timeout:10000});
   expect(calls).toBe(4);expect(getChatSessionId(chatId,role)).toBe(session);
   if(client){await client.stop();client=undefined;}else revokeHostMachine(machine.id,"fixture offline");phase="offline";
   const offline=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/messages",headers,payload:{text:"проверь офлайн исполнителя",work_mode:"work",model:model.provider+"/"+model.id}});
   expect(offline.statusCode).toBeLessThan(300);
   await vi.waitFor(()=>{
    const row=db.prepare("SELECT status FROM chat_message_queue WHERE chat_id=? AND message_id=? AND role_id=?").get(chatId,offline.json().message.id,role) as {status:string}|undefined;
    expect(["failed","done"]).toContain(row?.status);
   },{timeout:10000});
   expect(calls).toBe(4);

  }finally{delete process.env.TASKFLOW_KICK_IN_TESTS;delete process.env.TASKFLOW_REMOTE_ASSISTANT_ENABLED;await client?.stop();if(physicalReady&&machineId)roleTurnSocketForWorkspace(machineId,root)?.close?.();await app.close();resetModelRuntime();spy.mockRestore();await runtime.dispose();await fs.rm(temp,{recursive:true,force:true});}
 },60000);
});
