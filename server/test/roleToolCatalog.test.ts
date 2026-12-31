import { Type } from "typebox";
import { assistantChatReadStarter, assistantToolFamilies } from "../src/runtime/assistantToolFamilies.js";
import { assistantGitHubTool } from "../src/runtime/assistantGitHub.js";
import { installProviderDiagnostics, registerProviderSession } from "../src/runtime/providerDiagnostics.js";
import {beforeAll,it,expect,vi} from "vitest";
import db,{migrate} from "../src/db.js";
import {runMigrations} from "../src/migrations.js";
import {seedRoleAccounts} from "./helpers/seedOwner.js";
import {allRoles} from "../src/roleRouting.js";
import {buildRoleToolCatalog,installNativeToolCore,installNativeToolSchemas,roleToolUiNames,toolCategoriesFor,TOOL_GROUPS} from "../src/runtime/roleToolCatalog.js";
import {setSetting,resetSetting} from "../src/lib/serverSettings.js";
import {onDemandScopeKey,rememberOnDemandTool} from "../src/runtime/nativeToolLoader.js";
import {secretaryThings3Tools} from "../src/runtime/secretaryThings3Tools.js";
beforeAll(()=>{migrate();runMigrations();seedRoleAccounts(db);});
const decode=(r:any)=>JSON.parse(r.content[0].text);
/** Legacy-шлюз operation/arguments — через настройку сервера. */
function withLegacyGateway<T>(run:()=>T):T{
 setSetting("pi_legacy_taskflow_gateway",true,"test");
 try{return run();}finally{resetSetting("pi_legacy_taskflow_gateway","test");}
}
const legacyCatalog=(opts:Parameters<typeof buildRoleToolCatalog>[0],adapters:Parameters<typeof buildRoleToolCatalog>[1]=[])=>withLegacyGateway(()=>buildRoleToolCatalog(opts,adapters));
/** Живая сессия в тесте: активный набор видят и загрузчик, и обработчик. */
function fakeSession(){
 let active:string[]=[];
 return {
  getActiveToolNames:()=>[...active],
  setActiveToolsByName:(names:string[])=>{active=[...new Set(names)];},
  names:()=>[...active],
 };
}
/** Операция в реестре роли, но не в активном наборе (ядро + загрузчик). */
const inactiveTarget=(catalog:any)=>catalog.registeredNames.find((name:string)=>name!=="taskflow_tools"&&!catalog.activeNames.includes(name))!;
it("every configured role exposes native schemas from the common registry in chat/work/discussion",()=>{
 for(const role of allRoles()){
  const make=(mode:string,extra:any={})=>buildRoleToolCatalog({role:role.key,mode,runId:"test",...extra});
  const chat=make("work",{chatId:"chat",messageId:"msg"});
  const work=make("work",{taskId:"task",subtaskId:"slot"});
  const discussion=make("discussion",{taskId:"task",subtaskId:"slot",chatId:"chat",messageId:"msg"});
  for(const c of [chat,work,discussion]){
   expect(c.activeNames).not.toContain("taskflow");
    // Активны группы, отдельные операции и пакетный вызов; прежние имена — в реестре.
    expect(c.activeNames).toContain("taskflow_batch");
    expect(c.activeNames).toContain("taskflow_tools");
    expect(c.activeNames.length).toBeLessThan(c.registeredNames.length);
   expect(c.registeredNames).toEqual(c.customTools.filter(t=>t.name!=="taskflow").map(t=>t.name));
   expect(new Set(c.operations.map(t=>t.name)).size).toBe(c.operations.length);
  }
  expect(chat.registeredNames).toContain("taskflow_chat_read");
  expect(work.registeredNames).not.toContain("taskflow_chat_read");
 }
});
it("secretary chat keeps each Things 3 operation once alongside the rest of her catalog",()=>{
 const things3=secretaryThings3Tools({role:"secretary",chatId:"chat",messageId:"message"});
 const chat=buildRoleToolCatalog({role:"secretary",mode:"work",runId:"test",chatId:"chat",messageId:"message"},things3);
 expect(chat.operations.filter(t=>t.name==="things_complete")).toHaveLength(1);
 expect(chat.operations.some(t=>t.name==="taskflow_task")).toBe(true);
 const work=buildRoleToolCatalog({role:"secretary",mode:"work",runId:"test",taskId:"task"});
 expect(work.operations.filter(t=>t.name==="things_complete")).toHaveLength(1);
 expect(work.operations.some(t=>t.name==="taskflow_things3")).toBe(false);
});
it("ordinary role cannot start card work from chat execution mode",async()=>{
 const c=legacyCatalog({role:"builder",mode:"work",runId:"test",chatId:"chat",messageId:"msg"});
 const gateway=c.customTools.find((t:any)=>t.name==="taskflow")!;
 const result=decode(await gateway.execute("x",{action:"invoke",operation:"taskflow_plan_request",version:1,arguments:{}}));
 expect(result.ok).toBe(false);
 expect(c.registeredNames).not.toContain("taskflow_plan_request");
 expect(result.error.code).toBeTruthy();
});
it("missing message context is explained rather than silently removing attachment support",async()=>{
 const c=legacyCatalog({role:"builder",mode:"work",runId:"test",chatId:"attachment-chat"});
 const gateway=c.customTools.find((t:any)=>t.name==="taskflow")!;
 const result=decode(await gateway.execute("x",{action:"describe",operation:"taskflow_chat_attach_file"}));
 expect(result.data.restriction.code).toBe("CONTEXT_REQUIRED");
});
it("отказ «инструмент не подключён» не роняет ход и пишет отдельный код аудита",()=>{
 const catalog=buildRoleToolCatalog({role:"builder",mode:"work",runId:"not-connected"});
 const target=inactiveTarget(catalog);
 const before=db.prepare("SELECT COUNT(*) AS n FROM role_tool_audit WHERE error_code='TOOL_NOT_CONNECTED'").get() as {n:number};
 // Pi отвечает «Tool X not found», когда операция не подключена к сессии.
 const stopped=catalog.onToolExecutionEnd({type:"tool_execution_end",toolCallId:"missing-1",toolName:target,isError:true,result:{content:[{type:"text",text:`Tool ${target} not found`}]}});
 expect(stopped).toBe(false);
 const rows=db.prepare("SELECT operation FROM role_tool_audit WHERE error_code='TOOL_NOT_CONNECTED' ORDER BY rowid DESC").all() as any[];
 expect(rows.length).toBe(before.n+1);
 expect(rows[0].operation).toBe(target);
 // Неверным вызовом это не считается — иначе три отказа роняли ход роли.
 const invalid=db.prepare("SELECT COUNT(*) AS n FROM role_tool_audit WHERE run_id='not-connected' AND error_code='INVALID_ARGUMENTS'").get() as {n:number};
 expect(invalid.n).toBe(0);
});
it("отказ самого сервера (уточнение посреди хода, режим планирования) не считается неверным вызовом",()=>{
 const catalog=buildRoleToolCatalog({role:"builder",mode:"work",runId:"server-refusal"});
 const target=catalog.registeredNames.find((name:string)=>name!=="taskflow_tools")!;
 const reasons=[
  "Действие не начато: поступило уточнение. Сначала учти новое сообщение, затем заново выбери нужные действия.",
  "Планирование: разрешены только инструменты чтения. Для выполнения выберите режим Работа.",
 ];
 for(let i=0;i<4;i++){
  const text=reasons[i%2];
  expect(catalog.onToolExecutionEnd({type:"tool_execution_end",toolCallId:"refused-"+i,toolName:target,isError:true,result:{content:[{type:"text",text}]}})).toBe(false);
 }
 const invalid=db.prepare("SELECT COUNT(*) AS n FROM role_tool_audit WHERE run_id=? AND error_code=?").get("server-refusal","INVALID_ARGUMENTS") as {n:number};
 expect(invalid.n).toBe(0);
 // P0 карточки e73e7314: отказ сервера остаётся в учёте, но своим кодом —
 // по нему видно, что роль ждала зря, и что аргументы тут ни при чём.
 const codes=db.prepare("SELECT error_code, COUNT(*) AS n FROM role_tool_audit WHERE run_id=? GROUP BY error_code").all("server-refusal") as Array<{error_code:string;n:number}>;
 const codeOf=(c:string)=>codes.find(r=>r.error_code===c)?.n ?? 0;
 expect(codeOf("STEERING_REFUSAL")).toBe(2);
 expect(codeOf("PLANNING_REFUSAL")).toBe(2);
});
it("действие в чате пишется событием с областью chat и id чата",async()=>{
 const c=legacyCatalog({role:"builder",mode:"work",runId:"chat-action",chatId:"chat-x",messageId:"msg-x"});
 const gateway=c.customTools.find((t:any)=>t.name==="taskflow")!;
 const out=(await gateway.execute("e",{action:"invoke",operation:"taskflow_plan_read",version:1,arguments:{}})) as any;
 expect(out).toBeTruthy();
 const rows=db.prepare("SELECT scope, item_id, outcome FROM role_tool_audit WHERE run_id=? ORDER BY rowid DESC LIMIT 1").get("chat-action") as any;
 expect(rows.scope).toBe("chat");
 expect(rows.item_id).toBe("chat-x");
 // Исход любой (в чате операция может быть ограничена режимом) — важно, что
 // событие действия есть и у чата: раньше чатовые действия не имели ни
 // области, ни элемента, и метрика по ним не считалась.
 expect(["ok","error","repaired"]).toContain(rows.outcome);
});
it("успешное действие роли пишет событие с областью, элементом и длительностью",async()=>{
 const c=buildRoleToolCatalog({role:"builder",mode:"work",runId:"action-event",taskId:"task-ae",subtaskId:"slot-ae"});
 const rules=c.customTools.find((t:any)=>t.name==="taskflow_rules");
 expect(rules).toBeTruthy();
 await (rules as any).execute("call-ae",{});
 const row=db.prepare("SELECT scope, item_id, outcome, error_code, duration_ms FROM role_tool_audit WHERE run_id=? ORDER BY rowid DESC LIMIT 1").get("action-event") as any;
 expect(row.outcome).toBe("ok");
 expect(row.error_code).toBeNull();
 expect(row.scope).toBe("task");
 expect(row.item_id).toBe("slot-ae");
 expect(typeof row.duration_ms).toBe("number");
});
it("автоподключение возвращает операцию в активный набор",()=>{
 const catalog=buildRoleToolCatalog({role:"builder",mode:"work",runId:"auto-connect"});
 const target=inactiveTarget(catalog);
 const session=fakeSession();
 catalog.attachSession(session);
 catalog.onToolExecutionEnd({type:"tool_execution_end",toolCallId:"missing-2",toolName:target,isError:true,result:{content:[{type:"text",text:`Tool ${target} not found`}]}});
 expect(session.names()).toContain(target);
});
it("подключённая по требованию операция снова активна в новом ходе",()=>{
 const first=buildRoleToolCatalog({role:"builder",mode:"work",runId:"session-on-demand",chatId:"chat-on-demand",messageId:"msg"});
 const target=inactiveTarget(first);
 const session=fakeSession();
 first.attachSession(session);
 first.onToolExecutionEnd({type:"tool_execution_end",toolCallId:"missing-3",toolName:target,isError:true,result:{content:[{type:"text",text:`Tool ${target} not found`}]}});
 // Новый ход — новая сессия Pi и новый каталог той же роли и чата.
 const next=buildRoleToolCatalog({role:"builder",mode:"work",runId:"session-on-demand",chatId:"chat-on-demand",messageId:"msg"});
 const nextSession=fakeSession();
 installNativeToolCore(nextSession,next,[]);
 expect(nextSession.names()).toContain(target);
});
it("one adapter appears through the same catalog in every entry point",async()=>{
 const execute=vi.fn(async()=>({content:[{type:"text",text:"status"}]}));
 for(const mode of ["work","discussion","plan"]){
  const c=buildRoleToolCatalog({role:"infra_engineer",mode,runId:"test"},[{name:"mcp__infra__probe",description:"infra status",parameters:{type:"object"},execute}]);
  const probe=c.customTools.find((t:any)=>t.name==="mcp__infra__probe")!;
  const raw=await probe.execute("x",{});
  expect(raw.content[0].text).toBe("status");
 }
 expect(execute).toHaveBeenCalledTimes(3);
});
// D1 карточки e73e7314: текст «not found» в ответе операции — не признак
// неподключённой операции. «task not found» — настоящая ошибка аргументов,
// и по ней ход обязан остановиться, как у любого третьего неверного вызова.
it("настоящая ошибка аргументов со словами «not found» считается неверным вызовом и останавливает ход",()=>{
 const catalog=buildRoleToolCatalog({role:"builder",mode:"work",runId:"real-not-found",taskId:"task-rnf",subtaskId:"slot-rnf"});
 const target="taskflow_task";
 const refuse=(callId:string)=>catalog.onToolExecutionEnd({type:"tool_execution_end",toolCallId:callId,toolName:target,isError:true,result:{content:[{type:"text",text:"404: task not found"}]}});
 expect(refuse("rnf-1")).toBe(false);
 const row=db.prepare("SELECT error_code FROM role_tool_audit WHERE run_id='real-not-found' ORDER BY rowid DESC LIMIT 1").get() as {error_code:string};
 expect(row.error_code).toBe("INVALID_ARGUMENTS");
 expect(refuse("rnf-2")).toBe(false);
 // Третий такой же отказ одной операции — стоп хода (правило владельца).
 expect(refuse("rnf-3")).toBe(true);
});
// Та же граница в нативном исполнении: служебный отказ (закрытый чек-лист)
// ход не роняет, сколько бы раз он ни пришёл.
it("три служебных отказа подряд не останавливают ход",()=>{
 const catalog=buildRoleToolCatalog({role:"builder",mode:"work",runId:"service-3",taskId:"task-s3",subtaskId:"slot-s3"});
 const refuse=(callId:string)=>catalog.onToolExecutionEnd({type:"tool_execution_end",toolCallId:callId,toolName:"taskflow_task",isError:true,result:{content:[{type:"text",text:"Чек-лист прошлого поручения закрыт — действие отклонено"}]}});
 for(let i=0;i<5;i++)expect(refuse("s3-"+i)).toBe(false);
 const codes=db.prepare("SELECT DISTINCT error_code FROM role_tool_audit WHERE run_id='service-3'").all() as Array<{error_code:string}>;
 expect(codes.map(r=>r.error_code)).toContain("CHAT_PLAN_CLOSED");
});

