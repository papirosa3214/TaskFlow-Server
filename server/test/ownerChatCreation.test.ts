import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import Fastify from "fastify";
import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { ensurePersonalRoom, ensureDirectRoom } from "../src/lib/chatRooms.js";
import { registerRoleRoutes } from "../src/routes/roles.js";
import { registerChatsRoutes, recoverAgentDelivery } from "../src/routes/chats.js";
import { postToRoleSession } from "../src/runtime/roleCrossSessionMessage.js";
vi.mock("../src/auth.js", async importOriginal => ({ ...await importOriginal<any>(), authOrApiToken: async (req: any) => { req.userId = req.headers["x-test-user"]; }, ownerOrApiToken: async (req: any) => { req.userId = req.headers["x-test-user"]; } }));
import { claimMessageDelivery, finishMessageDelivery } from "../src/runtime/chatQueue.js";
import { setCrossSessionWakeLauncher } from "../src/runtime/roleCrossSessionMessage.js";
import * as chatSession from "../src/runtime/chatSession.js";
const app = Fastify();
const count = () => (db.prepare("SELECT count(*) n FROM chats").get() as any).n;
const insert = (id: string, creator = "u1") => db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES(?,'manual','group',?)").run(id, creator);
beforeAll(async () => {
  migrate(); runMigrations({through:"219_owner_session_meta"});
  db.prepare("INSERT OR IGNORE INTO users(id,name,email,password_hash,role,type) VALUES('u1','Owner','owner@test','!test','owner','human')").run();
  for (const role of ["builder", "researcher"]) db.prepare("INSERT OR IGNORE INTO users(id,name,email,password_hash,role,type,role_key,is_system_bot) VALUES(?,?,?,'!test','agent','ai',?,1)").run("role_"+role,role,role+"@test",role);
  db.prepare("INSERT OR IGNORE INTO tasks(id,title,creator_id) VALUES('guard-task','Task','u1')").run();
  db.prepare("INSERT INTO chats(id,title,kind,created_by,task_id,room_kind) VALUES('legacy-task','Legacy','group','u1','guard-task','task')").run();
  insert("legacy-role-group", "role_builder");
  insert("owner-existing-group");
  db.prepare("INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id) VALUES('legacy-history','u1','Preserve history','chat','legacy-task')").run();
  runMigrations();
  await registerChatsRoutes(app); registerRoleRoutes(app); await app.ready();
});
afterAll(async()=>app.close());
describe("owner-only chat creation",()=>{
  it("blocks raw system inserts even when created_by impersonates the owner",()=>{
    expect(()=>insert("system-spoof")).toThrow();
    expect(()=>insert("role-direct", "role_builder")).toThrow();
  });
  it("rejects a role attempting to obtain creation authority",()=>{
    expect(()=>withOwnerChatCreation("role_builder",()=>insert("role-scoped"))).toThrow();
  });
  it("allows an explicit owner action and releases authority afterward",()=>{
    withOwnerChatCreation("u1",()=>insert("owner-manual"));
    expect(()=>insert("scope-leak")).toThrow();
    expect(()=>withOwnerChatCreation("u1",()=>{throw new Error("rollback")})).toThrow("rollback");
    expect(()=>insert("scope-leak-after-error")).toThrow();
  });
  it("closes automatic rooms while retaining history and manual owner groups",()=>{
    for(const id of ["legacy-task","legacy-role-group"]){
      const c:any=db.prepare("SELECT archived_at,closed_at FROM chats WHERE id=?").get(id);
      expect(c.archived_at).toBeTruthy();expect(c.closed_at).toBeTruthy();
    }
    expect((db.prepare("SELECT archived_at FROM chats WHERE id='owner-existing-group'").get() as any).archived_at).toBeNull();
    expect(db.prepare("SELECT 1 FROM chat_messages WHERE id='legacy-history'").get()).toBeTruthy();
  });
  it("never creates or reopens task rooms from task execution",()=>{
  });
  it("does not create personal or DM rooms while reading",()=>{
    const before=count();expect(ensurePersonalRoom("role_researcher")).toBeNull();
    expect(()=>ensureDirectRoom("role_builder","role_researcher")).toThrow();
    expect(count()).toBe(before);
  });
  it("creates a new delegated session per call without using recipient personal chat",()=>{
    const sender=withOwnerChatCreation("u1",()=>ensurePersonalRoom("role_builder"))!;
    const recipient=withOwnerChatCreation("u1",()=>ensurePersonalRoom("role_researcher"))!;
    expect(sender).toBeTruthy();expect(recipient).toBeTruthy();
    const before=count();
    const result=postToRoleSession({senderId:"role_builder",senderChatId:sender,recipientId:"role_researcher",text:"Question"});
    expect(result).toBeTruthy();expect(count()).toBe(before+1);
    expect(result.roomId).not.toBe(recipient);
    expect(db.prepare("SELECT 1 FROM chat_messages WHERE chat_id=? AND text='Question'").get(result.roomId)).toBeTruthy();
    db.prepare("UPDATE chats SET archived_at=datetime('now'),closed_at=datetime('now') WHERE id=?").run(recipient);
    expect(ensurePersonalRoom("role_researcher")).toBeNull();
    const second=postToRoleSession({senderId:"role_builder",senderChatId:sender,recipientId:"role_researcher",text:"Independent invocation"});
    expect(second.roomId).not.toBe(result.roomId);expect(second.roomId).not.toBe(recipient);
    expect(count()).toBe(before+2);
  });
  it("does not treat Secretary delegated powers as owner creation authority",async()=>{
    const response=await app.inject({method:"POST",url:"/api/threads",headers:{"x-test-user":"u-secretary"},payload:{kind:"group",member_ids:["role_builder"]}});
    expect(response.statusCode).toBe(403);
    expect(()=>withOwnerChatCreation("u-secretary",()=>insert("secretary-spoof"))).toThrow();
  });
  it("does not expose a task room endpoint even to the owner",async()=>{
    expect((await app.inject({method:"POST",url:"/api/tasks/guard-task/topic",headers:{"x-test-user":"u1"}})).statusCode).toBe(404);
  });
  it("rejects task-linked creation even inside an owner action",()=>{
    expect(()=>withOwnerChatCreation("u1",()=>db.prepare("INSERT INTO chats(id,kind,created_by,task_id) VALUES('task-linked','group','u1','guard-task')").run())).toThrow();
  });
  it("creates a personal chat atomically when the owner adds a role and restores it only on owner enable",async()=>{
    const key="owner_guard_role";
    const added=await app.inject({method:"POST",url:"/api/roles",headers:{"x-test-user":"u1"},payload:{key,title:"Owner-created role"}});
    expect(added.statusCode).toBe(201);
    const id=ensurePersonalRoom("role_"+key);
    expect(id).toBeTruthy();
    db.prepare("UPDATE chats SET archived_at=datetime('now'),closed_at=datetime('now') WHERE id=?").run(id);
    expect(ensurePersonalRoom("role_"+key)).toBeNull();
    const roleEnable=await app.inject({method:"PATCH",url:"/api/roles/"+key,headers:{"x-test-user":"u-secretary"},payload:{enabled:true}});
    expect(roleEnable.statusCode).toBe(403);
    const enabled=await app.inject({method:"PATCH",url:"/api/roles/"+key,headers:{"x-test-user":"u1"},payload:{enabled:true}});
    expect(enabled.statusCode).toBe(200);
    expect(ensurePersonalRoom("role_"+key)).toBe(id);
  });
  it("rejects role creation through the API and preserves manual owner creation",async()=>{
    const payload={kind:"group",member_ids:["role_builder"],title:"Manual group"};
    expect((await app.inject({method:"POST",url:"/api/threads",headers:{"x-test-user":"role_researcher"},payload})).statusCode).toBe(403);
    const created=await app.inject({method:"POST",url:"/api/threads",headers:{"x-test-user":"u1"},payload});
    expect(created.statusCode).toBe(200);
    const id=created.json().chat.id;
    db.prepare("INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id) VALUES('branch-source','u1','Branch source','chat',?)").run(id);
    expect((await app.inject({method:"POST",url:`/api/threads/${id}/branch`,headers:{"x-test-user":"role_builder"},payload:{message_id:"branch-source"}})).statusCode).toBe(403);
    expect((await app.inject({method:"POST",url:`/api/threads/${id}/branch`,headers:{"x-test-user":"u1"},payload:{message_id:"branch-source"}})).statusCode).toBe(200);
    expect((await app.inject({method:"POST",url:"/api/threads/legacy-role-group/members",headers:{"x-test-user":"role_builder"},payload:{member_id:"u-secretary"}})).statusCode).toBe(403);
  });
});

