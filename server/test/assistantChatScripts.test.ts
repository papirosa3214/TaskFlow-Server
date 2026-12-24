import {execFileSync} from "node:child_process";
import {mkdir,mkdtemp,realpath,rm,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {expect,it,vi} from "vitest";

it.skipIf(process.platform!=="linux")("uses real Pi tools for source and typed project execution in the Assistant chat",async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),"tf-source-wire-")));
 const roleDir=join(root,"roles","secretary"), projects=join(root,"projects"), project=join(projects,"fixture");
 await Promise.all([mkdir(roleDir,{recursive:true}),mkdir(project,{recursive:true})]);
 const name="TaskCardContent.swift", answer="Содержимое контрольного файла прочитано.";
 await Promise.all([
  ...["ROLE.md","AGENTS.md","SYSTEM.md"].map(n=>writeFile(join(roleDir,n),"")),
  writeFile(join(project,name),"search-marker only a match\nnot-in-search-output\n"),
  writeFile(join(project,"preview.mjs"),'console.log("PREVIEW_FIXTURE",process.cwd());\n'),
 ]);
 execFileSync("/usr/bin/git",["init","-q","-b","fixture-branch"],{cwd:project});
 execFileSync("/usr/bin/git",["-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture","--allow-empty"],{cwd:project});
 vi.stubEnv("TASKFLOW_ROLES_DIR",join(root,"roles"));
 vi.stubEnv("TASKFLOW_PROJECTS_ROOT",projects);
 vi.stubEnv("OPENCODE_API_KEY","synthetic-only-no-real-account");
 const {default:db}=await import("../src/db.js");
 const {buildApp}=await import("../src/index.js");
 const judge=await import("../src/runtime/chatReviewerModel.js");
 const quick=await import("../src/lib/chatReplySuggestions.js");
 vi.spyOn(judge,"completeLocalChatReview").mockResolvedValue({stopReason:"stop",content:[{type:"text",text:'{"verdict":"PASS","reason":"Искусственная проверка"}'}]});
 vi.spyOn(quick,"completeChatReplySuggestions").mockResolvedValue();
 const {SettingsManager}=await import("@earendil-works/pi-coding-agent");
 const sessionSettings=vi.spyOn(SettingsManager,"inMemory");
 const seen:any[]=[];
 const stub=vi.fn<typeof fetch>(async(input,init)=>{
  const req=new Request(input,init);
  if(req.method!=="POST"||!new URL(req.url).pathname.endsWith("/chat/completions"))throw new Error("Non-fixture HTTP denied");
  const body=await req.json();
  if(body.model!=="deepseek-v4.1-flash")throw new Error("Only synthetic OpenCode Go endpoint");
  seen.push(body);
  const step=seen.length;
  const tool=(name:string,args:unknown)=>({tool_calls:[{index:0,id:"fixture_"+step,type:"function",function:{name,arguments:JSON.stringify(args)}}]});
  let delta;
  if(step===1)delta=tool("grep",{pattern:"search-marker",literal:true,limit:10});
  else if(step===2)delta=tool("taskflow_tools",{names:["taskflow_script","bash"]});
  else if(step===3){
   const evidence=body.messages.find((m:any)=>m.role==="tool")?.content;
   const file_id=JSON.stringify(evidence)?.match(/file_[a-f0-9]{12}/)?.[0];
   delta=tool("read",{file_id:file_id??"missing-ref",offset:2,limit:1});
  }else if(step===4)delta=tool("taskflow_script",{operation:"grep",path:".",pattern:"search-marker",glob:"*.swift",context:1,limit:3});
  else if(step===5)delta=tool("taskflow_script",{operation:"locate_project",project:"fixture"});
  else if(step===6)delta=tool("taskflow_script",{operation:"jq",program:".numbers | map(. * 2) # private-code-marker",input:{numbers:[3,7],private:"private-input-marker"}});
  else if(step===7)delta=tool("taskflow_project_run",{action:"run",recipe:"preview"});
  else if(step===8){
   await new Promise(resolve=>setTimeout(resolve,300));
   delta=tool("taskflow_project_run",{action:"check"});
  }
  else if(step===9)delta={content:answer};
  else throw new Error("Unexpected request after two tools");
  const event={id:"synthetic-"+step,object:"chat.completion.chunk",created:1,model:body.model,
   choices:[{index:0,delta,finish_reason:step<9?"tool_calls":"stop"}]};
  return new Response("data: "+JSON.stringify(event)+"\n\ndata: [DONE]\n\n",{headers:{"content-type":"text/event-stream"}});
 });
 vi.stubGlobal("fetch",stub);
 const app=await buildApp();
 try{
  const headers={authorization:"Bearer "+app.jwt.sign({id:"u1"})};
  const created=await app.inject({method:"POST",url:"/api/threads/with-role",headers,payload:{role_id:"u-secretary"}});
  expect(created.statusCode,created.body).toBe(200);
  const chat=created.json().chat.id;
  db.prepare("UPDATE chats SET workspace='fixture' WHERE id=?").run(chat);
  const res=await app.inject({method:"POST",url:"/api/threads/"+chat+"/messages",headers,
    payload:{text:"Проверь строку сразу под search-marker.",model:"opencode-go/deepseek-v4.1-flash"}});
  expect(res.statusCode,res.body).toBe(200);
  const trigger=res.json().id??res.json().message.id;
  const reply=await vi.waitFor(()=>{
   const row=db.prepare("SELECT text FROM chat_messages WHERE chat_id=? AND from_user_id='u-secretary' AND reply_to_message_id=?").get(chat,trigger) as {text:string}|undefined;
   expect(row).toBeDefined();
   return row!.text;
  },{timeout:8000,interval:75});
  expect(reply).toContain(answer);
  expect(seen).toHaveLength(9);
  expect(sessionSettings).toHaveBeenCalledWith(expect.objectContaining({retry:{enabled:false,maxRetries:0}}));
  expect(seen[0].tools.map((m:any)=>m.function.name).sort()).toEqual(["grep","read","taskflow_ask_user_question","taskflow_diagnose","taskflow_do","taskflow_logs","taskflow_project_run","taskflow_recall","taskflow_skill","taskflow_tools"]);
  const tools=seen[1].tools.map((m:any)=>m.function);
  expect(tools.find((t:any)=>t.name==="read")?.parameters.properties.file_id).toBeTruthy();
  const output=(n:number)=>JSON.stringify(seen[n].messages.findLast((m:any)=>m.role==="tool"));
  expect(output(1)).toMatch(/file_[a-f0-9]{12} TaskCardContent.swift: 1/);
  expect(output(1)).not.toContain("not-in-search-output");
  expect(output(3)).toContain("not-in-search-output");
  expect(tools.some((t:any)=>t.name==="bash")).toBe(false);
  expect(tools.some((t:any)=>t.name==="taskflow_diagnose")).toBe(true);
  expect(tools.some((t:any)=>t.name==="taskflow_logs")).toBe(true);
  expect(tools.some((t:any)=>t.name==="taskflow_project_run")).toBe(true);
  expect(output(4)).toContain("not-in-search-output");
  expect(output(4)).toContain("start_line");
  expect(output(5)).toContain("fixture-branch");
  expect(output(5)).toContain("dirty");
  expect(output(6)).toContain("[6,14]");
  const row=db.prepare("SELECT steps FROM chat_messages WHERE chat_id=? AND from_user_id='u-secretary' AND reply_to_message_id=?").get(chat,trigger) as {steps:string};
  const saved=JSON.parse(row.steps);
  const steps=Array.isArray(saved)?saved:saved.items;
  const scripts=steps.filter((step:any)=>step.tool==="taskflow_script");
  expect(scripts).toHaveLength(3);
  expect(scripts[0]).toMatchObject({detail:"Найти совпадения в файлах",status:"done"});
  expect(scripts[1]).toMatchObject({detail:"Найти рабочую копию проекта",status:"done"});
  expect(scripts[2]).toMatchObject({detail:"Обработать данные скриптом",status:"done"});
  expect(scripts[2].args).toBeUndefined();
  expect(scripts[2].started_at).toBeTruthy();
  expect(scripts[2].ended_at).toBeTruthy();
  expect(JSON.parse(scripts[2].output)).toMatchObject({operation:"jq",items:[6,14],total:2,truncated:false});
  expect(JSON.stringify(scripts)).not.toMatch(/private-(?:input|code)-marker/);
  const usage=db.prepare("SELECT operation,outcome,duration_ms FROM role_tool_audit WHERE item_id=? AND tool='taskflow_script'").all(chat);
  expect(usage).toEqual(expect.arrayContaining([
   {operation:"locate_project",outcome:"ok",duration_ms:expect.any(Number)},
   {operation:"jq",outcome:"ok",duration_ms:expect.any(Number)},
  ]));
  expect(output(8)).toContain("PREVIEW_FIXTURE "+project);
 }finally{await app.close();vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();await rm(root,{recursive:true,force:true});}
},30000);