it("session catalogs separate chat and card tools before grouping and loading",()=>{
 const chat=buildRoleToolCatalog({role:"builder",mode:"work",runId:"profile-chat",chatId:"chat-profile"});
 const card=buildRoleToolCatalog({role:"builder",mode:"work",runId:"profile-card",taskId:"task-profile",subtaskId:"slot-profile"});
 for(const name of ["taskflow_task","taskflow_subtask_done","taskflow_comment"]){
  expect(chat.registeredNames,name).not.toContain(name);
  expect(card.registeredNames,name).toContain(name);
 }
 expect(chat.activeNames).not.toContain("taskflow_tasks");
 expect(chat.activeNames).not.toContain("taskflow_step");
 expect(chat.activeNames).not.toContain("taskflow_plans");
 for(const name of ["taskflow_thread_send","taskflow_chat_read","taskflow_work_item_submit","taskflow_delegate","taskflow_ask_user_question"]){
  expect(card.registeredNames,name).not.toContain(name);
 }
 expect(card.activeNames).not.toContain("taskflow_chats");
 for(const c of [chat,card])for(const name of ["taskflow_doc_read","taskflow_recall","taskflow_work_plan"])expect(c.registeredNames).toContain(name);
});
it("only Secretary and Orchestrator keep card management in conversational sessions",()=>{
 for(const role of ["secretary","code_orchestrator"]){
  const c=legacyCatalog({role,mode:"work",runId:"manager-"+role,chatId:"manager-chat"});
  expect(c.registeredNames).toContain("taskflow_create_task");
  expect(c.context.authorize!("taskflow_create_task")).toBe(true);
 }
 const c=buildRoleToolCatalog({role:"researcher",mode:"work",runId:"plain-chat",chatId:"plain-chat"});
 expect(c.context.authorize!("taskflow_create_task")).toBe(false);
});
it("disabled operations cannot be restored by loader, batch, legacy gateway or stale activation memory",async()=>{
 const input={role:"builder",mode:"work",runId:"profile-stale",chatId:"profile-stale"};
 rememberOnDemandTool(onDemandScopeKey(input),"taskflow_subtask_done");
 const c=legacyCatalog(input),session=fakeSession();
 installNativeToolCore(session,c,[]);
 expect(session.names()).not.toContain("taskflow_subtask_done");
 expect(c.context.authorize!("taskflow_subtask_done")).toBe(false);
 const gateway=c.customTools.find(t=>t.name==="taskflow")!;
 expect(decode(await gateway.execute("profile-denied",{action:"invoke",operation:"taskflow_subtask_done",version:1,arguments:{}})).ok).toBe(false);
 const batch=c.customTools.find(t=>t.name==="taskflow_batch")!;
 expect((await batch.execute("profile-batch",{ops:[{action:"subtask_done",args:{}}]})).content[0].text).toContain("Нет операции");
 c.onToolExecutionEnd({type:"tool_execution_end",toolCallId:"profile-old",toolName:"taskflow_subtask_done",isError:true,result:{content:[{type:"text",text:"Tool taskflow_subtask_done not found"}]}});
 expect(session.names()).not.toContain("taskflow_subtask_done");
});
it("activation memory is isolated by session, slot and mode",()=>{
 const base={role:"builder",taskId:"t",subtaskId:"slot-a",mode:"work",runId:"session-a"};
 const key=onDemandScopeKey(base);
 expect(onDemandScopeKey({...base,subtaskId:"slot-b"})).not.toBe(key);
 expect(onDemandScopeKey({...base,runId:"session-b"})).not.toBe(key);
 expect(onDemandScopeKey({...base,mode:"task_discussion"})).not.toBe(key);
 expect(onDemandScopeKey({...base,sessionId:"stable-session",runId:"turn-a"})).toBe(onDemandScopeKey({...base,sessionId:"stable-session",runId:"turn-b"}));
});

