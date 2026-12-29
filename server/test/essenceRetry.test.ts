import {afterAll,beforeAll,describe,expect,it,vi} from "vitest";
import {buildApp} from "../src/index.js";
import db,{withOwnerChatCreation} from "../src/db.js";
import {setSetting} from "../src/lib/serverSettings.js";
import {maybeDistillEssence} from "../src/runtime/essenceBatch.js";
import * as batch from "../src/runtime/essenceBatch.js";
import {essenceAttemptError} from "../src/runtime/essenceAttemptState.js";

describe("MAK-504 local journal recovery",()=>{
 let app:Awaited<ReturnType<typeof buildApp>>, owner:string;
 const id="mak504-recovery";
 let mocked:ReturnType<typeof vi.fn>;
 const request={chatId:id,role:"secretary"};
 const attempt=()=>db.prepare("SELECT * FROM chat_essence_attempts WHERE chat_id=? AND role_id=?").get(id,"secretary") as any;
 const entries=()=>db.prepare("SELECT COUNT(*) AS n FROM chat_essence WHERE chat_id=? AND role_id=?").get(id,"secretary") as {n:number};
 const pass=()=> (batch as any).retryFailedEssencePass() as Promise<number>;
 const mockLocal=()=>vi.stubGlobal("fetch",(url:any,init:any)=>{
  if(String(url).endsWith("/api/ps"))return Promise.resolve(new Response(JSON.stringify({models:[{name:"qwen3.5:9b",context_length:81920}]}),{status:200}));
  return mocked(url,init);
 });
 const aged=(minutes:number)=>db.prepare("UPDATE chat_essence_attempts SET attempted_at=? WHERE chat_id=? AND role_id=?").run(new Date(Date.now()-minutes*60_000).toISOString(),id,"secretary");
 beforeAll(async()=>{
  app=await buildApp();
  owner=(db.prepare("SELECT id FROM users WHERE role='owner' LIMIT 1").get() as any).id;
  withOwnerChatCreation(owner,()=>db.prepare("INSERT INTO chats(id,kind,created_by) VALUES (?,'direct',?)").run(id,owner));
  for (const member of [owner,"u-secretary"]) db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES (?,?)").run(id,member);
  for(let i=0;i<6;i++) db.prepare("INSERT INTO chat_messages(id,from_user_id,chat_id,text,channel) VALUES (?,?,?,?, 'chat')").run("mak504-0-"+i,owner,id,"synthetic "+i);
  setSetting("essence_batch_enabled",true,owner);setSetting("essence_min_messages",6,owner);setSetting("essence_cooldown_min",10,owner);
 });
 afterAll(async()=>{vi.unstubAllGlobals();vi.restoreAllMocks();await app.close();});
 it("classifies real 503 congestion rather than generic provider error",()=>{
  expect(essenceAttemptError(new Error("локальная модель qwen3.5:9b: HTTP 503"))).toBe("overloaded");
 });
 it("retries 503 without a new turn only after saved cooldown and advances exact watermark once",async()=>{
  mocked=vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({error:"server busy, please try again. maximum pending requests exceeded"}),{status:503}))
    .mockResolvedValueOnce(new Response(JSON.stringify({message:{content:"ТЕЗИС: синтетическая проверка"}}),{status:200}));
  mockLocal();
  expect(await maybeDistillEssence(request)).toBe(0);
  expect(attempt().error_code).toBe("overloaded");
  expect(JSON.parse(mocked.mock.calls[0][1].body).options.num_ctx).toBe(81920);
  expect(entries().n).toBe(0);
  expect(await pass()).toBe(0);
  expect(mocked).toHaveBeenCalledTimes(1);
  aged(11);
  const started=Date.now();const clock=vi.spyOn(Date,"now").mockReturnValue(started+11*60_000);
  try{
   expect(await pass()).toBe(6);
   expect(attempt().outcome).toBe("success");
   expect(entries().n).toBe(1);
   expect(await pass()).toBe(0);
   expect(mocked).toHaveBeenCalledTimes(2);
  }finally{clock.mockRestore();}
 });
 it("recovers a legacy error once within durable retry budget; parallel passes cannot duplicate it",async()=>{
  const retryId="mak504-legacy";
  withOwnerChatCreation(owner,()=>db.prepare("INSERT INTO chats(id,kind,created_by) VALUES (?,'direct',?)").run(retryId,owner));
  for (const member of [owner,"u-secretary"]) db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES (?,?)").run(retryId,member);
  for(let i=0;i<6;i++)db.prepare("INSERT INTO chat_messages(id,from_user_id,chat_id,text,channel) VALUES (?,?,?,?, 'chat')").run("mak504-legacy-"+i,owner,retryId,"synthetic "+i);
  const old=new Date(Date.now()-12*60_000).toISOString();
  db.prepare("INSERT INTO chat_essence_attempts(chat_id,role_id,model,attempted_at,outcome,error_code,retry_count,retry_eligible) VALUES(?, 'secretary','ollama/qwen3.5:9b',?,'error','model_error',2,1)").run(retryId,old);
  let finish!:(r:Response)=>void;
  mocked=vi.fn().mockImplementationOnce(()=>new Promise<Response>(resolve=>{finish=resolve}));
  mockLocal();
  const inFlight=pass();
  await vi.waitFor(()=>expect(mocked).toHaveBeenCalledTimes(1));
  expect(await pass()).toBe(0);
  expect(mocked).toHaveBeenCalledTimes(1);
  finish(new Response("{}",{status:503}));
  expect(await inFlight).toBe(0);
  const row=()=>db.prepare("SELECT retry_count,error_code,outcome FROM chat_essence_attempts WHERE chat_id=?").get(retryId);
  expect(row()).toEqual({retry_count:3,error_code:"overloaded",outcome:"error"});
  db.prepare("UPDATE chat_essence_attempts SET attempted_at=? WHERE chat_id=?").run(old,retryId);
  expect(await pass()).toBe(0);
  expect(mocked).toHaveBeenCalledTimes(1);
  expect(db.prepare("SELECT COUNT(*) AS n FROM chat_essence WHERE chat_id=?").get(retryId)).toEqual({n:0});
  db.prepare("UPDATE chat_essence_attempts SET retry_count=0,retry_eligible=0,error_code='model_error' WHERE chat_id=?").run(retryId);
  expect(await pass()).toBe(0);
  expect(mocked).toHaveBeenCalledTimes(1);
  db.prepare("UPDATE chat_essence_attempts SET retry_eligible=1,model='opencode-go/subq-savant-1.4-free' WHERE chat_id=?").run(retryId);
  expect(await pass()).toBe(0);
  expect(mocked).toHaveBeenCalledTimes(1);
 });

 it("uses resident context if observed and respects configured model default when cold or unavailable",async()=>{
  const mock=vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({models:[{name:"qwen3.5:9b",context_length:65536}]})))
    .mockResolvedValueOnce(new Response(JSON.stringify({models:[{name:"other",context_length:81920}]})))
    .mockResolvedValueOnce(new Response("{}",{status:503}));
  expect(await batch.residentEssenceContext(mock)).toBe(65536);
  expect(await batch.residentEssenceContext(mock)).toBeUndefined();
  expect(await batch.residentEssenceContext(mock)).toBeUndefined();
 });

});
