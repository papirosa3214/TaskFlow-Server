import {afterAll,beforeAll,describe,expect,it,vi} from "vitest";
import {buildApp} from "../src/index.js";
import db,{withOwnerChatCreation} from "../src/db.js";
import {setSetting} from "../src/lib/serverSettings.js";
import {appendEssence} from "../src/runtime/essenceJournal.js";
import {chatTurnContextData} from "../src/runtime/instructionResources.js";
import {maybeDistillEssence} from "../src/runtime/essenceBatch.js";

describe("панель журнала смыслов",()=>{
 let app:Awaited<ReturnType<typeof buildApp>>, owner:string, headers:{authorization:string};
 const id="essence-panel-chat", other="essence-panel-other";
 const get=(chat=id,auth=headers)=>app.inject({method:"GET",url:"/api/threads/"+chat+"/essence",headers:auth});
 const role=async()=>(await get()).json().roles.find((r:any)=>r.role==="secretary");
 beforeAll(async()=>{
   app=await buildApp();
   owner=(db.prepare("SELECT id FROM users WHERE role='owner' LIMIT 1").get() as any).id;
   headers={authorization:"Bearer "+app.jwt.sign({id:owner})};
   for(const chat of [id,other]) withOwnerChatCreation(owner,()=>db.prepare("INSERT INTO chats(id,kind,created_by) VALUES (?,'direct',?)").run(chat,owner));
   for(const member of [owner,"u-secretary"]) db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES (?,?)").run(id,member);
   db.prepare("DELETE FROM chat_members WHERE chat_id=? AND member_id=?").run(other,owner);
   const user=owner;
   for(let i=0;i<6;i++) db.prepare("INSERT INTO chat_messages(id,from_user_id,chat_id,text,channel) VALUES (?,?,?,?, 'chat')").run("essence-panel-msg-"+i,user,id,"синтетическое сообщение "+i);
   setSetting("essence_batch_enabled",true,owner);
   setSetting("essence_min_messages",6,owner);
   setSetting("essence_cooldown_min",10,owner);
   setSetting("essence_prompt_entries",3,owner);
   setSetting("essence_prompt_max_chars",500,owner);
 });
 afterAll(async()=>{vi.unstubAllGlobals();await app.close();});
 it("показывает роль до первой попытки, а не зелёный статус",async()=>{
   const r=await get();
   expect(r.statusCode).toBe(200);
   expect(r.headers["cache-control"]).toBe("no-store");
   expect(await role()).toMatchObject({status:"unknown",last_attempt_at:null,pending_messages:6,min_messages:6,entries:0,synced:0,prompt:""});
 });
 it("не раскрывает журнал роли и владельцу вне членства",async()=>{
   expect((await get(id,{authorization:"Bearer "+app.jwt.sign({id:"u-secretary"})})).statusCode).toBe(403);
   expect((await get(other)).statusCode).toBe(404);
   expect((await get("missing")).statusCode).toBe(404);
 });
 it("показывает настоящий запуск, ошибку и повтор после паузы; ошибка не содержит ответа провайдера",async()=>{
   let fail!:(error:Error)=>void;
   const mocked=vi.fn().mockImplementationOnce(()=>new Promise((_,reject)=>{fail=reject}));
   vi.stubGlobal("fetch",(url:any,init:any)=>String(url).endsWith("/api/ps")?Promise.resolve(new Response(JSON.stringify({models:[{name:"qwen3.5:9b",context_length:81920}]}),{status:200})):mocked(url,init));
   const running=maybeDistillEssence({chatId:id,role:"secretary"});
   expect(await role()).toMatchObject({status:"working",model:"ollama/qwen3.5:9b",last_attempt_model:"ollama/qwen3.5:9b"});
   await vi.waitFor(()=>expect(mocked).toHaveBeenCalledTimes(1));
   fail(new Error("429 SECRET_RAW_BODY"));
   expect(await running).toBe(0);
   expect(await role()).toMatchObject({status:"error",error:"rate_limit",pending_messages:6});
   expect((await get()).body).not.toContain("SECRET_RAW_BODY");
   expect(await maybeDistillEssence({chatId:id,role:"secretary"})).toBe(0);
   expect(mocked).toHaveBeenCalledTimes(1);
   const now=Date.now();const clock=vi.spyOn(Date,"now").mockReturnValue(now+600001);
   try {
     mocked.mockResolvedValueOnce({ok:true,json:async()=>({message:{content:"ТЕЗИС: синтетический факт"}})});
     expect(await maybeDistillEssence({chatId:id,role:"secretary"})).toBe(6);
   }finally{clock.mockRestore();}
   expect(await role()).toMatchObject({status:"waiting",error:null,pending_messages:0,entries:1});
   expect((await role()).last_success_at).toBeTruthy();
 });
 it("отдаёт ровно блок, который реальный рендерер добавит к следующему ходу, и число подтверждённых выгрузок",async()=>{
   for(let i=0;i<4;i++) appendEssence({chatId:id,roleId:"secretary",source:"owner",reason:"synthetic",summary:"ТЕЗИС: "+i+"x".repeat(220)});
   db.prepare("UPDATE chat_essence SET memory_synced_at=datetime('now'),memory_record_id='am-proof' WHERE chat_id=? AND source='turn'").run(id);
   const current=await role();
   expect(current.synced).toBe(1);
   expect(current.prompt.length).toBeLessThanOrEqual(500);
   expect(chatTurnContextData("secretary","work",id)).toContain(current.prompt);
   expect(current.prompt).not.toContain("0xxx");
 });
 it("честно показывает прерванную попытку после рестарта и отключение",async()=>{
   db.prepare("UPDATE chat_essence_attempts SET outcome='running',error_code=NULL WHERE chat_id=?").run(id);
   expect(await role()).toMatchObject({status:"error",error:"interrupted"});
   setSetting("essence_batch_enabled",false,owner);
   expect(await role()).toMatchObject({status:"disabled"});
   expect((await role()).prompt.length).toBeGreaterThan(0);
 });
 it("после смены модели старую попытку не выдаёт за работающую",async()=>{
   setSetting("essence_batch_enabled",true,owner);
   db.prepare("UPDATE chat_essence_attempts SET model='old/model',outcome='success' WHERE chat_id=?").run(id);
   expect(await role()).toMatchObject({status:"unknown",last_attempt_model:"old/model",model:"ollama/qwen3.5:9b"});
 });

});