it("role capabilities screen shows both chat and card capabilities",()=>{
 const names=roleToolUiNames("builder");
 expect(names).toContain("taskflow_chats");
 expect(names).toContain("taskflow_step");
});

it("category overflow keeps one other entry and every available operation",()=>{
 const names=[...Object.values(TOOL_GROUPS).flatMap(spec=>spec.ops.map(op=>"taskflow_"+op)),"web_search","taskflow_weather",...Array.from({length:60},(_,i)=>"custom_"+i)];
 const categories=toolCategoriesFor(names);
 expect(categories.length).toBeLessThanOrEqual(10);
 expect(new Set(categories.map(c=>c.id)).size).toBe(categories.length);
 expect(categories.flatMap(c=>c.names).sort()).toEqual([...new Set(names)].sort());
});

it("secretary gets working Mac host tools in chat alongside ordinary tools",async()=>{
 const c=buildRoleToolCatalog({role:"secretary",mode:"work",runId:"ordinary-tools",chatId:"chat-secretary"});
 expect(c.registeredNames.some(name=>name==="taskflow_hosts" || name==="taskflow_host" || name.startsWith("taskflow_host_"))).toBe(true);
 expect(c.registeredNames).toEqual(expect.arrayContaining(["taskflow_project_run","taskflow_diagnose","taskflow_logs"]));
 expect(c.activeNames).toEqual(expect.arrayContaining(["taskflow_host","taskflow_hosts","taskflow_host_read","taskflow_host_grep","taskflow_project_run","taskflow_diagnose","taskflow_logs"]));
 const loader=c.customTools.find(tool=>tool.name==="taskflow_tools")!;
 const session=fakeSession();installNativeToolCore(session,c,["bash","read","write","edit","grep","find","ls"]);
 const result=decode(await loader.execute("load-host",{names:["taskflow_host_ls"]}));
 expect(result.unknown).not.toContain("taskflow_host_ls");
 expect(session.names()).toEqual(expect.arrayContaining(["bash","read","write","edit","grep","find","ls"]));
 const builder=buildRoleToolCatalog({role:"builder",mode:"work",runId:"ordinary-tools-builder"});
 expect(builder.registeredNames).toContain("taskflow_hosts");
 expect(builder.registeredNames).not.toContain("taskflow_project_run");
});

