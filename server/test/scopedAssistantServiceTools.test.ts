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
 for(const name of ["taskflow_library","taskflow_kb_search","taskflow_doc_read","taskflow_doc_write","taskflow_recall","taskflow_remember","taskflow_skills","taskflow_use_skill","taskflow_call_role","taskflow_call_role_steer","taskflow_chat_read","taskflow_tool_result","taskflow_chat_share_material","taskflow_ask_user_question","taskflow_logs","taskflow_diagnose"])expect(names).toContain(name);
 expect(new Set(names).size).toBe(names.length);
 expect(names.some(n=>n==="taskflow"||n==="taskflow_tools"||n==="taskflow_batch"||n.startsWith("taskflow_host"))).toBe(false);
 const plan=scopedAssistantServiceTools({...ctx(),mode:"plan"}).map(t=>t.name);
 expect(plan).toContain("taskflow_doc_read");expect(plan).toContain("taskflow_tool_result");
 expect(plan).not.toContain("taskflow_doc_write");expect(plan).not.toContain("taskflow_remember");expect(plan).not.toContain("taskflow_call_role");
 const continuation=scopedAssistantServiceTools({...ctx(),continuation:true}).map(t=>t.name);
 expect(continuation).toContain("taskflow_doc_write");expect(continuation).not.toContain("taskflow_call_role");
});
it("agents advertises exact enabled role keys and unknown role hints use the real tool",async()=>{
 const runner=vi.fn(async()=>({text:"fixture",sessionId:"fake-child"}));
 const tools=scopedAssistantServiceTools(ctx(),runner);
 const agents=out(await tools.find(t=>t.name==="taskflow_agents")!.execute("agent-list",{}));
 expect(agents.доступные_вызовы).toEqual(expect.arrayContaining([expect.objectContaining({role_key:"researcher"})]));
 expect(agents.доступные_вызовы.map((r:any)=>r.role_key)).not.toContain("secretary");
 expect(agents.участники).toEqual(expect.arrayContaining([expect.objectContaining({role_key:"researcher"})]));
 const call=tools.find(t=>t.name==="taskflow_call_role")!;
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

it("direct role call reaches the actual child-room runner and its result is readable",async()=>{
 const {pendingRoleCallRuns}=await import("../src/runtime/roleCallTool.js");
 const routes=await import("../src/routes/chats.js");
 const delivery=vi.spyOn(routes,"recoverAgentDelivery").mockResolvedValue(undefined as any);
 const runner=vi.fn(async()=>({text:"Вывод исследователя: проверенный результат.",sessionId:"fake-child-session"}));
 try{
  const tools=scopedAssistantServiceTools(ctx(),runner);
  const started=await tools.find(t=>t.name==="taskflow_call_role")!.execute("child-call",{role:"researcher",question:"Проверь репозиторий и сделай вывод"});
  expect(started.details.started).toBe(true);
  await pendingRoleCallRuns();
  expect(runner).toHaveBeenCalledTimes(1);
  const child=out(await tools.find(t=>t.name==="taskflow_chat_read")!.execute("read-child",{chat_id:started.details.room_chat_id}));
  expect(child.state).toBe("finished");
  expect(JSON.stringify(child.messages)).toContain("проверенный результат");
  expect(db.prepare("SELECT 1 FROM chat_message_queue WHERE chat_id=? AND role_id=? AND delivery_id LIKE 'subagent:%'").get(chatId,"u-secretary")).toBeTruthy();
 }finally{delivery.mockRestore();}
});
