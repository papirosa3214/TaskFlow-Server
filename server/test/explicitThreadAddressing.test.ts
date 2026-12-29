import {afterAll,beforeAll,beforeEach,expect,it,vi} from "vitest";
const judge=vi.hoisted(()=>vi.fn());
vi.mock("../src/runtime/delegationArbiter.js",()=>({judgeDelegation:judge}));
import {buildApp} from "../src/index.js";
import db, {withOwnerChatCreation} from "../src/db.js";
import {seedRoleAccounts} from "./helpers/seedOwner.js";
import {agentMessagingTools} from "../src/runtime/agentMessaging.js";
import {pendingRoleCallRuns,resetAllRoleCallCounters} from "../src/runtime/roleCallTool.js";
let app:Awaited<ReturnType<typeof buildApp>>,source:string,target:string,outsider:string;
const headers=()=>({authorization:`Bearer ${app.jwt.sign({id:"u1"})}`});
const count=()=> (db.prepare("SELECT count(*) n FROM chats").get() as {n:number}).n;
const context=()=>({actor:"u-secretary",role:"secretary",mode:"work",runId:"explicit-test",chatId:source,messageId:"explicit-origin"});
const send=(params:any)=>agentMessagingTools("secretary",{chatId:source}).find(t=>t.name==="taskflow_thread_send")!.execute("test",params);
beforeAll(async()=>{
 app=await buildApp();seedRoleAccounts(db);
 const make=async(members:string[])=>(await app.inject({method:"POST",url:"/api/threads",headers:headers(),payload:{member_ids:members}})).json().chat.id;
 source=await make(["u-secretary"]);target=await make(["u-secretary","role_researcher"]);outsider=await make(["role_researcher"]);
 db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text) VALUES('explicit-origin',?,'u1','Synthetic owner instruction')").run(source);
});
afterAll(async()=>{await pendingRoleCallRuns();await app.close();});
beforeEach(()=>{resetAllRoleCallCounters();judge.mockResolvedValue({scope:"within_plan",ownerIntent:"approved",approvalMessageIds:["explicit-origin"],purpose:"context_isolation",prepared:true,expandsAccess:false,confidence:0.99});});
it("an explicitly addressed inter-role message writes only to that existing thread",async()=>{
 const before=count();const result:any=await send({to:"Researcher",text:"Explicit destination",chat_id:target});
 const data=JSON.parse(result.content[0].text);expect(data.chat_id).toBe(target);expect(count()).toBe(before);
 expect(db.prepare("SELECT chat_id FROM chat_messages WHERE id=?").get(data.id)).toEqual({chat_id:target});
});
it("a missing destination cannot fall back to the caller context or create a child",async()=>{
 const before=count();await expect(send({to:"Researcher",text:"Missing destination"})).rejects.toThrow(/chat_id|thread_id/i);expect(count()).toBe(before);
});
it("requires sender and recipient to already be participants",async()=>{
 const before=count();await expect(send({to:"Researcher",text:"No recipient",chat_id:source})).rejects.toThrow();
 await expect(send({to:"Researcher",text:"No sender",chat_id:outsider})).rejects.toThrow();
 expect(db.prepare("SELECT 1 FROM chat_members WHERE chat_id=? AND member_id='role_researcher'").get(source)).toBeUndefined();expect(count()).toBe(before);
});
it("owner requests do not add the recipient or create another thread",async()=>{
 const before=count();const result=await app.inject({method:"POST",url:`/api/threads/${source}/role-requests`,headers:headers(),payload:{role:"researcher",text:"Already participating only"}});
 expect(result.statusCode).toBe(400);expect(count()).toBe(before);
 expect(db.prepare("SELECT 1 FROM chat_members WHERE chat_id=? AND member_id='role_researcher'").get(source)).toBeUndefined();
});

it("reply_to still requires explicit chat_id and cannot address another thread",async()=>{
 db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text) VALUES('explicit-reply-origin',?,'role_researcher','Synthetic reply origin')").run(target);
 const before=count();
 await expect(send({reply_to:"explicit-reply-origin",text:"Missing ID"})).rejects.toThrow(/chat_id|thread_id/i);
 await expect(send({reply_to:"explicit-reply-origin",text:"Wrong ID",chat_id:source})).rejects.toThrow();
 const result:any=await send({reply_to:"explicit-reply-origin",text:"Correct ID",chat_id:target});
 const data=JSON.parse(result.content[0].text);expect(data.chat_id).toBe(target);expect(count()).toBe(before);
 expect(db.prepare("SELECT chat_id,reply_to_message_id FROM chat_messages WHERE id=?").get(data.id)).toEqual({chat_id:target,reply_to_message_id:"explicit-reply-origin"});
});

it("owner requests respect membership and cannot revive an archived destination",async()=>{
 const privateId="explicit-owner-not-member";
 withOwnerChatCreation("u1",()=>{
  db.prepare("INSERT INTO chats(id,kind,created_by) VALUES(?,'direct','u1')").run(privateId);
  for(const id of ["u-secretary","role_researcher"]) db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(privateId,id);
 });
 const before=count();
 const forbidden=await app.inject({method:"POST",url:`/api/threads/${privateId}/role-requests`,headers:headers(),payload:{role:"researcher",text:"No implicit join"}});
 expect(forbidden.statusCode).toBe(404);
 db.prepare("UPDATE chats SET archived_at='2026-01-03',closed_at='2026-01-03' WHERE id=?").run(target);
 try {
  const archived=await app.inject({method:"POST",url:`/api/threads/${target}/role-requests`,headers:headers(),payload:{role:"researcher",text:"Do not revive"}});
  expect(archived.statusCode).toBe(404);expect(count()).toBe(before);
  expect(db.prepare("SELECT archived_at,closed_at FROM chats WHERE id=?").get(target)).toEqual({archived_at:'2026-01-03',closed_at:'2026-01-03'});
 } finally {db.prepare("UPDATE chats SET archived_at=NULL,closed_at=NULL WHERE id=?").run(target);}
});