it.each(["openai-completions","anthropic-messages"] as const)("serializes the Assistant's discovered catalog through real Pi / %s",async api=>{
 const {ModelRuntime}=await import("@earendil-works/pi-coding-agent");
 const runtime=await ModelRuntime.create({modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});
 runtime.registerProvider("catalog-probe",{api,baseUrl:"https://example.invalid/v1",apiKey:"test-key-only",
  models:[{id:"probe",name:"probe",reasoning:false,input:["text"],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:32000,maxTokens:100}]});
 const catalog=buildRoleToolCatalog({role:"secretary",mode:"work",runId:api,chatId:"catalog-probe",messageId:"probe"},[assistantGitHubTool()]);
 const execute=vi.fn(async()=>({content:[]}));
 const read={name:"read",description:"Read",parameters:Type.Object({path:Type.String()}),execute};
 const readMany={name:"read_many",description:"Read many",parameters:Type.Object({files:Type.Array(Type.Object({path:Type.String()}))}),execute};
 const source=[read,readMany,...catalog.customTools];
 const pilot=assistantToolFamilies(source);
 const replaced=new Set(pilot.groups.map(tool=>tool.name));
 const tools=[...source.filter(tool=>!replaced.has(tool.name)),...pilot.groups];
 const session=Object.assign(fakeSession(),{subscribe:vi.fn(),agent:{onPayload:undefined as any}});
 installNativeToolCore(session,catalog,[...availableNames(tools,"read","taskflow_skill"),...assistantChatReadStarter(pilot)]);
 installNativeToolSchemas(session,catalog,tools);
 const requested=new Set<string>(assistantChatReadStarter(pilot));
 const sessionId="whole-catalog-"+api;
 registerProviderSession(sessionId,{role:"secretary",origin:"chat"},requested,true);
 catalog.loader.configureDiscovery(tools,names=>names.forEach(name=>requested.add(name)),pilot.visible);
 let payload:any;
 const network=vi.fn<typeof fetch>(async(_url,init)=>{
   payload=JSON.parse(String(init?.body));
   return new Response("data: [DONE]\n\n",{headers:{"Content-Type":"text/event-stream"}});
 });
 installProviderDiagnostics(runtime,{emit:()=>{},fetch:network});
 const request=async()=>{
   await runtime.completeSimple(runtime.getModel("catalog-probe","probe")!,
    {tools,messages:[{role:"user",content:"Покажи инструменты",timestamp:Date.now()}]},
    {sessionId,maxRetries:0,onPayload:session.agent.onPayload});
   expect(payload).toBeDefined();
   return new Map<string,any>(payload.tools.map((tool:any)=>[tool.name??tool.function.name,tool.input_schema??tool.function.parameters]));
 };
 expect([...await request()].map(([name])=>name).sort()).toEqual(["taskflow_ask_user_question","taskflow_diagnose","taskflow_do","taskflow_logs","taskflow_project_run","taskflow_recall","taskflow_skill","taskflow_tools"]);
 const names=decode(await catalog.loader.tool.execute("list",{})).tools as string[];
 expect(names).toEqual(expect.arrayContaining(["taskflow_github","taskflow_plan","taskflow_skill","things","apple_calendar","apple_reminders","read"]));
 expect(names).not.toContain("read_many");
 await catalog.loader.tool.execute("activate",{names});
 const wire=await request();
 for(const name of names) expect(wire.get(name),name).toMatchObject({type:"object"});
 expect(wire.get("taskflow_task")?.properties).toHaveProperty("action");
 expect(wire.get("read")?.properties).toHaveProperty("paths");
});

