import {afterAll,beforeAll,expect,it,vi} from "vitest";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {buildApp} from "../src/index.js";
import db from "../src/db.js";
import {seedRoleAccounts} from "./helpers/seedOwner.js";
import {boundedResultTool,scopedAssistantServiceTools} from "../src/runtime/scopedAssistantServiceTools.js";
import {saveToolResult} from "../src/runtime/toolResultArtifact.js";
import {__setToolResultCapForTests} from "../src/runtime/toolResultCap.js";
import {isDirectOwnerDelegationCommand} from "../src/runtime/delegationGuard.js";
let app:any,chatId:string;
const auth=()=>({authorization:"Bearer "+app.jwt.sign({id:"u1"})});
const ctx=()=>({actor:"u-secretary",role:"secretary",mode:"work",runId:"fake",chatId,messageId:"owner-fixture",sessionId:"session-fixture"});
const out=(result:any)=>JSON.parse(result.content[0].text);
beforeAll(async()=>{
 vi.stubGlobal("fetch",async()=>{throw Error("Network disabled");});
 app=await buildApp();seedRoleAccounts(db);
 const root=Number(db.prepare("INSERT INTO journal_folders(parent_id,name,position,is_kb_root) VALUES(NULL,'TaskFlow Library',0,1)").run().lastInsertRowid);
 db.prepare("INSERT INTO journal_folders(parent_id,name,position) VALUES(?,'Knowledge Base',0)").run(root);
 const response=await app.inject({method:"POST",url:"/api/threads",headers:auth(),payload:{kind:"direct",member_ids:["u-secretary"]}});
 expect(response.statusCode).toBe(200);chatId=response.json().chat.id;
 db.prepare("INSERT INTO chat_messages(id,from_user_id,channel,chat_id,text) VALUES(?,'u1','chat',?,?)").run("owner-fixture",chatId,"Изучи репозиторий в паре с исследователем и сохрани отчёт");
});
afterAll(async()=>{await app?.close();vi.unstubAllGlobals();});
it("direct names only; writes and delegation absent in plan, no host escape",()=>{
 const names=scopedAssistantServiceTools(ctx()).map(t=>t.name);
 for(const name of ["taskflow_library","taskflow_kb_search","taskflow_doc_read","taskflow_doc_write","taskflow_recall","taskflow_remember","taskflow_skills","taskflow_use_skill","taskflow_delegate","taskflow_delegate_steer","taskflow_chat_read","taskflow_tool_result","taskflow_chat_share_material","taskflow_ask_user_question","taskflow_logs","taskflow_diagnose"])expect(names).toContain(name);
 expect(new Set(names).size).toBe(names.length);
 expect(names.some(n=>n==="taskflow"||n==="taskflow_tools"||n==="taskflow_batch"||n.startsWith("taskflow_host"))).toBe(false);
 const plan=scopedAssistantServiceTools({...ctx(),mode:"plan"}).map(t=>t.name);
 expect(plan).toContain("taskflow_doc_read");expect(plan).toContain("taskflow_tool_result");
 expect(plan).not.toContain("taskflow_doc_write");expect(plan).not.toContain("taskflow_remember");expect(plan).not.toContain("taskflow_delegate");
 const continuation=scopedAssistantServiceTools({...ctx(),continuation:true}).map(t=>t.name);
 expect(continuation).toContain("taskflow_doc_write");expect(continuation).not.toContain("taskflow_delegate");
});
it("agents advertises exact enabled role keys and unknown role hints use the real tool",async()=>{
 const runner=vi.fn(async()=>({text:"fixture",sessionId:"fake-child"}));
 const tools=scopedAssistantServiceTools(ctx(),runner);
 const agents=out(await tools.find(t=>t.name==="taskflow_agents")!.execute("agent-list",{}));
 expect(agents.доступные_вызовы).toEqual(expect.arrayContaining([expect.objectContaining({role_key:"researcher"})]));
 expect(agents.доступные_вызовы.map((r:any)=>r.role_key)).not.toContain("secretary");
 expect(agents.участники).toEqual(expect.arrayContaining([expect.objectContaining({role_key:"researcher"})]));
 const call=tools.find(t=>t.name==="taskflow_delegate")!;
 const error=await call.execute("invalid-call",{role:"infra_engineer",question:"Проверь сеть"}).then(()=>"",e=>String(e.message));
 expect(error).toContain("taskflow_agents");
 expect(error).not.toContain("taskflow_team_read");
 expect(error).toContain("researcher");
 expect(runner).not.toHaveBeenCalled();
});
it("actual library → save report → read report without any filesystem write or model",async()=>{
 const tools=scopedAssistantServiceTools(ctx());
 const call=(name:string,args:any)=>tools.find(t=>t.name===name)!.execute("fixture-"+name,args);
 const lib=(await app.inject({url:"/api/library",headers:auth()})).json();
 expect(lib.subfolders.length).toBeGreaterThan(0);
 const folder=lib.subfolders[0].name;
 const text="# Отчёт фикстуры\n\nТочный результат проверки.";
 const created=out(await call("taskflow_doc_write",{markdown:text,library_subfolder:folder}));
 expect(created.id).toBeTruthy();
 const duplicate=out(await call("taskflow_doc_write",{markdown:text,library_subfolder:folder}));
 expect(duplicate.id).toBe(created.id);
 const result=out(await call("taskflow_doc_read",{id:created.id}));
 expect(result.текст).toContain("Точный результат проверки.");
});
it("artifact slice is bounded, exact offset preserved, other or legacy sessions refused",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"scoped-artifact-fixture-"));
 vi.stubEnv("TASKFLOW_TOOL_RESULTS_DIR",dir);
 __setToolResultCapForTests({enabled:true,maxChars:4000});
 try{
  const scope={role:"secretary",chatId,sessionId:"session-fixture"};
  const text="0123456789".repeat(2000);
  const a=saveToolResult({text,tool:"mcp",scope});
  const noScope=saveToolResult({text,tool:"mcp"});
  const tool=boundedResultTool(scope);
  const page=await tool.execute("a",{id:a.id,offset:101,limit:19000});
  expect(page.content[0].text.length).toBeLessThan(4000);
  expect(page.details).toMatchObject({offset:101,next_offset:3601,chars:20000});
  expect(page.content[0].text.endsWith(text.slice(101,3601))).toBe(true);
  await expect(boundedResultTool({...scope,sessionId:"other"}).execute("bad",{id:a.id})).rejects.toThrow("не принадлежит");
  await expect(tool.execute("legacy",{id:noScope.id})).rejects.toThrow("не принадлежит");
 }finally{__setToolResultCapForTests(null);vi.unstubAllEnvs();await rm(dir,{recursive:true,force:true});}
});
it("explicit work with researcher uses existing deterministic authorization; negation is not approval",()=>{
 expect(isDirectOwnerDelegationCommand("Изучи репозиторий в паре с исследователем","researcher")).toBe(true);
 expect(isDirectOwnerDelegationCommand("Изучи репозиторий в паре с исследователем","builder")).toBe(false);
 expect(isDirectOwnerDelegationCommand("Не нужно в паре с исследователем","researcher")).toBe(false);
});

