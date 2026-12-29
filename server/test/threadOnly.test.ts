import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApp } from "../src/index.js";
import db, { withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { createRoleThread, roomsSnapshot } from "../src/lib/chatRooms.js";
import { postMemoryUpdateChip } from "../src/runtime/memoryObserverChatChip.js";
import { demoteSeededOwner, seedRoleAccounts } from "./helpers/seedOwner.js";
let app: Awaited<ReturnType<typeof buildApp>>, owner: string, token: string;
beforeAll(async () => {
  app = await buildApp(); demoteSeededOwner(db); seedRoleAccounts(db);
  const res = await app.inject({method:"POST",url:"/api/auth/register",payload:{name:"Thread owner",email:"thread-owner@synthetic.test",password:"password123"}});
  owner=res.json().user.id; token=res.json().token;
  db.prepare("UPDATE users SET role='owner' WHERE id=?").run(owner);
});
afterAll(async()=>{ await app.close(); });
const request=(method:any,url:string,payload?:any)=>app.inject({method,url,payload,headers:{authorization:`Bearer ${token}`}});
it("retires role-addressed room creation without creating any chat",async()=>{
  const before=(db.prepare("SELECT count(*) n FROM chats").get() as any).n;
  expect((await request("POST","/api/threads/with-role",{role_id:"role_builder"})).statusCode).toBe(410);
  expect((db.prepare("SELECT count(*) n FROM chats").get() as any).n).toBe(before);
});
it("creates independent normal thread IDs for the same role",async()=>{
  const a=await request("POST","/api/threads",{member_ids:["role_builder"]});
  const b=await request("POST","/api/threads",{member_ids:["role_builder"]});
  expect(a.statusCode).toBe(200); expect(b.statusCode).toBe(200);
  expect(a.json().chat.id).not.toBe(b.json().chat.id);
  for(const res of [a,b]) expect(db.prepare("SELECT room_kind FROM chats WHERE id=?").get(res.json().chat.id)).toEqual({room_kind:null});
});
it("preserves legacy thread IDs, members, messages and archive flags during migration",()=>{
  withOwnerChatCreation(owner,()=>{
    db.prepare("INSERT INTO chats(id,kind,created_by,room_kind,archived_at,closed_at) VALUES('legacy-personal','direct',?,'personal','2026-01-02','2026-01-03')").run(owner);
    db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES('legacy-personal',?)").run(owner);
    db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES('legacy-personal','role_builder')").run();
    db.prepare("INSERT INTO chats(id,kind,created_by,room_kind) VALUES('legacy-dm','direct',?,'dm')").run(owner);
  });
  db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text) VALUES('legacy-message','legacy-personal',?,'Synthetic preserved history')").run(owner);
  db.prepare("DELETE FROM schema_migrations WHERE id='290_thread_only_chats'").run();
  runMigrations();
  expect(db.prepare("SELECT id,room_kind,archived_at,closed_at FROM chats WHERE id='legacy-personal'").get()).toEqual({id:'legacy-personal',room_kind:null,archived_at:'2026-01-02',closed_at:'2026-01-03'});
  expect(db.prepare("SELECT room_kind FROM chats WHERE id='legacy-dm'").get()).toEqual({room_kind:null});
  expect((db.prepare("SELECT count(*) n FROM chat_members WHERE chat_id='legacy-personal'").get() as any).n).toBe(2);
  expect(db.prepare("SELECT text FROM chat_messages WHERE id='legacy-message'").get()).toEqual({text:'Synthetic preserved history'});
});
it("snapshot has no personal destination and memory update without source never creates one",()=>{
  const before=(db.prepare("SELECT count(*) n FROM chats").get() as any).n;
  postMemoryUpdateChip({author_id:"role_builder",role_key:"builder",task_id:null},{title:"Synthetic",kind:"lesson",confidence:1});
  expect((db.prepare("SELECT count(*) n FROM chats").get() as any).n).toBe(before);
  expect(db.prepare("SELECT 1 FROM chat_messages WHERE text='Память обновлена · Synthetic'").get()).toBeUndefined();
  for(const role of roomsSnapshot().roles) expect(role).toMatchObject({personal_chat_id:null,personal_turn:null,working:false,last_message:null,dms:[]});
});

it("a child requires source membership and a distinct ID for each call",async()=>{
  const source=(await request("POST","/api/threads",{member_ids:["role_builder"]})).json().chat.id;
  const before=(db.prepare("SELECT count(*) n FROM chats").get() as any).n;
  expect(()=>createRoleThread("role_qa","role_researcher",source)).toThrow("Отправитель не участвует");
  expect((db.prepare("SELECT count(*) n FROM chats").get() as any).n).toBe(before);
  const first=createRoleThread("role_builder","role_qa",source),second=createRoleThread("role_builder","role_qa",source);
  expect(first).not.toBe(second);
  expect(db.prepare("SELECT room_kind,parent_chat_id,call_role_id,call_state FROM chats WHERE id=?").get(first)).toEqual({room_kind:null,parent_chat_id:source,call_role_id:"role_qa",call_state:"open"});
  expect((db.prepare("SELECT member_id FROM chat_members WHERE chat_id=? ORDER BY member_id").all(first) as any[]).map(r=>r.member_id)).toEqual(["role_builder","role_qa"]);
});
