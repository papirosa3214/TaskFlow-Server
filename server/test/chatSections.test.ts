import {beforeAll,afterAll,it,expect,vi} from "vitest";
import db,{withOwnerChatCreation} from "../src/db.js";
import {buildApp} from "../src/index.js";
import {rememberChatSessionDetails} from "../src/lib/chatSessionDetails.js";
import {seedRoleAccounts} from "./helpers/seedOwner.js";
import * as routing from "../src/roleRouting.js";
import {roomsSnapshot} from "../src/lib/chatRooms.js";
let app:any;
beforeAll(async()=>{app=await buildApp();await app.ready();seedRoleAccounts(db);
 withOwnerChatCreation("u1",()=>{db.prepare("INSERT INTO chats(id,kind,created_by,title) VALUES('section-chat','group','u1','Сохранить')").run();});
 db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES('section-chat','u1')").run();
 db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text) VALUES('section-msg','section-chat','u1','история')").run();
});
afterAll(async()=>app?.close());
const auth=(id="u1")=>({authorization:"Bearer "+app.jwt.sign({id})});
async function create(name:string){const r=await app.inject({method:"POST",url:"/api/chat-sections",headers:auth(),payload:{name,chat_ids:["section-chat"]}});expect(r.statusCode).toBe(201);return r.json().section;}
it("does not create default sections",async()=>{const r=await app.inject({url:"/api/chat-sections",headers:auth()});expect(r.statusCode).toBe(200);expect(r.json().sections).toEqual([]);});
it("one conversation belongs to several sections without copying messages",async()=>{
 const a=await create("Тема А"),b=await create("Тема Б");
 const r=(await app.inject({url:"/api/chat-sections",headers:auth()})).json();
 for(const id of [a.id,b.id])expect(r.sections.find((s:any)=>s.id===id).chat_ids).toEqual(["section-chat"]);
 expect((db.prepare("SELECT count(*) n FROM chat_messages WHERE chat_id='section-chat'").get() as any).n).toBe(1);
 await app.inject({method:"DELETE",url:"/api/chat-sections/"+a.id,headers:auth()});
 expect(db.prepare("SELECT 1 FROM chats WHERE id='section-chat'").get()).toBeTruthy();
 expect(db.prepare("SELECT 1 FROM chat_messages WHERE id='section-msg'").get()).toBeTruthy();
});
it("membership update is atomic and role accounts cannot manage sections",async()=>{
 const a=await create("Атомарность");
 const denied=await app.inject({method:"PATCH",url:"/api/chat-sections/"+a.id,headers:auth(),payload:{name:"changed",chat_ids:["section-chat","missing"]}});
 expect(denied.statusCode).toBe(404);
 const state=(await app.inject({url:"/api/chat-sections",headers:auth()})).json().sections.find((s:any)=>s.id===a.id);
 expect(state.name).toBe("Атомарность");expect(state.chat_ids).toEqual(["section-chat"]);
 const r=await app.inject({method:"POST",url:"/api/chat-sections",headers:auth("role_builder"),payload:{name:"role"}});expect(r.statusCode).toBe(403);
});

it("session folder and model come from runtime without allocating workspaces on reads",async()=>{
 db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES('section-chat','role_builder')").run();
 rememberChatSessionDetails("section-chat","role_builder","actual-session","provider/chosen-model","/workspace/actual");
 const r=await app.inject({url:"/api/threads",headers:auth()});expect(r.statusCode).toBe(200);
 const c=r.json().chats.find((c:any)=>c.id==="section-chat");
 expect(c.working_directory).toBe("/workspace/actual");expect(c.session_model).toBe("provider/chosen-model");
});
it("foreign sections cannot be edited or read through another owner",async()=>{
 db.prepare("INSERT INTO users(id,name,email,password_hash,role,type) VALUES('section-other','Other','section-other@test','!test','owner','human')").run();
 const a=await create("Чужой раздел");
 const r=await app.inject({method:"DELETE",url:"/api/chat-sections/"+a.id,headers:auth("section-other")});expect(r.statusCode).toBe(404);
 expect((await app.inject({url:"/api/chat-sections",headers:auth("section-other")})).json().sections).toEqual([]);
});

