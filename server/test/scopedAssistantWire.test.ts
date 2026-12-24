import {execFileSync} from "node:child_process";
import {mkdir,mkdtemp,realpath,rm,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {expect,it,vi} from "vitest";

it.skipIf(process.platform!=="linux")("real ordinary chat sends scoped Pi tools and separate MCP, no old hub, applies without confirmation",async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),"tf-source-wire-")));
 const roleDir=join(root,"roles","secretary"), projects=join(root,"projects"), project=join(projects,"fixture");
 await Promise.all([mkdir(roleDir,{recursive:true}),mkdir(projects,{recursive:true})]);
 const origin=join(root,"origin");await mkdir(origin);
 const name="TaskCardContent.swift", answer="Содержимое контрольного файла прочитано.";
 await Promise.all([
  ...["ROLE.md","AGENTS.md","SYSTEM.md"].map(n=>writeFile(join(roleDir,n),"")),
  writeFile(join(origin,name),"search-marker only a match\nnot-in-search-output\n"),
  writeFile(join(origin,"preview.mjs"),'console.log("PREVIEW_FIXTURE",process.cwd());\n'),
 ]);
 execFileSync("/usr/bin/git",["init","-q","-b","main"],{cwd:origin});
 execFileSync("/usr/bin/git",["add","."],{cwd:origin});
 execFileSync("/usr/bin/git",["-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture"],{cwd:origin});
 execFileSync("/usr/bin/git",["worktree","add","-b","roles/wire-fixture",project],{cwd:origin});
 vi.stubEnv("TASKFLOW_ROLES_DIR",join(root,"roles"));
 vi.stubEnv("TASKFLOW_PROJECTS_ROOT",projects);
 vi.stubEnv("OPENCODE_API_KEY","synthetic-only-no-real-account");
 const {default:db}=await import("../src/db.js");
 const {buildApp}=await import("../src/index.js");
 const judge=await import("../src/runtime/chatReviewerModel.js");
 const quick=await import("../src/lib/chatReplySuggestions.js");
 vi.spyOn(judge,"completeLocalChatReview").mockResolvedValue({stopReason:"stop",content:[{type:"text",text:'{"verdict":"PASS","reason":"Искусственная проверка"}'}]});
 vi.spyOn(quick,"completeChatReplySuggestions").mockResolvedValue();
 const graft=await import("../src/runtime/graftMcp.js");
 const {Type}=await import("typebox");
 const fakeMcp=vi.fn(async()=>({content:[{type:"text",text:"MCP fixture result"}]}));
 vi.spyOn(graft,"connectGraft").mockResolvedValue({tools:[{name:"graft_find",description:"Fixture search",parameters:Type.Object({query:Type.String()}),execute:fakeMcp}],close:async()=>{}});
 const {SettingsManager}=await import("@earendil-works/pi-coding-agent");
 const sessionSettings=vi.spyOn(SettingsManager,"inMemory");
 const seen:any[]=[];
 let sessionOnly=false;
 const stub=vi.fn<typeof fetch>(async(input,init)=>{
  const req=new Request(input,init);
  if(req.method!=="POST"||!new URL(req.url).pathname.endsWith("/chat/completions"))throw new Error("Non-fixture HTTP denied");
  const body=await req.json();
  if(body.model!=="deepseek-v4.1-flash")throw new Error("Only synthetic OpenCode Go endpoint");
  seen.push(body);
  const step=seen.length;
  const tool=(name:string,args:unknown)=>({tool_calls:[{index:0,id:"fixture_"+step,type:"function",function:{name,arguments:JSON.stringify(args)}}]});
  let delta;
  if(step===1)delta=sessionOnly?tool("write",{path:name,content:"search-marker\n"}):tool("read",{path:name});
  else if(step===2)delta=tool("bash",{command:"sed -i s/search-marker/replaced/ "+name});
  else if(step===3)delta=tool("taskflow_change_scope",{action:"apply"});
  else if(step===4)delta=tool("taskflow_integrations",{service:"graft",tool_name:"graft_find"});
  else if(step===5)delta=tool("taskflow_integration_call",{service:"graft",tool_name:"graft_find",arguments:{query:"marker"}});
  else if(step===6)delta=tool("taskflow_doc_write",{markdown:"# Fixture report\n\nChecked result",library_subfolder:"Knowledge Base"});
  else if(step===7){
   const result=JSON.parse(body.messages.findLast((m:any)=>m.role==="tool").content);
   delta=tool("taskflow_doc_read",{id:result.id});
  }
  else if(step===8)delta={content:answer};
  else throw new Error("Unexpected request");
  const event={id:"synthetic-"+step,object:"chat.completion.chunk",created:1,model:body.model,
   choices:[{index:0,delta,finish_reason:step<8?"tool_calls":"stop"}]};
  return new Response("data: "+JSON.stringify(event)+"\n\ndata: [DONE]\n\n",{headers:{"content-type":"text/event-stream"}});
 });
 vi.stubGlobal("fetch",stub);
 const app=await buildApp();
 try{
  const library=Number(db.prepare("INSERT INTO journal_folders(parent_id,name,position,is_kb_root) VALUES(NULL,'TaskFlow Library',0,1)").run().lastInsertRowid);
  db.prepare("INSERT INTO journal_folders(parent_id,name,position) VALUES(?,'Knowledge Base',0)").run(library);
  const headers={authorization:"Bearer "+app.jwt.sign({id:"u1"})};
  const created=await app.inject({method:"POST",url:"/api/threads/with-role",headers,payload:{role_id:"u-secretary"}});
  expect(created.statusCode,created.body).toBe(200);
  const chat=created.json().chat.id;
  const settingsUrl="/api/threads/"+chat+"/operation-confirmation";
  const workspaceUrl="/api/threads/"+chat+"/workspace";
  const plain=join(root,"plain");await mkdir(plain);await writeFile(join(plain,name),"search-marker only a match\n");
  vi.stubEnv("TASKFLOW_SCOPED_ASSISTANT_CHAT_ID","*");
  for(const [selection,folder] of [["fixture",project],[plain,plain],[null,null]] as const){
   sessionOnly=selection===null;
   seen.length=0;fakeMcp.mockClear();
   const selected=await app.inject({method:"PUT",url:workspaceUrl,headers,payload:{name:selection}});
   expect(selected.statusCode,selected.body).toBe(200);
   db.prepare("UPDATE chats SET kind='group' WHERE id=?").run(chat);
   const setting=await app.inject({method:"PUT",url:settingsUrl,headers,payload:{enabled:false}});
   expect(setting.statusCode,setting.body).toBe(200);
   expect(setting.json()).toEqual({confirm_operations:false,available:true,scope_active:selection!==null});
   const res=await app.inject({method:"POST",url:"/api/threads/"+chat+"/messages",headers,
    payload:{text:"Проверь строку сразу под search-marker.",model:"opencode-go/deepseek-v4.1-flash"}});
   expect(res.statusCode,res.body).toBe(200);
   const trigger=res.json().id??res.json().message.id;
   const reply=await vi.waitFor(()=>{
    const row=db.prepare("SELECT text FROM chat_messages WHERE chat_id=? AND from_user_id='u-secretary' AND reply_to_message_id=?").get(chat,trigger) as {text:string}|undefined;
    expect(row).toBeDefined();return row!.text;
   },{timeout:8000,interval:75});
   expect(reply).toContain(answer);
   expect(seen).toHaveLength(8);
   expect(fakeMcp).toHaveBeenCalledTimes(1);
   const filesystem=["bash","edit","grep","read","taskflow_change_scope","write"];
   const services=["taskflow_integration_call","taskflow_integrations","taskflow_tool_result","taskflow_library","taskflow_doc_write","taskflow_doc_read","taskflow_recall","taskflow_remember","taskflow_call_role","taskflow_skills","taskflow_use_skill"];
   for(const [index,request] of seen.entries()){
    if(index<3){
     const read=request.tools.find((t:any)=>t.function.name==="read").function;
     const numeric=(schema:any)=>schema.anyOf?.find((x:any)=>x.type==="integer")??schema;
     expect(numeric(read.parameters.properties.limit)).toMatchObject({default:30,maximum:80});
     expect(read.description).toContain("grep не нужен");
     const grep=request.tools.find((t:any)=>t.function.name==="grep").function;
     expect(numeric(grep.parameters.properties.limit)).toMatchObject({default:8,maximum:50});
     expect(numeric(grep.parameters.properties.context)).toMatchObject({default:3,maximum:5});
     expect(grep.description).toContain("read не вызывай");
    }
    const names=request.tools.map((m:any)=>m.function.name);
    for(const name of services)expect(names).toContain(name);
    for(const name of filesystem)if(index<3)expect(names).toContain(name);else expect(names).not.toContain(name);
    expect(names.some((n:string)=>n==="taskflow"||n==="taskflow_tools"||n==="taskflow_batch"||n.startsWith("taskflow_host"))).toBe(false);
   }
   expect(JSON.parse(seen[3].messages.findLast((m:any)=>m.role==="tool").content).status).toBe("applied");
   expect(JSON.parse(seen[7].messages.findLast((m:any)=>m.role==="tool").content).текст).toContain("Checked result");
   const {readFile}=await import("node:fs/promises");
   if(folder)expect(await readFile(join(folder,name),"utf8")).toContain("replaced");
   expect(await readFile(join(origin,name),"utf8")).toContain("search-marker");
  }
  expect(judge.completeLocalChatReview).not.toHaveBeenCalled();
 }finally{await app.close();vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();await rm(root,{recursive:true,force:true});}
},30000);

