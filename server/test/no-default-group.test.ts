import { afterAll, beforeAll, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db, { withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";

let app: FastifyInstance;
let ownerId: string;
let headers: { authorization: string };
beforeAll(async () => {
  app = await buildApp();
  const response = await app.inject({method:"POST",url:"/api/auth/register",
    payload:{name:"GroupOwner",email:"explicit-groups@test.example",password:"password123"}});
  expect(response.statusCode).toBe(200);
  ownerId = response.json().user.id;
  db.prepare("UPDATE users SET role='agent' WHERE role='owner'").run();
  db.prepare("UPDATE users SET role='owner' WHERE id=?").run(ownerId);
  headers = { authorization: "Bearer " + response.json().token };
});
afterAll(async () => { if (app) await app.close(); });

it("does not create a default group at startup, through the catalog, or through removed shared-thread endpoints", async () => {
  const count = () => db.prepare("SELECT id FROM chats WHERE kind='group' AND task_id IS NULL").all();
  expect(count()).toEqual([]);
  const rooms = await app.inject({url:"/api/threads/rooms",headers});
  expect(rooms.statusCode).toBe(200);
  expect(rooms.json().common.chat_id).toBe("");
  for (const [method,suffix] of [
    ["GET",""], ["GET","/artifacts"], ["GET","/artifacts/content"],
    ["POST","/participants"], ["POST","/pause"], ["POST","/artifacts"],
  ] as const) {
    expect((await app.inject({method,url:"/api/shared-thread"+suffix,headers})).statusCode).toBe(404);
  }
  expect(count()).toEqual([]);
  const saved=await app.inject({method:"POST",url:"/api/threads",headers,
    payload:{title:"Моя группа",kind:"group",member_ids:["role_builder","role_architect"]}});
  expect(saved.statusCode).toBe(200);
  expect(count()).toEqual([{id:saved.json().chat.id}]);
});

it("archives the historic default room without deleting its messages, never restoring it to lists", async () => {
  // Историческая архивная строка общего чата: фикстура для проверки миграции 263.
  withOwnerChatCreation(ownerId, () => {
    db.prepare("INSERT OR IGNORE INTO chats(id,title,kind,created_by,room_kind) VALUES('chat-shared','Общий тред','group',?,'common')").run(ownerId);
  });
  db.prepare("INSERT INTO chat_messages(id,from_user_id,chat_id,text,channel) VALUES(?,?,?,'Историческая запись','chat')")
    .run("legacy-group-history",ownerId,"chat-shared");
  db.prepare("DELETE FROM schema_migrations WHERE id='263_retire_default_shared_thread'").run();
  runMigrations();
  const historic=db.prepare("SELECT archived_at FROM chats WHERE id=?").get("chat-shared") as {archived_at:string|null};
  expect(historic.archived_at).toBeTruthy();
  expect(db.prepare("SELECT text FROM chat_messages WHERE id='legacy-group-history'").get()).toEqual({text:"Историческая запись"});
  const history=await app.inject({url:"/api/threads/chat-shared/messages",headers});
  expect(history.statusCode).toBe(200);
  expect(history.json().messages.some((m:{id:string})=>m.id==="legacy-group-history")).toBe(true);
  const active=(await app.inject({url:"/api/threads",headers})).json().chats;
  expect(active.map((chat:{id:string})=>chat.id)).not.toContain("chat-shared");
  // iOS archive reads include_closed and then filters archived_at.
  const archived=(await app.inject({url:"/api/threads?include_closed=1",headers})).json().chats;
  expect(archived.find((chat:{id:string})=>chat.id==="chat-shared")?.archived_at).toBeTruthy();
  expect((await app.inject({method:"POST",url:"/api/threads/chat-shared/unarchive",headers})).statusCode).toBe(410);
});