it.skipIf(process.platform!=="linux")("isolates script environment and rejects invalid or oversized input",async()=>{
 const {runAssistantFilter}=await import("../src/runtime/assistantChatScripts.js");
 await expect(runAssistantFilter("env",null)).resolves.toBe(JSON.stringify({PWD:"/tmp"}));
 await expect(runAssistantFilter('include "host-only-fixture"; .',null)).rejects.toThrow("Скрипт jq не выполнен");
 await expect(runAssistantFilter(".", "x".repeat(65537))).rejects.toThrow("64 КиБ");
 const controller=new AbortController();
 controller.abort();
 await expect(runAssistantFilter(".", 1, controller.signal)).rejects.toMatchObject({name:"AbortError"});
});

it("does not search other projects when a workspace is selected or missing",async()=>{
 const {assistantScriptTools}=await import("../src/runtime/assistantChatScripts.js");
 const projects=vi.fn(()=>[{name:"Other",git:true,copy:false}]);
 const scoped=assistantScriptTools([],{
   root:"/not-used",projects,workspace:{name:"Selected",cwd:"/not-used",branch:null},unavailable:false,
 }).at(-1)!;
 await expect(scoped.execute("scope",{operation:"locate_project",project:"Other"})).resolves.toMatchObject({
   content:[{text:expect.stringContaining('"status":"not_found"')}],
 });
 const unavailable=assistantScriptTools([],{root:"/not-used",projects,unavailable:true}).at(-1)!;
 await expect(unavailable.execute("scope",{operation:"locate_project",project:"Other"})).rejects.toThrow("доступного проекта");
 expect(projects).not.toHaveBeenCalled();
});