function availableNames(tools: {name:string}[],...names:string[]):string[]{
 return names.filter(name=>tools.some(tool=>tool.name===name));
}

it("advertises canonical delegation names without legacy duplicate tools",()=>{
 const catalog=buildRoleToolCatalog({role:"secretary",mode:"work",runId:"rename",chatId:"parent",messageId:"message"});
 const names=catalog.operations.map(tool=>tool.name);
 expect(names).toContain("taskflow_delegate");expect(names).toContain("taskflow_delegate_steer");
 expect(names).not.toContain("taskflow_call_role");expect(names).not.toContain("taskflow_call_role_steer");
});

it("native T3 metadata is forwarded only through the typed allowlist",async()=>{
 const link={hostId:"vm",threadId:"taskflow:thread:"+"a".repeat(64),delegationId:"t3:"+"b".repeat(64),providerInstanceId:"pi",model:"fixture",status:"completed",parentChatId:"parent-fixture",childThreadId:"taskflow:thread:"+"a".repeat(64)};
 const adapter={name:"taskflow_t3_delegation_status",description:"T3 status",parameters:Type.Object({}),execute:async()=>({content:[],details:{...link,secret:"synthetic-not-forwarded"}})};
 const catalog=buildRoleToolCatalog({role:"secretary",mode:"work",runId:"typed-link",chatId:"parent-fixture",messageId:"message"},[adapter]);
 const result:any=await catalog.customTools.find(tool=>tool.name===adapter.name)!.execute("typed",{});
 expect(result.details).toEqual({operation:adapter.name,...link});expect(result.details).not.toHaveProperty("secret");
});