it("rejected delegation preparation never consumes real child launches; a verified current owner command needs no arbiter",async()=>{
 const {createRoleCallTool,pendingRoleCallRuns,resetRoleCallCounters,ROLE_CALL_LIMIT}=await import("../src/runtime/roleCallTool.js");
 const routes=await import("../src/routes/chats.js");
 const delivery=vi.spyOn(routes,"recoverAgentDelivery").mockResolvedValue(undefined as any);
 const runner=vi.fn(async()=>({text:"Результат фикстуры.",sessionId:"fixture-child-budget"}));
 const insert=db.prepare("INSERT INTO chat_messages(id,from_user_id,channel,chat_id,text) VALUES(?,'u1','chat',?,?)");
 insert.run("ambiguous-budget-fixture",chatId,"Проверь данные");
 insert.run("direct-budget-fixture",chatId,"Тебе надо написать исследователю, чтобы он подготовил отчёт.");
 resetRoleCallCounters("secretary",chatId);
 try{
  const denied=createRoleCallTool({...ctx(),messageId:"ambiguous-budget-fixture"},runner);
  for(let i=0;i<ROLE_CALL_LIMIT+1;i++){
   const result=await denied.execute(`denied-${i}`,{role:"researcher",question:"Проверь данные"});
   expect(out(result)).toMatchObject({accepted:false,code:"delegation_preparation_required"});
  }
  expect(runner).not.toHaveBeenCalled();
  const direct=createRoleCallTool({...ctx(),messageId:"direct-budget-fixture"},runner);
  for(let i=0;i<ROLE_CALL_LIMIT;i++){
   const started=await direct.execute(`allowed-${i}`,{role:"researcher",question:`Отчёт ${i}`,delegation:{owner_message_id:"invalid-ref",plan_revision:999}});
   expect(started.details.started).toBe(true);
   await pendingRoleCallRuns();
  }
  await expect(direct.execute("over-real-limit",{role:"researcher",question:"Сверх лимита"})).rejects.toThrow(/ЛИМИТ/);
  expect(runner).toHaveBeenCalledTimes(ROLE_CALL_LIMIT);
 }finally{await pendingRoleCallRuns();resetRoleCallCounters("secretary",chatId);delivery.mockRestore();}
});