it("keeps refs and line numbers in bounded search and read summaries",async()=>{
 const {assistantScriptBrief}=await import("../src/runtime/assistantScriptBrief.js");
 const hits=Array.from({length:50},(_,i)=>({path:"web/reader.mjs",file_id:"file_abcdef123456",line:i+1,snippet:"русский\n\t\"".repeat(90)}));
 const search=assistantScriptBrief("jq",[{matches:hits}]);
 const found=JSON.parse(search);
 expect(search.length).toBeLessThanOrEqual(1100);
 expect(found).toMatchObject({total:50,truncated:true});
 expect(found.shown).toBeGreaterThan(0);
 expect(found.items[0]).toMatchObject({path:"web/reader.mjs",file_id:"file_abcdef123456",line:1});
 const read=JSON.parse(assistantScriptBrief("jq",[{path:"web/reader.mjs",file_id:"file_abcdef123456",start_line:40,lines:hits}]));
 expect(read.source).toEqual({path:"web/reader.mjs",file_id:"file_abcdef123456",start_line:40});
 expect(read.items).toHaveLength(read.shown);
 expect(JSON.parse(assistantScriptBrief("jq",[]))).toEqual({operation:"jq",total:0,shown:0,truncated:false,items:[]});
});

it("does not register Bash even when a project is selected",async()=>{
 const {assistantScriptTools}=await import("../src/runtime/assistantChatScripts.js");
 const bash={name:"bash",description:"Shell",parameters:{type:"object"},execute:vi.fn()};
 const scope={root:"/projects",projects:()=>[],unavailable:false,workspace:{name:"Web",cwd:"/projects/Web",branch:null}};
 expect(assistantScriptTools([bash],scope).map(t=>t.name)).toEqual(["taskflow_script"]);
});
