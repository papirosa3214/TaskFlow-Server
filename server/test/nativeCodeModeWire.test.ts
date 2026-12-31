import {mkdir,mkdtemp,realpath,rm,writeFile} from "node:fs/promises";
import {join} from "node:path";
// Workspace fixture uses the existing permitted test root on Linux.
import {expect,it,vi} from "vitest";

it.skipIf(process.platform!=="linux").each(["secretary","researcher"])("Pi %s: native Code Mode executes 20 reads in one model tool call",async(role)=>{
 const root=await realpath(await mkdtemp(join("/tmp","tf-code-mode-wire-")));
 const roleDir=join(root,"roles",role), projects=join(root,"projects"), project=join(projects,"fixture");
 await Promise.all([mkdir(roleDir,{recursive:true}),mkdir(project,{recursive:true})]);
 await Promise.all(["ROLE.md","AGENTS.md","SYSTEM.md"].map(n=>writeFile(join(roleDir,n),"")));
 await Promise.all(Array.from({length:20},(_,i)=>writeFile(join(project,"file-"+i+".txt"),"unique-marker "+i+"\n")));
 vi.stubEnv("TASKFLOW_ROLES_DIR",join(root,"roles"));
 vi.stubEnv("TASKFLOW_PROJECTS_ROOT",projects);
 vi.stubEnv("OPENCODE_API_KEY","synthetic-only-no-real-account");
 vi.stubEnv("TASKFLOW_SCOPED_ASSISTANT_CHAT_ID",role==="secretary"?"*":"");
 const {default:db}=await import("../src/db.js");
 const {buildApp}=await import("../src/index.js");
 const quick=await import("../src/lib/chatReplySuggestions.js");
 vi.spyOn(quick,"completeChatReplySuggestions").mockResolvedValue();
 const seen:any[]=[];
 const source="let count=0; for(let i=0;i<20;i++){const r=await tools.call('read',{path:'file-'+i+'.txt'});if(r.content.some(p=>p.text.includes('unique-marker')))count++;}return {count};";
 vi.stubGlobal("fetch",vi.fn<typeof fetch>(async(input,init)=>{
  const req=new Request(input,init);
  if(req.method!=="POST"||!new URL(req.url).pathname.endsWith("/chat/completions"))throw Error("Non-fixture HTTP denied");
  const body=await req.json(); if(body.model!=="deepseek-v4.1-flash")throw Error("Only synthetic model");
  seen.push(body);const step=seen.length;
  if(step>2)throw Error("Unexpected extra model round");
  const delta=step===1?{tool_calls:[{index:0,id:"code-wire",type:"function",function:{name:"taskflow_script",arguments:JSON.stringify({operation:"code",intent:"Сверяю двадцать файлов",source})}}]}:{content:"Двадцать файлов сверены."};
  return new Response("data: "+JSON.stringify({id:"synthetic-"+step,object:"chat.completion.chunk",created:1,model:body.model,choices:[{index:0,delta,finish_reason:step===1?"tool_calls":"stop"}]})+"\n\ndata: [DONE]\n\n",{headers:{"content-type":"text/event-stream"}});
 }));
 const app=await buildApp();
 const {seedRoleAccounts}=await import("./helpers/seedOwner.js");seedRoleAccounts(db);
 const actor=role==="secretary"?"u-secretary":"role_"+role;
 try{
  const headers={authorization:"Bearer "+app.jwt.sign({id:"u1"})};
  const created=await app.inject({method:"POST",url:"/api/threads",headers,payload:{member_ids:[actor]}});
  expect(created.statusCode,created.body).toBe(200);
  const chat=created.json().chat.id;
  const selected=await app.inject({method:"PUT",url:"/api/threads/"+chat+"/workspace",headers,payload:{name:project}});
  expect(selected.statusCode,selected.body).toBe(200);
  db.prepare("UPDATE chats SET kind='group' WHERE id=?").run(chat);
  if(role==="secretary"){const setting=await app.inject({method:"PUT",url:"/api/threads/"+chat+"/operation-confirmation",headers,payload:{enabled:false}});expect(setting.statusCode,setting.body).toBe(200);}
  const response=await app.inject({method:"POST",url:"/api/threads/"+chat+"/messages",headers,payload:{text:"Проверь двадцать контрольных файлов, посчитай совпадения.",model:"opencode-go/deepseek-v4.1-flash"}});
  expect(response.statusCode,response.body).toBe(200);
  const trigger=response.json().id??response.json().message.id;
  const row=await vi.waitFor(()=>{
   const row=db.prepare("SELECT text,steps FROM chat_messages WHERE chat_id=? AND from_user_id=? AND reply_to_message_id=?").get(chat,actor,trigger) as {text:string;steps:string}|undefined;
   expect(row).toBeDefined();return row!;
  },{timeout:8000,interval:75});
  expect(row.text).toContain("Двадцать файлов сверены");
  expect(seen).toHaveLength(2);
  expect(seen[0].tools.map((m:any)=>m.function.name)).toContain("taskflow_script");
  expect(seen[0].tools.map((m:any)=>m.function.name)).not.toContain("taskflow");
  const result=seen[1].messages.findLast((m:any)=>m.role==="tool").content;
  expect(JSON.parse(result)).toMatchObject({result:{count:20},calls:20});
  expect(result).not.toContain("unique-marker");
  const audit=db.prepare("SELECT count(*) AS n FROM role_tool_audit WHERE item_id=? AND tool='read' AND action='invoke' AND outcome='ok'").get(chat) as {n:number};
  expect(audit.n).toBe(20);
  const saved=JSON.parse(row.steps);const steps=Array.isArray(saved)?saved:saved.items;
  expect(steps.find((s:any)=>s.tool==="taskflow_script")).toMatchObject({detail:"\u2063Сверяю двадцать файлов",status:"done"});
  expect(steps.find((s:any)=>s.tool==="taskflow_script").args).toBeUndefined();
 }finally{await app.close();vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();await rm(root,{recursive:true,force:true});}
},30000);