it("direct role call reaches the actual child-room runner and its result is readable",async()=>{
 const {pendingRoleCallRuns}=await import("../src/runtime/roleCallTool.js");
 const routes=await import("../src/routes/chats.js");
 const delivery=vi.spyOn(routes,"recoverAgentDelivery").mockResolvedValue(undefined as any);
 const runner=vi.fn(async()=>({text:"Вывод исследователя: проверенный результат.",sessionId:"fake-child-session"}));
 try{
  const tools=scopedAssistantServiceTools(ctx(),runner);
  const started=await tools.find(t=>t.name==="taskflow_delegate")!.execute("child-call",{role:"researcher",question:"Проверь репозиторий и сделай вывод"});
  expect(started.details.started).toBe(true);
  await pendingRoleCallRuns();
  expect(runner).toHaveBeenCalledTimes(1);
  const child=out(await tools.find(t=>t.name==="taskflow_chat_read")!.execute("read-child",{chat_id:started.details.room_chat_id}));
  expect(child.state).toBe("finished");
  expect(JSON.stringify(child.messages)).toContain("проверенный результат");
  expect(db.prepare("SELECT 1 FROM chat_message_queue WHERE chat_id=? AND role_id=? AND delivery_id LIKE 'subagent:%'").get(chatId,"u-secretary")).toBeTruthy();
 }finally{delivery.mockRestore();}
});

