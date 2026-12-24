import * as ws from "../src/ws.js";
import {request} from "node:http";
import {mkdtempSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterAll,beforeAll,describe,expect,it,vi} from "vitest";
import {reconcileVoiceCallCards} from "../src/lib/secretaryVoiceCalls.js";
import {buildApp} from "../src/index.js";
import db,{withOwnerChatCreation} from "../src/db.js";
import {startSecretaryVoiceBridge} from "../src/runtime/secretaryVoiceBridge.js";
vi.mock("../src/runtime/composioRuntime.js",()=>({connectRoleComposio:async()=>({tools:[],close:async()=>{}})}));
vi.mock("../src/runtime/graftMcp.js",()=>({connectRoleMcp:async()=>({tools:[],close:async()=>{}})}));
describe("приватная стенограмма завершённого звонка",()=>{
 let app:Awaited<ReturnType<typeof buildApp>>, owner:string, stop:()=>Promise<void>, counter=0;
 const socketPath=join(mkdtempSync(join(tmpdir(),"voice-end-")),"voice.sock");
 let auth:{authorization:string};
 const post=(path:string,body:any)=>new Promise<{status:number;body:any}>((resolve,reject)=>{
  const req=request({socketPath,path,method:"POST",agent:false,headers:{"content-type":"application/json"}},res=>{
   let text="";res.on("data",c=>text+=c);res.on("end",()=>resolve({status:res.statusCode!,body:JSON.parse(text)}));
  });req.on("error",reject);req.end(JSON.stringify(body));
 });
 beforeAll(async()=>{
  process.env.LIVEKIT_URL="ws://127.0.0.1:7880";process.env.LIVEKIT_API_KEY="test";process.env.LIVEKIT_API_SECRET="secret";
  app=await buildApp();owner=(db.prepare("SELECT id FROM users WHERE role='owner' LIMIT 1").get() as any).id;
  auth={authorization:"Bearer "+app.jwt.sign({id:owner})};
  
  stop=await startSecretaryVoiceBridge(app,socketPath);
 });
 afterAll(async()=>{await stop();await app.close();});
 async function call(){
  const chat="voice-end-"+(++counter);
  withOwnerChatCreation(owner,()=>db.prepare("INSERT INTO chats(id,kind,created_by) VALUES (?,'direct',?)").run(chat,owner));
  for(const member of [owner,"u-secretary"])db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES (?,?)").run(chat,member);
  const token=await app.inject({method:"POST",url:"/api/secretary/voice-token",headers:auth,payload:{chat_id:chat}});
  expect(token.statusCode).toBe(200);
  return {chat,room:token.json().room};
 }
 async function transcript(c:{chat:string;room:string},event:string,role:string,text:string,extra:any={}){
  return post("/secretary/transcript",{owner_id:owner,chat_id:c.chat,session_id:c.room,event_id:c.room+":"+event,role,text,...extra});
 }
 const end=(c:{chat:string;room:string})=>app.inject({method:"POST",url:"/api/secretary/voice-calls/"+c.room+"/end",headers:auth});
 const card=(chat:string)=>db.prepare("SELECT * FROM chat_messages WHERE chat_id=?").all(chat) as any[];
 const file=(messageID:string)=>db.prepare("SELECT id FROM attachments WHERE chat_message_id=?").get(messageID) as any;
 it("реплики не появляются в ленте, но остаются в контексте; обычный результат не исчезает",async()=>{
  const c=await call();const broadcast=vi.spyOn(ws,"broadcastToUsers");
  expect((await transcript(c,"user","user","Привет")).status).toBe(200);
  expect((await transcript(c,"answer","assistant","Привет, Владелец")).status).toBe(200);
  expect(card(c.chat)).toEqual([]);
  expect(broadcast).not.toHaveBeenCalled();broadcast.mockRestore();
  const feed=await app.inject({method:"GET",url:"/api/threads/"+c.chat+"/messages",headers:auth});
  expect(feed.statusCode).toBe(200);expect(feed.json().messages ?? feed.json()).toEqual([]);
  const history=await post("/secretary/conversation",{owner_id:owner,chat_id:c.chat});
  expect(history.body.messages.map((m:any)=>m.text)).toEqual(["Привет","Привет, Владелец"]);
  const useful=await post("/secretary/owner-chat",{owner_id:owner,chat_id:c.chat,text:"Полезная ссылка https://example.com"});
  expect(useful.status).toBe(200);
  expect(card(c.chat).map(m=>m.text)).toEqual(["Полезная ссылка https://example.com"]);
 });
 it("один отбой создаёт одну карточку и файл; повтор не меняет конец и длительность",async()=>{
  const c=await call();await transcript(c,"u","user","Сохрани");
  const first=await end(c);expect(first.statusCode).toBe(200);
  const again=await end(c);expect(again.json()).toEqual(first.json());
  const rows=card(c.chat);expect(rows).toHaveLength(1);
  expect(rows[0].text).toContain("Звонок завершён");expect(rows[0].text).toContain("Длительность");expect(rows[0].text).toContain("собирается");
  expect(file(rows[0].id)).toBeDefined();
 });
 it("файл содержит обе стороны и таймкоды; финализация и поздний flush обновляют тот же файл",async()=>{
  const c=await call();const now=Date.now();
  await transcript(c,"u","user","Первый вопрос",{occurred_at_ms:now});
  await end(c);const row=card(c.chat)[0], attachment=file(row.id);
  await transcript(c,"a","assistant","Поздний ответ",{occurred_at_ms:now+1200});
  const result=await post("/secretary/call-ended",{owner_id:owner,chat_id:c.chat,session_id:c.room,finalized:true,complete:false,expected_count:2});
  expect(result.status).toBe(200);
  expect(card(c.chat)).toHaveLength(1);expect(file(row.id).id).toBe(attachment.id);
  const downloaded=await app.inject({method:"GET",url:"/api/attachments/"+attachment.id,headers:auth});
  expect(downloaded.statusCode).toBe(200);expect(downloaded.headers["content-type"]).toContain("text/plain");
  expect(downloaded.headers["cache-control"]).toContain("no-store");
  expect(downloaded.body).toContain("Неполная");expect(downloaded.body).toContain("Владелец: Первый вопрос");
  expect(downloaded.body).toContain("Помощник: Поздний ответ");expect(downloaded.body.indexOf("Первый вопрос")).toBeLessThan(downloaded.body.indexOf("Поздний ответ"));
  expect(downloaded.body).toMatch(/\[\d\d:\d\d\.\d{3}\]/);
 });
 it("другой участник, чужой владелец, анонимный запрос и чужой чат не получают текст",async()=>{
  const c=await call();await transcript(c,"secret","user","Приватная реплика");await end(c);
  const attachment=file(card(c.chat)[0].id);
  for(const headers of [{},{authorization:"Bearer "+app.jwt.sign({id:"u-secretary"})}]){
   const res=await app.inject({method:"GET",url:"/api/attachments/"+attachment.id,headers});
   expect([401,403,404]).toContain(res.statusCode);expect(res.body).not.toContain("Приватная реплика");
  }
  const other=await call();
  expect((await post("/secretary/transcript",{owner_id:owner,chat_id:other.chat,session_id:c.room,event_id:"cross",role:"user",text:"Чужой чат"})).status).toBe(403);
  expect((await post("/secretary/call-ended",{owner_id:"not-owner",chat_id:c.chat,session_id:c.room,finalized:true})).status).toBe(403);
 });
 it("нельзя объявить полный файл при недостающих событиях; повтор finish не откатывает финальный статус",async()=>{
  const c=await call();await transcript(c,"u","user","Один");await end(c);
  await post("/secretary/call-ended",{owner_id:owner,chat_id:c.chat,session_id:c.room,finalized:true,complete:true,expected_count:2});
  expect(card(c.chat)[0].text).toContain("неполная");
  await end(c);expect(card(c.chat)[0].text).toContain("неполная");
 });
 it("подтверждённая полная стенограмма не откатывается повторной финализацией",async()=>{
  const c=await call();await transcript(c,"u","user","Готово");
  const body={owner_id:owner,chat_id:c.chat,session_id:c.room,finalized:true,complete:true,expected_count:1};
  expect((await post("/secretary/call-ended",body)).body.status).toBe("complete");
  expect((await post("/secretary/call-ended",{...body,complete:false,expected_count:0})).body.status).toBe("complete");
  expect(card(c.chat)).toHaveLength(1);
 });
 it("зависшее ожидание скачивается как неполная стенограмма",async()=>{
  const c=await call();await transcript(c,"u","user","Не всё получено");await end(c);
  db.prepare("UPDATE voice_call_sessions SET ended_at_ms=? WHERE id=?").run(Date.now()-31000,c.room);
  reconcileVoiceCallCards();expect(card(c.chat)[0].text).toContain("неполная");
  const attachment=file(card(c.chat)[0].id);
  const res=await app.inject({method:"GET",url:"/api/attachments/"+attachment.id,headers:auth});
  expect(res.body).toContain("Неполная");expect(card(c.chat)[0].text).toContain("неполная");
 });
 it("закрытый личный чат сохраняет владельцу доступ к архиву",async()=>{
  const c=await call();await transcript(c,"u","user","Архив закрытого чата");await end(c);
  db.prepare("UPDATE chats SET closed_at=datetime('now') WHERE id=?").run(c.chat);
  expect((await transcript(c,"tail","assistant","Хвост после закрытия" )).status).toBe(200);
  expect((await post("/secretary/call-ended",{owner_id:owner,chat_id:c.chat,session_id:c.room,finalized:true,complete:true,expected_count:2})).body.status).toBe("complete");
  const res=await app.inject({method:"GET",url:"/api/attachments/"+file(card(c.chat)[0].id).id,headers:auth});
  expect(res.statusCode).toBe(200);expect(res.body).toContain("Архив закрытого чата");
 });
 it("новый звонок в том же чате получает отдельную карточку, события одного звонка дедуплицируются",async()=>{
  const c=await call();await transcript(c,"u","user","Один");await transcript(c,"u","user","Один");
  await end(c);
  const next=await app.inject({method:"POST",url:"/api/secretary/voice-token",headers:auth,payload:{chat_id:c.chat}});
  await end({chat:c.chat,room:next.json().room});expect(card(c.chat)).toHaveLength(2);
  const hist=await post("/secretary/conversation",{owner_id:owner,chat_id:c.chat});
  expect(hist.body.messages.filter((m:any)=>m.text==="Один")).toHaveLength(1);
 });
 it("восстановление не роняет сервер на звонке удалённого чата",()=>{
  const id="orphan-voice-startup";
  // Историческая БД содержит orphan, созданный до текущего FK-контракта.
  db.pragma("foreign_keys = OFF");
  try {db.prepare("INSERT INTO voice_call_sessions(id,owner_id,chat_id,started_at_ms,ended_at_ms,card_id,attachment_id) VALUES(?,?,?, ?,?,?,?)")
   .run(id,owner,"deleted-voice-chat",Date.now()-60000,Date.now()-31000,"orphan-voice-card","orphan-voice-attachment");}
  finally {db.pragma("foreign_keys = ON");}
  try{
   expect(()=>reconcileVoiceCallCards()).not.toThrow();
   expect(db.prepare("SELECT id FROM voice_call_sessions WHERE id=?").get(id)).toBeTruthy();
   expect(db.prepare("SELECT id FROM chat_messages WHERE id='orphan-voice-card'").get()).toBeUndefined();
  }finally{db.prepare("DELETE FROM voice_call_sessions WHERE id=?").run(id);}
 });

});
