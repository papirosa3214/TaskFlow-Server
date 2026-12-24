import {mkdir,mkdtemp,realpath,rm,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {expect,it,vi} from "vitest";

it("reaches an actual source file in two native tool calls through the Assistant chat HTTP endpoint",async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),"tf-source-wire-")));
 const roleDir=join(root,"roles","secretary"), projects=join(root,"projects"), project=join(projects,"fixture");
 await Promise.all([mkdir(roleDir,{recursive:true}),mkdir(project,{recursive:true})]);
 const name="TaskCardContent.swift", answer="Содержимое контрольного файла прочитано.";
 await Promise.all([
  ...["ROLE.md","AGENTS.md","SYSTEM.md"].map(n=>writeFile(join(roleDir,n),"")),
  writeFile(join(project,name),"search-marker only a match\nnot-in-search-output\n"),
 ]);
 vi.stubEnv("TASKFLOW_ROLES_DIR",join(root,"roles"));
 vi.stubEnv("TASKFLOW_PROJECTS_ROOT",projects);
 vi.stubEnv("OPENCODE_API_KEY","synthetic-only-no-real-account");
 const {default:db}=await import("../src/db.js");
 const {buildApp}=await import("../src/index.js");
 const judge=await import("../src/runtime/chatReviewerModel.js");
 const quick=await import("../src/lib/chatReplySuggestions.js");
 vi.spyOn(judge,"completeLocalChatReview").mockResolvedValue({stopReason:"stop",content:[{type:"text",text:'{"verdict":"PASS","reason":"Искусственная проверка"}'}]});
 vi.spyOn(quick,"completeChatReplySuggestions").mockResolvedValue();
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
  else if(step===2){
   const evidence=body.messages.findLast((m:any)=>m.role==="tool")?.content;
   const file_id=JSON.stringify(evidence)?.match(/file_[a-f0-9]{12}/)?.[0];
   delta=tool("read",{file_id:file_id??"missing-ref",offset:2,limit:1});
  }else if(step===3)delta={content:answer};
  else throw new Error("Unexpected request after two tools");
  const event={id:"synthetic-"+step,object:"chat.completion.chunk",created:1,model:body.model,
   choices:[{index:0,delta,finish_reason:step<3?"tool_calls":"stop"}]};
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
  expect(seen).toHaveLength(3);
  const tools=seen[0].tools.map((m:any)=>m.function);
  expect(tools.find((t:any)=>t.name==="read")?.parameters.properties.file_id).toBeTruthy();
  const output=(n:number)=>JSON.stringify(seen[n].messages.findLast((m:any)=>m.role==="tool"));
  expect(output(1)).toMatch(/file_[a-f0-9]{12} TaskCardContent.swift: 1/);
  expect(output(1)).not.toContain("not-in-search-output");
  expect(output(2)).toContain("not-in-search-output");
 }finally{await app.close();vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();await rm(root,{recursive:true,force:true});}
},30000);