it("T3 delegation is scoped to the owner's Assistant thread, idempotent and uses exact native identity",async()=>{
 const {T3Adapter}=await import("../src/integrations/t3/adapter.js");
 const {setOperationConfirmation}=await import("../src/runtime/operationConfirmation.js");
 const {explicitOwnerT3Selection}=await import("../src/runtime/t3AssistantTools.js");
 expect(explicitOwnerT3Selection("Делегируй через pi модель fixture-model","pi","fixture-model")).toBe(true);
 expect(explicitOwnerT3Selection("Не делегируй через pi модель fixture-model","pi","fixture-model")).toBe(false);
 expect(explicitOwnerT3Selection("Делегируй через pi модель fixture-model-other","pi","fixture-model")).toBe(false);
 vi.stubEnv("TASKFLOW_T3_HOSTS",JSON.stringify([{id:"vm",label:"VM",url:"http://127.0.0.1:3773",bearerEnv:"TASKFLOW_T3_TEST_SESSION"}]));
 const source="owner-t3-fixture";
 db.prepare("INSERT INTO chat_messages(id,from_user_id,channel,chat_id,text) VALUES(?,'u1','chat',?,?)").run(source,chatId,"Делегируй через pi модель fixture-model");
 let launched:ReturnType<T3Adapter["launchIdentity"]>|undefined;
 const shell=vi.spyOn(T3Adapter.prototype,"shell").mockResolvedValue({projects:[{id:"p",workspaceRoot:"/fixture/project",title:"Fixture"}],threads:[]});
 const providers=vi.spyOn(T3Adapter.prototype,"providers").mockResolvedValue([{instanceId:"pi",driver:"pi",displayName:"Pi",enabled:true,installed:true,status:"ready",availability:"available",models:[{slug:"fixture-model",name:"Fixture",isDefault:true}]}]);
 const launch=vi.spyOn(T3Adapter.prototype,"launch").mockImplementation(async function(this:T3Adapter,input){
  launched=this.launchIdentity(input.requestId);
  return {...launched,hostId:"vm",projection:{turnItems:[],visibleTurnItems:[]}};
 });
 const send=vi.spyOn(T3Adapter.prototype,"send").mockResolvedValue({sequence:7});
 const snapshot=vi.spyOn(T3Adapter.prototype,"snapshot").mockImplementation(async()=>{
  if(!launched)throw Error("not launched");
  return {snapshotSequence:1,projection:{thread:{id:launched.threadId,projectId:"p",worktreePath:"/fixture/project",providerInstanceId:"pi",modelSelection:{instanceId:"pi",model:"fixture-model"}},runs:[{id:"run",threadId:launched.threadId,userMessageId:launched.userMessageId,status:"completed"}],messages:[{id:"answer",threadId:launched.threadId,runId:"run",role:"assistant",streaming:false,text:"Exact T3 answer"}],turnItems:[],visibleTurnItems:[]}} as any;
 });
 setOperationConfirmation(chatId,false);
 try{
  const c={...ctx(),messageId:source};
  const tools=scopedAssistantServiceTools(c);
  expect(tools.map(t=>t.name)).toEqual(expect.arrayContaining(["taskflow_t3_discover","taskflow_delegate","taskflow_t3_delegation_status"]));
  expect(scopedAssistantServiceTools({...c,mode:"plan"}).map(t=>t.name)).not.toContain("taskflow_delegate");
  expect(scopedAssistantServiceTools({...c,continuation:true}).map(t=>t.name)).not.toContain("taskflow_delegate");
  expect(scopedAssistantServiceTools({...c,role:"researcher"})).toEqual([]);
  expect(tools.filter(t=>t.name==="taskflow_delegate")).toHaveLength(1);
  expect(tools.map(t=>t.name)).not.toContain("taskflow_t3_delegate");
  const orchestrate=tools.find(t=>t.name==="taskflow_delegate")!;
  const args={hostId:"vm",projectId:"p",providerInstanceId:"pi",model:"fixture-model",title:"One",text:"A bounded task"};
  const {text,...external}=args;
  const availableProvider=(await providers())[0];
  for(const unavailable of [{status:"error",availability:"available"},{status:"disabled",availability:"available"},{status:"ready",availability:"unavailable"}]){
   providers.mockResolvedValueOnce([{...availableProvider,...unavailable}]);
   await expect(orchestrate.execute("blocked",{external,question:text})).rejects.toThrow("недоступны");
  }
  expect(launch).not.toHaveBeenCalled();
  providers.mockResolvedValueOnce([{...availableProvider,status:"warning"}]);
  const unified=await orchestrate.execute("call-a",{external,question:text});
  expect(unified.details.operation).toBe("taskflow_delegate");
  const result=out(unified);
  expect(result).toMatchObject({hostId:"vm",parentChatId:chatId,childThreadId:launched?.threadId,threadId:launched?.threadId,status:"completed",result:"Exact T3 answer"});
  const persisted=db.prepare("SELECT result FROM role_tool_requests WHERE actor='u-secretary' AND id=?").get(result.delegationId) as {result:string};
  expect(JSON.parse(persisted.result)).toMatchObject({parentChatId:chatId,childThreadId:result.threadId});
  await expect(orchestrate.execute("ambiguous",{role:"researcher",external,question:text})).rejects.toThrow("ровно");
  expect(launch).toHaveBeenCalledTimes(1);expect(launch.mock.calls[0][2]).toBe("server");
  expect(out(await orchestrate.execute("another-sdk-id",{external,question:text})).threadId).toBe(result.threadId);
  expect(launch).toHaveBeenCalledTimes(1);
  const status=tools.find(t=>t.name==="taskflow_t3_delegation_status")!;
  expect(out(await status.execute("status",{delegationId:result.delegationId})).result).toBe("Exact T3 answer");
  await expect(status.execute("bad",{delegationId:"t3:foreign"})).rejects.toThrow("не найдена");
  const followupSource="owner-t3-followup";
  db.prepare("INSERT INTO chat_messages(id,from_user_id,channel,chat_id,text) VALUES(?,?,?,?,?)").run(followupSource,"u1","chat",chatId,"Уточни исходное поручение");
  const nextTools=scopedAssistantServiceTools({...c,messageId:followupSource});
  const steer=nextTools.find(t=>t.name==="taskflow_delegate_steer")!;
  const clarification={question_id:result.delegationId,text:"Уточнение без нового треда"};
  const continued=out(await steer.execute("steer-a",clarification));
  expect(continued).toMatchObject({rootDelegationId:result.delegationId,threadId:result.threadId,childThreadId:result.threadId,status:"queued",applied:true});
  expect(continued.delegationId).not.toBe(result.delegationId);
  // A continuation must not inherit the previous turn's run ID or final answer.
  expect(result.runId).toBe("run");
  expect(continued.runId).toBeUndefined();
  expect(continued.result).toBeUndefined();
  const {t3ActionLink}=await import("../src/lib/chatV1/t3ActionLink.js");
  expect(t3ActionLink(continued)?.runId).toBeUndefined();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toBe(result.threadId);
  expect(send.mock.calls[0][2]).toBe(clarification.text);
  expect(send.mock.calls[0][4]).toBe("server");
  expect(out(await steer.execute("steer-retry",clarification))).toEqual(continued);
  expect(send).toHaveBeenCalledTimes(1);
  expect(out(await status.execute("followup-status",{delegationId:continued.delegationId})).status).toBe("queued");
  const priorProjection=(await snapshot(result.threadId)).projection as any;
  snapshot.mockResolvedValueOnce({snapshotSequence:2,projection:{...priorProjection,
   runs:[...priorProjection.runs,
    {id:"continuation-run",threadId:result.threadId,userMessageId:continued.userMessageId,status:"running"},
    {id:"unrelated-run",threadId:result.threadId,userMessageId:"unrelated",status:"completed"}]}} as any);
  const current=out(await status.execute("followup-exact-run",{delegationId:continued.delegationId}));
  expect(current).toMatchObject({runId:"continuation-run",status:"running"});
  expect(current.result).toBeUndefined();
  expect(t3ActionLink(current)?.runId).toBe("continuation-run");
  await expect(steer.execute("foreign",{...clarification,question_id:"t3:foreign"})).rejects.toThrow("не найдена");
  expect(launch).toHaveBeenCalledTimes(1);expect(send).toHaveBeenCalledTimes(1);
  const savedReceipt=JSON.parse((db.prepare("SELECT result FROM role_tool_requests WHERE actor='u-secretary' AND id=?").get(result.delegationId) as {result:string}).result);
  db.prepare("UPDATE role_tool_requests SET operation='taskflow_t3_delegate' WHERE actor='u-secretary' AND id=?").run(result.delegationId);
  const snapshotsBeforeReplay=snapshot.mock.calls.length;
  expect(out(await orchestrate.execute("legacy-receipt",{external,question:text}))).toEqual(savedReceipt);
  expect(snapshot.mock.calls.length).toBe(snapshotsBeforeReplay);
  expect(launch).toHaveBeenCalledTimes(1);
 }finally{setOperationConfirmation(chatId,true);shell.mockRestore();providers.mockRestore();launch.mockRestore();send.mockRestore();snapshot.mockRestore();vi.unstubAllEnvs();}
});