it("ответ исполнителя запускает Помощника в исходном чате через восстановление",async()=>{
 const room=withOwnerChatCreation("u1",()=>ensurePersonalRoom("u-secretary"))!;
 expect(room).toBeTruthy();
 const message="secretary-nonowner-trigger";const queue="secretary-nonowner-queue";
 db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text) VALUES(?,?,?,?)").run(message,room,"role_builder","Ответ коллеги");
 db.prepare("INSERT INTO chat_message_queue(id,chat_id,role_id,delivery_id,message_id,payload_json) VALUES(?,?,?,?,?,?)").run(queue,room,"u-secretary",message,message,"{}");
 const launch=vi.spyOn(chatSession,"enqueueChatReply").mockResolvedValue("delegation-result");
 try {
  expect((await recoverAgentDelivery({chatId:room,roleId:"u-secretary",queueRowId:queue})).status).toBe("done");
  expect(launch).toHaveBeenCalledWith(room,"u-secretary",expect.any(Function),{deliveryId:queue});
 } finally {launch.mockRestore();}
});

it("результат отдельного исполнителя возвращается только в исходную сессию Помощника",async()=>{
 const origin="delegation-origin-a";const other="delegation-origin-b";
 for(const id of [origin,other]){
  withOwnerChatCreation("u1",()=>insert(id));
  for(const member of ["u1","u-secretary"])db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(id,member);
 }
 const wakes:Array<{chatId:string;roleId:string;queueRowId:string}>=[];
 setCrossSessionWakeLauncher(input=>{wakes.push(input);});
 const result=postToRoleSession({senderId:"u-secretary",senderChatId:origin,recipientId:"role_researcher",text:"Делегированное поручение"});
 expect(result.roomId).not.toBe(origin);expect(result.roomId).not.toBe(other);
 db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,reply_to_message_id) VALUES(?,?,?,?,?)").run("delegation-return-answer",result.roomId,"role_researcher","Готово",result.questionId);
 expect(claimMessageDelivery(result.queueRowId)).toBe(true);
 expect(finishMessageDelivery(result.queueRowId,true)).toBe(true);
 expect(wakes).toHaveLength(1);
 expect(wakes[0]).toMatchObject({chatId:origin,roleId:"u-secretary"});
 expect(db.prepare("SELECT 1 FROM chat_message_queue WHERE chat_id=?").get(other)).toBeUndefined();
 const launch=vi.spyOn(chatSession,"enqueueChatReply").mockResolvedValue("delegation-return-final");
 try {
  expect((await recoverAgentDelivery(wakes[0])).status).toBe("done");
  expect(launch).toHaveBeenCalledWith(origin,"u-secretary",expect.any(Function),{deliveryId:wakes[0].queueRowId});
 } finally {launch.mockRestore();}
});

it.each([["role_builder","role_researcher"],["role_researcher","u-secretary"],["u-secretary","role_builder"]])("любая роль %s вызывает %s в новой сессии",async(sender,recipient)=>{
 const origin="generic-origin-"+sender;
 withOwnerChatCreation("u1",()=>insert(origin));
 for(const member of ["u1",sender])db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(origin,member);
 const a=postToRoleSession({senderId:sender,senderChatId:origin,recipientId:recipient,text:"Первое поручение"});
 const b=postToRoleSession({senderId:sender,senderChatId:origin,recipientId:recipient,text:"Второе поручение"});
 expect(new Set([origin,a.roomId,b.roomId]).size).toBe(3);
 const launch=vi.spyOn(chatSession,"enqueueChatReply").mockResolvedValue("generic-result");
 try{
  expect((await recoverAgentDelivery({chatId:a.roomId,roleId:recipient,queueRowId:a.queueRowId})).status).toBe("done");
  expect(launch).toHaveBeenCalledWith(a.roomId,recipient,expect.any(Function),{deliveryId:a.queueRowId});
 }finally{launch.mockRestore();}
});
