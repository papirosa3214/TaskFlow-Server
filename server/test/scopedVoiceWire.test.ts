import {execFileSync} from "node:child_process";
import {mkdir,mkdtemp,realpath,rm,writeFile} from "node:fs/promises";
import {join} from "node:path";
// Linux workspace fixture uses the existing permitted test root.
import {expect,it,vi} from "vitest";

it.skipIf(process.platform!=="linux")("actual owner voice delegate uses native Pi tools without the legacy hub",async()=>{
 const root=await realpath(await mkdtemp(join("/tmp","tf-source-wire-")));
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
 let voiceWire=true;
 let voiceQuestion=false;
 const stub=vi.fn<typeof fetch>(async(input,init)=>{
  const req=new Request(input,init);
  if(req.method!=="POST"||!new URL(req.url).pathname.endsWith("/chat/completions"))throw new Error("Non-fixture HTTP denied");
  const body=await req.json();
  if(body.model!=="deepseek-v4.1-flash")throw new Error("Only synthetic OpenCode Go endpoint");
  seen.push(body);
  const step=seen.length;
  const tool=(name:string,args:unknown)=>({tool_calls:[{index:0,id:"fixture_"+step,type:"function",function:{name,arguments:JSON.stringify(args)}}]});
  let delta;
  if(voiceQuestion&&step===1)delta=tool("taskflow_ask_user_question",{questions:[{question:"Which database?",options:[{label:"Knowledge"},{label:"Notes"}]}]});
  else if(voiceWire&&!voiceQuestion&&step===1)delta=tool("taskflow_script",{operation:"code",intent:"Проверяю доступные функции",source:"return {type:typeof tools.call};"});
  else if(voiceWire)delta={content:"Voice fixture result"};
  else if(step===1)delta=sessionOnly?tool("write",{path:name,content:"search-marker\n"}):tool("read",{path:name});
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
   choices:[{index:0,delta,finish_reason:voiceWire&&step===1?"tool_calls":voiceWire?"stop":step<8?"tool_calls":"stop"}]};
  return new Response("data: "+JSON.stringify(event)+"\n\ndata: [DONE]\n\n",{headers:{"content-type":"text/event-stream"}});
 });
 vi.stubGlobal("fetch",stub);
 const app=await buildApp();
 try{
  const library=Number(db.prepare("INSERT INTO journal_folders(parent_id,name,position,is_kb_root) VALUES(NULL,'TaskFlow Library',0,1)").run().lastInsertRowid);
  db.prepare("INSERT INTO journal_folders(parent_id,name,position) VALUES(?,'Knowledge Base',0)").run(library);
  const headers={authorization:"Bearer "+app.jwt.sign({id:"u1"})};
  const created=await app.inject({method:"POST",url:"/api/threads",headers,payload:{member_ids:["u-secretary"]}});
  expect(created.statusCode,created.body).toBe(200);
  const chat=created.json().chat.id;
  const settingsUrl="/api/threads/"+chat+"/operation-confirmation";
  const workspaceUrl="/api/threads/"+chat+"/workspace";
  const plain=join(root,"plain");await mkdir(plain);await writeFile(join(plain,name),"search-marker only a match\n");
  vi.stubEnv("TASKFLOW_SCOPED_ASSISTANT_CHAT_ID","*");
  // Real Pi wire for the owner-authenticated voice delegation, not a second catalog.
  voiceWire=true;seen.length=0;
  db.prepare("INSERT INTO chat_session_preferences(chat_id,model,thinking_level) VALUES(?,?,NULL) ON CONFLICT(chat_id) DO UPDATE SET model=excluded.model").run(chat,"opencode-go/deepseek-v4.1-flash");
  const {createRoleCallTool,createRoleCallSteerTool,pendingRoleCallRuns}=await import("../src/runtime/roleCallTool.js");
  const {readRoleCallStatus}=await import("../src/runtime/roleCallStatus.js");
  const {setSetting,resetSetting}=await import("../src/lib/serverSettings.js");
  setSetting("delegation_arbiter_enabled",false,"u1","wire fixture");
  try{
   const delegate=createRoleCallTool({actor:"u1",role:"secretary",mode:"work",runId:"voice-wire",chatId:chat});
   const result=await delegate.execute("voice-wire",{role:"secretary",question:"Voice fixture: inspect current file"});
   await pendingRoleCallRuns();
   expect(readRoleCallStatus(chat,result.details.question_id)).toMatchObject({terminal:true,status:"answered",spoken_text:"Voice fixture result"});
   expect(seen).toHaveLength(2);
   expect(JSON.parse(seen[1].messages.findLast((m:any)=>m.role==="tool").content)).toMatchObject({result:{type:"function"},calls:0});
   const names=seen[0].tools.map((m:any)=>m.function.name);
   for(const name of ["read","grep","bash","taskflow_integration_call","taskflow_doc_write","taskflow_script"])expect(names).toContain(name);
   expect(names.some((n:string)=>["taskflow","taskflow_do","taskflow_delegate","taskflow_call_role","taskflow_tools","taskflow_batch"].includes(n))).toBe(false);
   voiceQuestion=true;seen.length=0;
   const ownerContext={actor:"u1",role:"secretary",mode:"work",runId:"voice-wire-followup",chatId:chat};
   const next=await createRoleCallTool(ownerContext).execute("query",{role:"secretary",question:"Count records"});
   const id=next.details.question_id;
   await vi.waitFor(()=>expect(readRoleCallStatus(chat,id).status).toBe("awaiting_input"),{timeout:8000,interval:75});
   const clarification=await createRoleCallSteerTool(ownerContext).execute("steer",{question_id:id,text:"Knowledge"});
   expect(clarification.details.applied).toBe(true);
   await pendingRoleCallRuns();
   expect(readRoleCallStatus(chat,id)).toMatchObject({terminal:true,status:"answered",spoken_text:"Voice fixture result",child_chat_id:next.details.room_chat_id});
   expect(seen).toHaveLength(2);

  }finally{resetSetting("delegation_arbiter_enabled","u1");}
  expect(judge.completeLocalChatReview).not.toHaveBeenCalled();
 }finally{await app.close();vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();await rm(root,{recursive:true,force:true});}
},30000);