it("runtime model beats configured preference and routing failure cannot hide chats",async()=>{
 db.prepare("INSERT INTO chat_session_preferences(chat_id,model) VALUES('section-chat','configured/model') ON CONFLICT(chat_id) DO UPDATE SET model=excluded.model").run();
 const spy=vi.spyOn(routing,"loadRoleRouting").mockImplementation(()=>{throw new Error("bad routing");});
 try {const r=await app.inject({url:"/api/threads",headers:auth()});expect(r.statusCode).toBe(200);expect(r.json().chats.find((c:any)=>c.id==="section-chat").session_model).toBe("provider/chosen-model");expect(spy.mock.calls.length).toBeLessThanOrEqual(1);}finally{spy.mockRestore();}
});
it("single-chat membership changes preserve concurrent additions",async()=>{
 const a=await create("Конкурентно");
 withOwnerChatCreation("u1",()=>db.prepare("INSERT INTO chats(id,kind,created_by) VALUES('section-second','group','u1')").run());
 db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES('section-second','u1')").run();
 expect((await app.inject({method:"PUT",url:`/api/chat-sections/${a.id}/chats/section-second`,headers:auth()})).statusCode).toBe(200);
 const r=await app.inject({method:"DELETE",url:`/api/chat-sections/${a.id}/chats/section-chat`,headers:auth()});
 expect(r.statusCode).toBe(200);expect(r.json().section.chat_ids).toEqual(["section-second"]);
 expect((await app.inject({method:"PUT",url:`/api/chat-sections/${a.id}/chats/missing`,headers:auth()})).statusCode).toBe(404);
});
it("active peer role message lights both avatars, then terminal state removes both links",()=>{
 const c={question_id:"peer:badge-test",recipient_id:"role_qa",terminal:false,status:"queued",call_kind:"role_message"};
 db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,message_type,steps) VALUES('badge-test','section-chat','role_builder','names are irrelevant','system',?)").run(JSON.stringify({coordination:c}));
 const links=()=>roomsSnapshot().roles.filter(r=>["role_builder","role_qa"].includes(r.id)).map((r:any)=>({id:r.id,links:r.communication_links}));
 const active=links();expect(active).toHaveLength(2);
 for(const role of active){expect(role.links).toHaveLength(1);expect(role.links[0]).toMatchObject({message_id:"badge-test",pair:["role_builder","role_qa"].sort().join(":"),peer_id:role.id==="role_builder"?"role_qa":"role_builder"});}
 db.prepare("UPDATE chat_messages SET steps=? WHERE id='badge-test'").run(JSON.stringify({coordination:{...c,terminal:true,status:"answered"}}));
 for(const role of links())expect(role.links).toEqual([]);
});

it("selected workspace label survives before the first runtime session",async()=>{
 withOwnerChatCreation("u1",()=>db.prepare("INSERT INTO chats(id,kind,created_by,workspace) VALUES(?,?,?,?)").run("section-before-run","group","u1","/selected/workspace"));
 db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run("section-before-run","u1");
 db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run("section-before-run","role_builder");
 const r=await app.inject({url:"/api/threads",headers:auth()});
 expect(r.statusCode).toBe(200);
 const c=r.json().chats.find((c:any)=>c.id==="section-before-run");
 expect(c.working_directory).toBeNull();
 expect(c.workspace_label).toBe("Выбрано: /selected/workspace");
});

it("closed historical coordination never leaves communication bubbles on either avatar",()=>{
 withOwnerChatCreation("u1",()=>db.prepare("INSERT INTO chats(id,kind,created_by,closed_at,archived_at) VALUES(?,?,?,datetime('now'),datetime('now'))").run("old-badge-room","group","u1"));
 const c={question_id:"peer:closed-badge",recipient_id:"role_qa",child_chat_id:"old-badge-room",terminal:false,status:"thinking",call_kind:"role_message"};
 db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,message_type,steps) VALUES(?,?,?,?,?,?)").run("stale-badge","section-chat","role_builder","Старое обращение","system",JSON.stringify({coordination:c}));
 const roles=roomsSnapshot().roles.filter(r=>["role_builder","role_qa"].includes(r.id));
 for(const role of roles)expect(role.communication_links.some((link:any)=>link.message_id==="stale-badge")).toBe(false);
});

it.each(["subagent", "plan_help", "topic_meeting", undefined])(
 "non-peer coordination (%s) does not light either avatar even while active",
 (callKind) => {
  const id = "not-peer-" + (callKind ?? "legacy");
  const c = { question_id: "subagent:" + id, recipient_id: "role_qa", child_chat_id: "section-chat",
    terminal: false, status: "thinking", call_kind: callKind };
  db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,message_type,steps) VALUES(?,'section-chat','role_builder','Вызов','system',?)")
    .run(id, JSON.stringify({ coordination: c }));
  const roles = roomsSnapshot().roles.filter(r => ["role_builder", "role_qa"].includes(r.id));
  expect(roles).toHaveLength(2);
  for (const role of roles) expect(role.communication_links.some(link => link.message_id === id)).toBe(false);
 },
);

it("notifies only the owner after successful section mutation, not reads or denied writes", async () => {
 const { addClient, removeClient } = await import("../src/ws.js");
 const messages: any[] = [], otherMessages: any[] = [];
 const socket = { readyState: 1, send: (msg: string) => messages.push(JSON.parse(msg)) };
 const other = { readyState: 1, send: (msg: string) => otherMessages.push(JSON.parse(msg)) };
 addClient("u1", socket); addClient("role_builder", other);
 const updates = () => messages.filter(m => m.type === "chat:sections_changed");
 try {
  await app.inject({url:"/api/chat-sections",headers:auth()});
  expect(updates()).toHaveLength(0);
  const a = await create("События разделов");
  expect(updates()).toEqual([{type:"chat:sections_changed"}]);
  await app.inject({method:"PATCH",url:"/api/chat-sections/"+a.id,headers:auth("role_builder"),payload:{name:"denied"}});
  expect(updates()).toHaveLength(1);
  expect(otherMessages.some(m => m.type === "chat:sections_changed")).toBe(false);
 } finally { removeClient("u1",socket); removeClient("role_builder",other); }
});
