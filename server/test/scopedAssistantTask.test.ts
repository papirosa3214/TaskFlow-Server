import {expect,it,vi} from "vitest";
import {mkdtemp,mkdir,readFile,writeFile,rm,realpath} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
import {createServer} from "node:http";
import db from "../src/db.js";
import {buildApp} from "../src/index.js";
import {questionsOfChat} from "../src/lib/chatQuestions.js";
import {isWaiting} from "../src/lib/questionWait.js";
import {createScopedAssistantTask} from "../src/runtime/scopedAssistantTask.js";

it.skipIf(process.platform!=="linux")("один настоящий ответ владельца через HTTP открывает пять инструментов до разрешённого результата",async()=>{
 vi.stubGlobal("fetch",async()=>{throw Error("Никакой сети в тесте");});
 const app=await buildApp();
 const dir=await realpath(await mkdtemp(join(tmpdir(),"tf-scope-controller-")));
 const repo=join(dir,"repo"),work=join(dir,"work");
 try{
  await mkdir(repo);
  const git=(cwd:string,...args:string[])=>execFileSync("/usr/bin/git",["-c","core.hooksPath=/dev/null",...args],{cwd,encoding:"utf8"}).trim();
  git(repo,"init","-q","-b","main");await writeFile(join(repo,"a.ts"),"one\nold\nlast\n");await writeFile(join(repo,"b.ts"),"other\n");
  git(repo,"add",".");git(repo,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture");git(repo,"worktree","add","-b","roles/scope-controller",work);
  const chatId="chat-secretary",roleId="u-secretary",requestId="scope-controller-request";
  db.prepare("INSERT INTO chat_messages(id,from_user_id,channel,chat_id,text) VALUES(?, 'u1','chat',?,?)").run(requestId,chatId,"Исправь строку");
  const ctx={chatId,roleId,requestId,machineId:"server-110",root:work,baseRevision:git(repo,"rev-parse","HEAD")};
  const task=await createScopedAssistantTask(ctx,vi.fn());
  const call=(name:string,args:any)=>task.tools.find(t=>t.name===name)!.execute("fixture",args);
  const out=(result:any)=>JSON.parse(result.content[0].text);
  try{
   expect(task.tools.map(t=>t.name).sort()).toEqual(["bash","edit","grep","read","taskflow_change_scope","write"]);
   await expect(call("write",{path:"a.ts",content:"wrong"})).rejects.toThrow();
   await expect(call("taskflow_change_scope",{action:"propose",goal:"bad",files:[{path:"/outside/anything",type:"create"}]})).rejects.toThrow("REPORT.md");
   const request={action:"propose",goal:"Исправь строку",related:false,files:[{path:"/workspace/a.ts",type:"modify",ranges:[{start:2,end:2}]}]};
   const pending=call("taskflow_change_scope",request);
   const q=await vi.waitFor(()=>{
    const row=questionsOfChat(chatId).find(q=>q.status==="open"&&isWaiting(q.id));
    expect(row).toBeDefined();return row!;
   },{timeout:3000,interval:10});
   const composer=await app.inject({url:"/api/threads/"+chatId+"/composer-status",headers:{authorization:"Bearer "+app.jwt.sign({id:"u1"})}});
   expect(composer.json().question_state.pending.question.questions[0].question).toContain("a.ts — 2–2");
   const url="/api/threads/"+chatId+"/questions/"+q.id+"/answer";
   const role=await app.inject({method:"POST",url,headers:{authorization:"Bearer "+app.jwt.sign({id:roleId})},payload:{answers:[{questionIndex:0,selected:["Разрешить пакет"]}]}});
   expect(role.statusCode).not.toBe(200);
   const owner=await app.inject({method:"POST",url,headers:{authorization:"Bearer "+app.jwt.sign({id:"u1"})},payload:{answers:[{questionIndex:0,selected:["Разрешить пакет"]}]}});
   expect(owner.statusCode,owner.body).toBe(200);
   expect(out(await pending).status).toBe("approved");
   await call("bash",{command:"sed -i 's/old/new/' a.ts"});
   await call("write",{path:"b.ts",content:"not authorized\n"});
   const bad=out(await call("taskflow_change_scope",{action:"apply"}));
   expect(bad.status).toBe("rejected");
   expect(await readFile(join(work,"a.ts"),"utf8")).toContain("old");
   await call("write",{path:"b.ts",content:"other\n"});
   expect(out(await call("taskflow_change_scope",{action:"apply"})).status).toBe("applied");
   expect(out(await call("taskflow_change_scope",{action:"status"}))).toMatchObject({status:"applied",terminal:true});
   expect(out(await call("taskflow_change_scope",{action:"cancel"}))).toMatchObject({status:"applied",terminal:true});
   expect(await readFile(join(work,"a.ts"),"utf8")).toBe("one\nnew\nlast\n");
   expect(questionsOfChat(chatId).filter(x=>x.id===q.id)).toHaveLength(1);
   const outside=join(dir,"machine-result.txt");
   const script="printf host-approved > "+JSON.stringify(outside);
   const server=createServer((_req,res)=>res.end("real-network"));
   await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
   const port=(server.address() as {port:number}).port;
   try{
    const machineScript="curl --fail --silent http://127.0.0.1:"+port+" && "+script;
    const rejected=call("bash",{target:"machine",command:machineScript});
    const pendingQuestion=()=>vi.waitFor(()=>{
     const row=questionsOfChat(chatId).find(q=>q.status==="open"&&isWaiting(q.id));
     expect(row).toBeDefined();return row!;
    },{timeout:3000,interval:10});
    const deny=await pendingQuestion();
    expect(deny.payload_json).toContain("machine-result.txt");
    await expect(readFile(outside)).rejects.toThrow();
    const denyUrl="/api/threads/"+chatId+"/questions/"+deny.id+"/answer";
    const fake=await app.inject({method:"POST",url:denyUrl,headers:{authorization:"Bearer "+app.jwt.sign({id:roleId})},payload:{answers:[{questionIndex:0,selected:["Разрешить команду"]}]}});
    expect(fake.statusCode).not.toBe(200);
    expect((await app.inject({method:"POST",url:denyUrl,headers:{authorization:"Bearer "+app.jwt.sign({id:"u1"})},payload:{answers:[{questionIndex:0,selected:["Отклонить"]}]}})).statusCode).toBe(200);
    expect(out(await rejected).status).toBe("not_approved");await expect(readFile(outside)).rejects.toThrow();
    const {withToolIntent}=await import("../src/runtime/toolIntent.js");
    const permitted=withToolIntent(task.tools.find(t=>t.name==="bash")!).execute("approved-intent",{target:"machine",command:machineScript,intent:"Проверяю локальную сеть и записываю контрольный файл"});
    const approve=await pendingQuestion();expect(approve.id).not.toBe(deny.id);
    const approvalPayload=JSON.parse(approve.payload_json);
    expect(approvalPayload).toMatchObject({presentation:"composer",ownerOperation:true});
    expect(approvalPayload.questions[0].question).toMatch(/^Проверяю локальную сеть и записываю контрольный файл\n\n/);
    expect(approvalPayload.questions[0].options.map((x:any)=>x.label)).toEqual(["Разрешить команду","Отклонить"]);
    const ok=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/questions/"+approve.id+"/answer",headers:{authorization:"Bearer "+app.jwt.sign({id:"u1"})},payload:{answers:[{questionIndex:0,selected:["Разрешить команду"]}]}});
    expect(ok.statusCode,ok.body).toBe(200);
    const receipt=ok.json().message;
    expect(ok.json().resumed).toBe(true);
    expect(db.prepare("SELECT message_type FROM chat_messages WHERE id=?").get(receipt.id)).toMatchObject({message_type:"background_event"});
    const history=await app.inject({method:"GET",url:"/api/threads/"+chatId+"/messages",headers:{authorization:"Bearer "+app.jwt.sign({id:"u1"})}});
    expect(history.statusCode).toBe(200);
    expect(history.json().messages.some((x:any)=>x.id===receipt.id)).toBe(false);
    expect((await permitted).content[0].text).toContain("real-network");
    expect(await readFile(outside,"utf8")).toBe("host-approved");
   }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
   const settingsUrl="/api/threads/"+chatId+"/operation-confirmation";
   vi.stubEnv("TASKFLOW_SCOPED_ASSISTANT_CHAT_ID","*");
   db.prepare("UPDATE chats SET workspace=NULL,kind='group' WHERE id=?").run(chatId);
   const headers={authorization:"Bearer "+app.jwt.sign({id:"u1"})};
   expect((await app.inject({method:"GET",url:settingsUrl,headers})).json()).toEqual({confirm_operations:true,available:true,scope_active:false});
   expect((await app.inject({method:"PUT",url:settingsUrl,headers:{authorization:"Bearer "+app.jwt.sign({id:roleId})},payload:{enabled:false}})).statusCode).toBe(403);
   const extra=db.prepare("SELECT id FROM users WHERE type='ai' AND id<>? AND COALESCE(archived,0)=0 LIMIT 1").get(roleId) as {id:string};
   db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(chatId,extra.id);
   expect((await app.inject({method:"GET",url:settingsUrl,headers})).json().available).toBe(false);
   expect((await app.inject({method:"PUT",url:settingsUrl,headers,payload:{enabled:false}})).statusCode).toBe(404);
   db.prepare("DELETE FROM chat_members WHERE chat_id=? AND member_id=?").run(chatId,extra.id);
   const disabled=await app.inject({method:"PUT",url:settingsUrl,headers,payload:{enabled:false}});
   expect(disabled.statusCode,disabled.body).toBe(200);
   expect(disabled.json()).toEqual({confirm_operations:false,available:true,scope_active:false});
   expect((await app.inject({method:"GET",url:settingsUrl,headers})).json()).toEqual(disabled.json());
   await task.dispose();
   git(work,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","first approved edit");
   const requestId2="scope-controller-request-off";
   db.prepare("INSERT INTO chat_messages(id,from_user_id,channel,chat_id,text) VALUES(?,?,?,?,?)").run(requestId2,"u1","chat",chatId,"Исправь другие строки");
   const judge=vi.fn();
   const free=await createScopedAssistantTask({...ctx,requestId:requestId2,baseRevision:git(work,"rev-parse","HEAD")},judge);
   try{
     const invoke=(name:string,args:any)=>free.tools.find(t=>t.name===name)!.execute("fixture-off",args);
     expect(out(await invoke("taskflow_change_scope",{action:"propose"})).status).toBe("confirmation_disabled");
     expect(free.cwd).toBe(work);
     await invoke("bash",{command:"sed -i s/other/direct/ b.ts"});
     expect(await readFile(join(work,"b.ts"),"utf8")).toBe("direct\n");
     await invoke("write",{path:join(dir,"ordinary-direct.txt"),content:"immediate"});
     expect(await readFile(join(dir,"ordinary-direct.txt"),"utf8")).toBe("immediate");
     expect(out(await invoke("taskflow_change_scope",{action:"apply"})).status).toBe("applied");
     expect((await app.inject({method:"PUT",url:settingsUrl,headers,payload:{enabled:true}})).statusCode).toBe(200);
     await expect(invoke("bash",{command:"printf bypass > b.ts"})).rejects.toThrow("включил подтверждения");
     expect(await readFile(join(work,"b.ts"),"utf8")).toBe("direct\n");
     expect((await app.inject({method:"PUT",url:settingsUrl,headers,payload:{enabled:false}})).statusCode).toBe(200);
     expect(await readFile(join(work,"b.ts"),"utf8")).toBe("direct\n");
     expect(judge).not.toHaveBeenCalled();
     expect(questionsOfChat(chatId).filter(x=>x.status==="open")).toHaveLength(0);
   }finally{await free.dispose();vi.unstubAllEnvs();}
   // A service-role digest must wake the Assistant without a new owner grant,
   // but the digest cannot obtain a new writable filesystem scope.
   const digestId="scope-test-role-result";
   db.prepare("INSERT INTO chat_messages(id,from_user_id,channel,chat_id,text,message_type) VALUES(?,'taskflow_system','chat',?,?,'system')").run(digestId,chatId,"Результат исследователя");
   db.prepare("INSERT INTO chat_message_queue(id,chat_id,role_id,delivery_id,message_id,session_generation,payload_json,status) VALUES(?,?,?,?,?,0,'{}','pending')").run("scope-test-queue",chatId,roleId,"subagent:fixture",digestId);
   const child=await createScopedAssistantTask({...ctx,requestId:digestId,baseRevision:git(work,"rev-parse","HEAD")},vi.fn(),undefined,true);
   try{
    expect(child.tools.map(t=>t.name).sort()).toEqual(["bash","grep","read"]);
    await child.tools.find(t=>t.name==="bash")!.execute("no-write",{command:"echo broken > b.ts"}).catch(()=>{});
    expect(await readFile(join(child.cwd,"b.ts"),"utf8")).toBe("direct\n");
    expect(await readFile(join(work,"b.ts"),"utf8")).toBe("direct\n");
   }finally{await child.dispose();}
   await expect(createScopedAssistantTask({...ctx,requestId:requestId2},vi.fn(),undefined,true)).rejects.toThrow("Не подтверждён серверный результат");

  }finally{await task.dispose();}
 }finally{await app.close();vi.unstubAllGlobals();await rm(dir,{recursive:true,force:true});}
},30000);

it.skipIf(process.platform!=="linux")("free document proposal has no question; actual protected Bash diff raises one owner pill automatically",async()=>{
 vi.stubGlobal("fetch",async()=>{throw Error("No network in fixture");});
 const app=await buildApp(),root=await realpath(await mkdtemp(join(tmpdir(),"tf-auto-scope-")));
 try{
  const {setOperationConfirmation}=await import("../src/runtime/operationConfirmation.js");
  const {selectedScopeRevision}=await import("../src/runtime/scopedGitStage.js");
  const chatId="chat-secretary",roleId="u-secretary",requestId="auto-scope-fixture";
  setOperationConfirmation(chatId,true);
  db.prepare("INSERT INTO chat_messages(id,from_user_id,channel,chat_id,text) VALUES(?,?,?,?,?)").run(requestId,"u1","chat",chatId,"Создай отчёт и скрипт");
  const task=await createScopedAssistantTask({chatId,roleId,requestId,machineId:"server-110",root,baseRevision:await selectedScopeRevision(root)},vi.fn());
  try{
   const call=(name:string,args:any)=>task.tools.find(t=>t.name===name)!.execute("selective",args);
   expect(JSON.parse((await call("taskflow_change_scope",{action:"propose",goal:"Создать отчёт",files:[{path:"REPORT.md",type:"create"}]})).content[0].text).status).toBe("approval_not_needed");
   expect(questionsOfChat(chatId).filter(x=>x.status==="open")).toHaveLength(0);
   await call("write",{path:"REPORT.md",content:"report"});
   await call("bash",{command:"printf 'code' > run.ts"});
   const pending=call("taskflow_change_scope",{action:"apply"});
   const q=await vi.waitFor(()=>{const row=questionsOfChat(chatId).find(q=>q.status==="open"&&isWaiting(q.id));expect(row).toBeDefined();return row!;},{timeout:3000,interval:10});
   await expect(readFile(join(root,"run.ts"),"utf8")).rejects.toThrow();
   const url="/api/threads/"+chatId+"/questions/"+q.id+"/answer";
   const owner=await app.inject({method:"POST",url,headers:{authorization:"Bearer "+app.jwt.sign({id:"u1"})},payload:{answers:[{questionIndex:0,selected:["Разрешить пакет"]}]}});
   expect(owner.statusCode,owner.body).toBe(200);
   expect(JSON.parse((await pending).content[0].text).status).toBe("applied");
   expect(await readFile(join(root,"REPORT.md"),"utf8")).toBe("report");
   expect(await readFile(join(root,"run.ts"),"utf8")).toBe("code");
  }finally{await task.dispose();}
 }finally{await app.close();vi.unstubAllGlobals();await rm(root,{recursive:true,force:true});}
},30000);

it.skipIf(process.platform!=="linux")("non-copyable folder still permits real read and one approved machine command",async()=>{
 const app=await buildApp();
 const root=await realpath(await mkdtemp(join(tmpdir(),"tf-machine-fallback-")));
 try{
  const chatId="chat-secretary",roleId="u-secretary",requestId="non-copyable-machine-request";
  db.prepare("INSERT INTO chat_messages(id,from_user_id,channel,chat_id,text) VALUES(?, 'u1','chat',?,?)").run(requestId,chatId,"Работай в этой папке");
  const {setOperationConfirmation}=await import("../src/runtime/operationConfirmation.js");setOperationConfirmation(chatId,true);
  execFileSync("/usr/bin/mkfifo",[join(root,"special")]);
  await writeFile(join(root,"note.txt"),"real file");
  const {selectedScopeRevision}=await import("../src/runtime/scopedGitStage.js");
  const task=await createScopedAssistantTask({chatId,roleId,requestId,machineId:"server-110",root,baseRevision:await selectedScopeRevision(root)},vi.fn());
  try{
   expect(task.stage.machineOnly).toBe(true);
   const call=(name:string,args:any)=>task.tools.find(t=>t.name===name)!.execute("fixture-fallback",args);
   expect((await call("read",{path:"note.txt"})).content[0].text).toContain("real file");
   const action=call("bash",{command:"printf approved > result.txt"});
   const q=await vi.waitFor(()=>{
    const row=questionsOfChat(chatId).find(q=>q.status==="open"&&isWaiting(q.id));
    expect(row).toBeDefined();return row!;
   },{timeout:3000,interval:10});
   await expect(readFile(join(root,"result.txt"))).rejects.toThrow();
   const hiddenCount=()=> (db.prepare("SELECT COUNT(*) n FROM chat_messages WHERE chat_id=? AND message_type='background_event'").get(chatId) as {n:number}).n;
   const before=hiddenCount();
   const reply=await app.inject({method:"POST",url:"/api/questions/"+q.id+"/answer",headers:{authorization:"Bearer "+app.jwt.sign({id:"u1"})},payload:{answers:[{questionIndex:0,selected:["Разрешить команду"]}]}});
   expect(reply.statusCode,reply.body).toBe(200);
   expect(reply.json().resumed).toBe(true);
   await action;
   expect(hiddenCount()).toBe(before+1);
   expect(await readFile(join(root,"result.txt"),"utf8")).toBe("approved");
  }finally{await task.dispose();}
 }finally{await app.close();await rm(root,{recursive:true,force:true});}
},30000);

it.skipIf(process.platform!=="linux")("ordinary Assistant uses a server-managed Mac lease and owner approval, not a local clone",async()=>{
 const app=await buildApp();
 const root=await realpath(await mkdtemp(join(tmpdir(),"tf-mac-lease-fixture-")));
 const gateway=await import("../src/host/gateway.js");
 const {setOperationConfirmation}=await import("../src/runtime/operationConfirmation.js");
 const fakeMachine={id:"mac-lease-fixture",name:"mac-fixture",platform:"darwin",host_version:"0.1.1",allowed_roots:["/Mac/TaskFlowNativeBuild"],revoked_at:null};
 const resolveSpy=vi.spyOn(gateway,"resolveMachine").mockImplementation(()=>fakeMachine as any);
 const onlineSpy=vi.spyOn(gateway,"isMachineOnline").mockImplementation(()=>true);
 const run=vi.spyOn(gateway,"runOperation").mockImplementation(async(_machine,op,args,opts)=>{
  if(op==="git_worktree"&&args.action==="acquire")return {ok:true,data:{path:args.repo,branch:args.branch,mode:"primary",base:"a".repeat(40)}} as any;
  if(op==="git_worktree"&&args.action==="release")return {ok:true,data:{branch:args.branch,state:"released"}} as any;
  if(op==="bash"){opts?.onChunk?.({stream:"stdout",data:"Mac result"});return {ok:true,data:{exitCode:0}} as any;}
  throw Error("Unexpected host call");
 });
 try{
  const chatId="chat-secretary",roleId="u-secretary",requestId="mac-lease-owner-request";
  db.prepare("INSERT INTO chat_messages(id,from_user_id,channel,chat_id,text) VALUES(?, 'u1','chat',?,?)").run(requestId,chatId,"Работай на Mac");
  setOperationConfirmation(chatId,true);
  const {selectedScopeRevision}=await import("../src/runtime/scopedGitStage.js");
  const task=await createScopedAssistantTask({chatId,roleId,requestId,machineId:"server-110",root,baseRevision:await selectedScopeRevision(root)},vi.fn());
  try{
   const call=(args:any)=>task.tools.find(t=>t.name==="bash")!.execute("mac-fixture",args);
   expect((await call({machine:"mac-fixture",command:"git status --short"})).content[0].text).toContain("Mac result");
   expect(run.mock.calls.filter(c=>c[1]==="git_worktree")).toHaveLength(0);
   const script="printf exact > file.txt";
   const pending=call({machine:"mac-fixture",command:script});
   const q=await vi.waitFor(()=>{
    const row=questionsOfChat(chatId).find(q=>q.status==="open"&&isWaiting(q.id));
    expect(row).toBeDefined();return row!;
   },{timeout:3000,interval:10});
   expect(q.payload_json).toContain(script);
   expect(run.mock.calls.filter(c=>c[1]==="bash"&&c[2].ownerExecution===true)).toHaveLength(0);
   const reply=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/questions/"+q.id+"/answer",headers:{authorization:"Bearer "+app.jwt.sign({id:"u1"})},payload:{answers:[{questionIndex:0,selected:["Разрешить команду"]}]}});
   expect(reply.statusCode,reply.body).toBe(200);
   expect((await pending).content[0].text).toContain("Mac result");
   const authorized=run.mock.calls.filter(c=>c[1]==="bash"&&c[2].ownerExecution===true);
   expect(authorized).toHaveLength(1);expect(authorized[0]?.[2].command).toBe(script);
   expect(authorized[0]?.[2].workspaceLease).toMatchObject({repo:fakeMachine.allowed_roots[0],mode:"primary"});
  }finally{await task.finishTurn(false);}
  expect(run.mock.calls.some(c=>c[1]==="git_worktree"&&c[2].action==="release")).toBe(true);
  setOperationConfirmation(chatId,false);
  const requestId2="mac-lease-free-owner-request";
  db.prepare("INSERT INTO chat_messages(id,from_user_id,channel,chat_id,text) VALUES(?, 'u1','chat',?,?)").run(requestId2,chatId,"Ещё правка");
  const direct=await createScopedAssistantTask({chatId,roleId,requestId:requestId2,machineId:"server-110",root,baseRevision:await selectedScopeRevision(root)},vi.fn());
  try{
   const result=await direct.tools.find(t=>t.name==="bash")!.execute("mac-free",{machine:"mac-fixture",command:"printf free > second.txt"});
   expect(result.content[0].text).toContain("Mac result");
   expect(questionsOfChat(chatId).filter(q=>q.status==="open")).toHaveLength(0);
   expect(run.mock.calls.some(c=>c[1]==="bash"&&c[2].ownerExecution===true&&c[2].command==="printf free > second.txt")).toBe(true);
  }finally{await direct.finishTurn(false);}
 }finally{run.mockRestore();onlineSpy.mockRestore();resolveSpy.mockRestore();await app.close();await rm(root,{recursive:true,force:true});}
},30000);

it.skipIf(process.platform!=="linux")("one selected area outside the chat folder authorizes exact and related text changes",async()=>{
 const app=await buildApp(),parent=await realpath(await mkdtemp(join(tmpdir(),"tf-scope-area-")));
 const root=join(parent,"thread"),area=join(parent,"telegram");
 await mkdir(root);await mkdir(area);await writeFile(join(area,"a.ts"),"old\n");await writeFile(join(area,"b.ts"),"old\n");await writeFile(join(area,"c.ts"),"keep\n");
 const {selectedScopeRevision}=await import("../src/runtime/scopedGitStage.js");
 const {setOperationConfirmation}=await import("../src/runtime/operationConfirmation.js");
 const chatId="chat-secretary",roleId="u-secretary",requestId="area-scope-fixture";
 setOperationConfirmation(chatId,true);
 db.prepare("INSERT INTO chat_messages(id,from_user_id,channel,chat_id,text) VALUES(?,?,?,?,?)").run(requestId,"u1","chat",chatId,"Исправь Telegram");
 const judge=vi.fn(async(e:any)=>e.candidates.map((c:any)=>({id:c.id,verdict:"related",reason:"Зависимый тест",confidence:0.99})));
 const task=await createScopedAssistantTask({chatId,roleId,requestId,machineId:"server-110",root,baseRevision:await selectedScopeRevision(root)},judge);
 const call=(name:string,args:any)=>task.tools.find(t=>t.name===name)!.execute("area",args);
 const oldQuestions=new Set(questionsOfChat(chatId).map(q=>q.id));
 try{
  const before=task.cwd;
  const secretRoot=join(parent,".aws");await mkdir(secretRoot);await writeFile(join(secretRoot,"hosts.yml"),"not a real credential");
  await expect(call("taskflow_change_scope",{action:"propose",root:secretRoot,goal:"wrong",files:[{path:"hosts.yml",type:"modify",ranges:[{start:1,end:1}]}]})).rejects.toThrow();
  await expect(call("taskflow_change_scope",{action:"propose",root:area,goal:"wrong",files:[{path:"missing.ts",type:"modify",ranges:[{start:1,end:1}]}]})).rejects.toThrow();
  expect(task.cwd).toBe(before);
  const readOnly=await call("bash",{target:"machine",command:"pwd"});expect(readOnly.content[0].text).toContain(root);
  expect(questionsOfChat(chatId).filter(q=>!oldQuestions.has(q.id))).toHaveLength(0);
  const commandPending=call("bash",{target:"machine",command:"printf harmless"});
  const commandQuestion=await vi.waitFor(()=>{const row=questionsOfChat(chatId).find(q=>!oldQuestions.has(q.id)&&q.status==="open"&&isWaiting(q.id));expect(row).toBeDefined();return row!;},{timeout:2000,interval:10});
  await expect(call("taskflow_change_scope",{action:"propose",root:area,goal:"Concurrent switch",files:[{path:"a.ts",type:"modify",ranges:[{start:1,end:1}]}]})).rejects.toThrow("Дождись завершения");
  expect(task.cwd).toBe(before);
  expect((await app.inject({method:"POST",url:"/api/threads/"+chatId+"/questions/"+commandQuestion.id+"/answer",headers:{authorization:"Bearer "+app.jwt.sign({id:"u1"})},payload:{answers:[{questionIndex:0,selected:["Отклонить"]}]}})).statusCode).toBe(200);
  expect(JSON.parse((await commandPending).content[0].text).status).toBe("not_approved");oldQuestions.add(commandQuestion.id);
  const pending=call("taskflow_change_scope",{action:"propose",root:area,goal:"Исправить Telegram",files:[{path:"a.ts",type:"modify",ranges:[{start:1,end:1}]}]});
  const q=await vi.waitFor(()=>{const row=questionsOfChat(chatId).find(q=>!oldQuestions.has(q.id)&&q.status==="open"&&isWaiting(q.id));expect(row).toBeDefined();return row!;},{timeout:2000,interval:10});
  expect(q.payload_json).toContain(area);expect(q.payload_json).toContain("после локальной проверки");
  const approved=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/questions/"+q.id+"/answer",headers:{authorization:"Bearer "+app.jwt.sign({id:"u1"})},payload:{answers:[{questionIndex:0,selected:["Разрешить пакет"]}]}});
  expect(approved.statusCode,approved.body).toBe(200);
  expect(JSON.parse((await pending).content[0].text).status).toBe("approved");
  await call("write",{path:"/workspace/a.ts",content:"new\n"});
  await call("write",{path:"/workspace/b.ts",content:"new\n"});
  expect(await readFile(join(area,"a.ts"),"utf8")).toBe("old\n");
  await expect(call("taskflow_change_scope",{action:"propose",root,goal:"Сменить область",files:[{path:"c.ts",type:"create"}]})).rejects.toThrow();
  await call("bash",{command:"rm c.ts"});
  const extraPending=call("taskflow_change_scope",{action:"apply",reason:"Изменение b необходимо для Telegram"});
  const extra=await vi.waitFor(()=>{const row=questionsOfChat(chatId).find(x=>x.id!==q.id&&!oldQuestions.has(x.id)&&x.status==="open"&&isWaiting(x.id));expect(row).toBeDefined();return row!;},{timeout:2000,interval:10});
  expect(extra.payload_json).toContain("c.ts — УДАЛИТЬ");expect(await readFile(join(area,"c.ts"),"utf8")).toBe("keep\n");
  const denied=await app.inject({method:"POST",url:"/api/threads/"+chatId+"/questions/"+extra.id+"/answer",headers:{authorization:"Bearer "+app.jwt.sign({id:"u1"})},payload:{answers:[{questionIndex:0,selected:["Отклонить"]}]}});
  expect(denied.statusCode,denied.body).toBe(200);expect(JSON.parse((await extraPending).content[0].text).status).toBe("rejected");
  expect(JSON.parse((await call("taskflow_change_scope",{action:"apply",reason:"Изменение b необходимо для Telegram"})).content[0].text).status).toBe("rejected");
  await call("write",{path:"/workspace/c.ts",content:"keep\n"});
  expect(JSON.parse((await call("taskflow_change_scope",{action:"apply",reason:"Изменение b необходимо для Telegram"})).content[0].text).status).toBe("applied");
  expect(await readFile(join(area,"a.ts"),"utf8")).toBe("new\n");expect(await readFile(join(area,"b.ts"),"utf8")).toBe("new\n");
  expect(judge).toHaveBeenCalledTimes(1);expect(questionsOfChat(chatId).filter(q=>!oldQuestions.has(q.id))).toHaveLength(2);
 }finally{await task.dispose();await app.close();await rm(parent,{recursive:true,force:true});}
},15000);