it("native T3 approval goes through authenticated pill/Inbox answer, not the role or a duplicate",async()=>{
 const {T3Adapter}=await import("../src/integrations/t3/adapter.js");
 const {presentT3Approval}=await import("../src/runtime/t3ApprovalQuestions.js");
 const {actionableApprovals,t3ApprovalProjected,approvalFingerprint}=await import("../src/integrations/t3/approvals.js");
 const {questionById}=await import("../src/lib/chatQuestions.js");
 const adapter=new T3Adapter({id:"vm",label:"VM",origin:new URL("http://127.0.0.1:3773"),bearer:()=>"fixture"});
 const respondent=vi.spyOn(adapter,"respond").mockResolvedValue({sequence:7});
 const approval=actionableApprovals({runtimeRequests:[{id:"req",nodeId:"node",kind:"command",status:"pending",responseCapability:{type:"live",providerSessionId:"fixture"}}],turnItems:[{id:"item",nodeId:"node",type:"approval_request",requestId:"req",requestKind:"command",prompt:"printf fixture"}]})[0];
 const close=presentT3Approval({chatId,roleId:"u-secretary",adapter,threadId:"real-thread",approval,signal:new AbortController().signal,onTimeout:vi.fn()});
 expect(close).not.toBeNull();
 try{
  const q=db.prepare("SELECT id FROM chat_questions WHERE chat_id=? AND status='open' AND json_extract(payload_json,'$.externalApproval')='t3'").get(chatId) as {id:string};
  expect(q.id).toBeTruthy();expect(t3ApprovalProjected("vm","real-thread","req")).toBe(true);
  const body={answers:[{questionIndex:0,selected:["Разрешить один раз"]}]};
  const url="/api/threads/"+chatId+"/questions/"+q.id+"/answer";
  const roleHeaders={authorization:"Bearer "+app.jwt.sign({id:"u-secretary"})};
  expect((await app.inject({method:"POST",url,headers:roleHeaders,payload:body})).statusCode).toBe(403);
  expect(respondent).not.toHaveBeenCalled();
  expect((await app.inject({method:"POST",url:"/api/questions/"+q.id+"/answer",headers:auth(),payload:body})).statusCode).toBe(200);
  expect(respondent).toHaveBeenCalledTimes(1);
  expect(respondent).toHaveBeenCalledWith("real-thread","req","accept",expect.any(AbortSignal),approvalFingerprint(approval));
  expect(questionById(q.id)?.status).toBe("answered");expect(t3ApprovalProjected("vm","real-thread","req")).toBe(false);
  expect((await app.inject({method:"POST",url,headers:auth(),payload:body})).statusCode).toBe(400);
  expect(respondent).toHaveBeenCalledTimes(1);
 }finally{close?.();respondent.mockRestore();}
});
