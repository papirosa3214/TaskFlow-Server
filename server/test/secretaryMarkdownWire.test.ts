import {mkdir,writeFile,mkdtemp,rm,readFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {expect,it,vi} from "vitest";
import {SettingsManager} from "@earendil-works/pi-coding-agent";

const formatDirective=/Оформляй обычным Markdown|отвечай по-русски, кратко, Markdown|пиши (?:обычным )?markdown|выделяй \*\*жирным\*\* только/i;
const fixFormat="Исправь только формат предыдущего финального ответа";
const md="**Основное** и [ссылка](https://example.test/fixture).";
const repaired="**Новый формат** и [другая ссылка](https://example.test/repair).";
const plain="Только обычный текст контрольного примера.";
const model="deepseek-v4.1-flash";

it("keeps the formatting retry out of resumed ordinary chats",async()=>{
 const root=await mkdtemp(join(tmpdir(),"tf-empty-secretary-md-"));
 const roleDir=join(root,"secretary");
 await mkdir(roleDir,{recursive:true});
 await Promise.all(["ROLE.md","AGENTS.md","SYSTEM.md"].map(n=>writeFile(join(roleDir,n),"")));
 vi.stubEnv("TASKFLOW_ROLES_DIR",root);
 vi.stubEnv("OPENCODE_API_KEY","synthetic-only-no-real-account");
 const {default:db}=await import("../src/db.js");
 const {buildApp}=await import("../src/index.js");
 const judge=await import("../src/runtime/chatReviewerModel.js");
 const quick=await import("../src/lib/chatReplySuggestions.js");
 vi.spyOn(judge,"completeLocalChatReview").mockResolvedValue({stopReason:"stop",content:[{type:"text",text:'{"verdict":"PASS","reason":"Искусственная проверка"}'}]});
 vi.spyOn(quick,"completeChatReplySuggestions").mockResolvedValue();
 const seen:any[]=[];
 const compacted:any[]=[];
 const stub=vi.fn<typeof fetch>(async(input,init)=>{
   const req=new Request(input,init);
   const endpoint=new URL(req.url);
   if(req.method!=="POST"||!endpoint.pathname.endsWith("/chat/completions"))throw new Error("Non-fixture HTTP denied");
   const body=await req.json();
   if(body.model!==model)throw new Error("Only synthetic OpenCode Go endpoint");
   const compaction=JSON.stringify(body.messages).includes("<conversation>");
   (compaction ? compacted : seen).push(body);
   const content=compaction ? "Контрольная выжимка тестовой сессии. Пользователь сравнил два формата, уточнил шаги и попросил проверить восстановление ответа." :
     [md,plain,'{"schema_version":1,"ok":"yes","output":[]}',repaired,plain][seen.length-1]??plain;
   const event={id:"synthetic-"+seen.length,object:"chat.completion.chunk",created:1,model,choices:[{index:0,delta:{content},finish_reason:"stop"}]};
   return new Response("data: "+JSON.stringify(event)+"\n\ndata: [DONE]\n\n",{headers:{"content-type":"text/event-stream"}});
 });
 vi.stubGlobal("fetch",stub);
 const app=await buildApp();
 try {
  expect(db.prepare("SELECT id FROM users WHERE id='u-secretary'").get()).toBeTruthy();
  const headers={authorization:"Bearer "+app.jwt.sign({id:"u1"})};
  const created=await app.inject({method:"POST",url:"/api/threads/with-role",headers,payload:{role_id:"u-secretary"}});
  expect(created.statusCode,created.body).toBe(200);
  const c=created.json().chat.id;
  const url="/api/threads/"+c+"/messages";
  async function send(text:string){
    const res=await app.inject({method:"POST",url,headers,payload:{text,model:"opencode-go/"+model}});
    expect(res.statusCode,res.body).toBe(200);
    return res.json().id ?? res.json().message.id;
  }
  async function saved(trigger:string){
   return vi.waitFor(()=>{
     const result=db.prepare("SELECT text FROM chat_messages WHERE chat_id=? AND from_user_id='u-secretary' AND reply_to_message_id=?").get(c,trigger) as {text:string}|undefined;
     expect(result).toBeDefined();
     return result!.text;
   },{timeout:8000,interval:75});
  }
  const first=await saved(await send("Первый чистый вопрос о различии двух форматов."));
  expect(first).toContain(md);
  const second=await saved(await send("Следующий вопрос о порядке шагов."));
  expect(second).toContain(plain);
  expect(second).not.toContain("**Только");
  expect(seen).toHaveLength(2);
  const prose=(stage:number)=>seen[stage].messages;
  const system=(stage:number)=>prose(stage).filter((m:any)=>["system","developer"].includes(m.role));
  expect(JSON.stringify(system(0))).not.toMatch(formatDirective);
  expect(JSON.stringify(system(1))).not.toMatch(formatDirective);
  expect(JSON.stringify(prose(0))).not.toMatch(formatDirective);
  expect(JSON.stringify(prose(1))).toContain(md);
  const third=await saved(await send("Контрольный вопрос для проверки восстановления ответа."));
  expect(third).toBeTruthy();
  expect(seen).toHaveLength(4);
  expect(JSON.stringify(prose(2))).not.toContain(fixFormat);
  expect(JSON.stringify(prose(3))).toContain(fixFormat);
  expect(JSON.stringify(prose(3))).toMatch(formatDirective);
  const fourth=await saved(await send("Ещё один вопрос в уже существующей сессии, без требования формата."));
  expect(fourth).toContain(plain);
  expect(seen).toHaveLength(5);
  expect(JSON.stringify(prose(4))).not.toContain(fixFormat);
  expect(JSON.stringify(system(4))).not.toMatch(formatDirective);
  const {activeSessionIdOf,sessionWorkspaceKey}=await import("../src/lib/chatSessionModel.js");
  const {sessionHistoryFile}=await import("../src/runtime/roleHome.js");
  const active=activeSessionIdOf(c);
  const history=()=>readFile(sessionHistoryFile("secretary",active?sessionWorkspaceKey(c,active):c,c),"utf8");
  const savedBeforeCompact=await history();
  expect(savedBeforeCompact).toContain(repaired);
  expect(savedBeforeCompact).not.toContain(fixFormat);
  expect(savedBeforeCompact).not.toContain("taskflow_role_format_retry");

  // Exercise actual SDK compaction with a tiny retained tail, so the exact
  // interval where the retry used to be stored must reach the summary model.
  db.prepare("INSERT INTO chat_session_preferences(chat_id,model) VALUES(?,?)").run(c,"opencode-go/"+model);
  const compactionSettings=SettingsManager.prototype.getCompactionSettings;
  const settings=vi.spyOn(SettingsManager.prototype,"getCompactionSettings").mockImplementation(function(this: SettingsManager, ...args){
    return {...compactionSettings.apply(this,args),keepRecentTokens:1};
  });
  // The existing boundary probe itself is 71 chars while policy requires 80.
  // Pad that one synthetic candidate only, to reach the real SDK serializer.
  const transaction=await import("../src/runtime/compactionTransaction.js");
  const validate=transaction.validateCompaction;
  const boundary=vi.spyOn(transaction,"validateCompaction").mockImplementation((session,candidate)=>{
    const probe=candidate.summary==="Проверка границы сохранённого контекста перед генерацией итоговой сводки.";
    return validate(session,probe?{...candidate,summary:candidate.summary+" Контрольный образец."}:candidate);
  });
  const result=await app.inject({method:"POST",url:"/api/threads/"+c+"/compact",headers,payload:{role_id:"u-secretary"}});
  settings.mockRestore();
  boundary.mockRestore();
  expect(result.statusCode,result.body).toBe(200);
  expect(compacted).toHaveLength(1);
  expect(JSON.stringify(compacted[0].messages)).toContain(repaired);
  expect(JSON.stringify(compacted[0].messages)).not.toContain(fixFormat);
  expect(await history()).not.toContain(fixFormat);

  // The formatter's exact words are legitimate when the owner sends them.
  const ownerWords=prose(3).flatMap((message:any)=>Array.isArray(message.content)?message.content:[])
    .map((block:any)=>block.text).find((text:unknown)=>typeof text==="string"&&text.startsWith(fixFormat));
  expect(ownerWords).toBeTruthy();
  await saved(await send(ownerWords));
  const followup="Контроль: текст владельца должен остаться в следующем запросе.";
  await saved(await send(followup));
  const resumed=seen.slice(5).find(body=>JSON.stringify(body.messages).includes(followup));
  expect(resumed).toBeDefined();
  expect(JSON.stringify(resumed.messages)).toContain(fixFormat);
  const ownerEntries=(await history()).split("\n").filter(Boolean).map(line=>JSON.parse(line))
    .filter(entry=>entry.type==="message"&&entry.message.role==="user"&&JSON.stringify(entry.message).includes(fixFormat));
  expect(ownerEntries).toHaveLength(1);
  for(const name of ["ROLE.md","AGENTS.md","SYSTEM.md"])expect(await readFile(join(roleDir,name),"utf8")).toBe("");
 } finally {await app.close();vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();await rm(root,{recursive:true,force:true});}
},30000);
