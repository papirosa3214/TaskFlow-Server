// Ход роли в строке комнаты (владелец 27.10.2026): идёт ход или нет.
import crypto from "node:crypto";
import { beforeAll, afterAll, it, expect } from "vitest";
import { buildApp } from "../src/index.js";
import db, { withOwnerChatCreation } from "../src/db.js";
import { seedRoleAccounts } from "./helpers/seedOwner.js";
import { testRoleThread } from "./helpers/ordinaryThread.js";
import { roomTurn, roomsSnapshot } from "../src/lib/chatRooms.js";
import { chatRunStopReason } from "../src/runtime/chatLiveTurn.js";

const role = "role_builder";
let app: any;
beforeAll(async () => { app = await buildApp(); await app.ready(); seedRoleAccounts(db); });
afterAll(async () => { await app.close(); });

function room(readAt: string | null = "2026-10-27 10:00:00") {
  const chatId = crypto.randomUUID();
  withOwnerChatCreation("u1", () => db.prepare("INSERT INTO chats(id,kind,created_by) VALUES(?,'direct','u1')").run(chatId));
  db.prepare("INSERT INTO chat_members(chat_id,member_id,last_read_at) VALUES(?,'u1',?)").run(chatId, readAt);
  db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(chatId, role);
  return chatId;
}
function reply(chatId: string, stopReason: string | null, at = "2026-10-27 11:00:00") {
  db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,stop_reason,created_at) VALUES(?,?,?,?,?,?)")
    .run(crypto.randomUUID(), chatId, role, "Ответ", stopReason, at);
}

it("идёт ход — running", () => {
  const chatId = room();
  reply(chatId, null);
  db.prepare(`INSERT INTO chat_message_queue(id,chat_id,role_id,delivery_id,payload_json,status) VALUES(?,?,?,?,'{}','picked')`)
    .run(crypto.randomUUID(), chatId, role, crypto.randomUUID());
  expect(roomTurn(chatId)).toEqual({ running: true, status: "working" });
});

it("прерванный ответ не считается выполненным", () => {
  const chatId = room();
  reply(chatId, "error");
  expect(roomTurn(chatId)).toEqual({ running: false, status: null });
});

it("причина обрыва: лимит отдельно от сбоя", () => {
  expect(chatRunStopReason(false, null)).toBeNull();
  expect(chatRunStopReason(true, null)).toBe("owner_interrupt");
  expect(chatRunStopReason(false, Object.assign(new Error("x"), { code: "CHAT_ACTION_BUDGET" }))).toBe("limit");
  expect(chatRunStopReason(false, Object.assign(new Error("x"), { code: "CHAT_RUN_CEILING" }))).toBe("limit");
  expect(chatRunStopReason(false, new Error("429 Too Many Requests: rate limit exceeded"))).toBe("limit");
  expect(chatRunStopReason(false, Object.assign(new Error("x"), { code: "CHAT_RUN_IDLE" }))).toBe("error");
});

it("pending delivery is waiting; completed reply is done; empty chat has no status", () => {
  const id = room();
  expect(roomTurn(id)).toEqual({ running: false, status: null });
  reply(id, null);
  expect(roomTurn(id)).toEqual({ running: false, status: "done" });
  const q = crypto.randomUUID();
  db.prepare("INSERT INTO chat_message_queue(id,chat_id,role_id,delivery_id,payload_json,status) VALUES(?,?,?,?,'{}','pending')").run(q,id,role,q);
  expect(roomTurn(id)).toEqual({ running: false, status: "waiting" });
});
it("open owner question takes priority over a picked delivery and clears after answer", () => {
  const id = room(); const q = crypto.randomUUID();
  db.prepare("INSERT INTO chat_message_queue(id,chat_id,role_id,delivery_id,payload_json,status) VALUES(?,?,?,?,'{}','picked')").run(q,id,role,q);
  db.prepare("INSERT INTO chat_questions(id,chat_id,role_id,payload_json) VALUES(?,?,?,'{}')").run(q,id,role);
  expect(roomTurn(id)).toEqual({ running: true, status: "blocked" });
  db.prepare("UPDATE chat_questions SET status='answered' WHERE id=?").run(q);
  expect(roomTurn(id)).toEqual({ running: true, status: "working" });
});
it("старый открытый вопрос не держит «Заблокировано» после новых сообщений", () => {
  const id = room();
  const q = crypto.randomUUID();
  db.prepare("INSERT INTO chat_questions(id,chat_id,role_id,payload_json,created_at) VALUES(?,?,?,'{}','2026-11-27 10:00:00')").run(q,id,role);
  db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,created_at) VALUES(?,?,'u1','Другое поручение','2026-12-05 19:00:00')").run(crypto.randomUUID(),id);
  reply(id,null,"2026-12-05 19:01:00");
  expect(roomTurn(id).status).not.toBe("blocked");
});

it("свежий вопрос по-прежнему блокирует", () => {
  const id = room();
  db.prepare("INSERT INTO chat_questions(id,chat_id,role_id,payload_json,created_at) VALUES(?,?,?,'{}','2026-12-05 19:00:00')").run(crypto.randomUUID(),id,role);
  expect(roomTurn(id).status).toBe("blocked");
});

it("needs_human blocks until a new owner message", () => {
  const id = room(); reply(id,null);
  db.prepare("UPDATE chat_messages SET role_envelope_json=? WHERE chat_id=?").run(JSON.stringify({needs_human:true}),id);
  expect(roomTurn(id).status).toBe("blocked");
  db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,created_at) VALUES(?,?,'u1','Продолжай','2026-11-15 10:00:00')").run(crypto.randomUUID(),id);
  expect(roomTurn(id).status).toBeNull();
});

it("работа роли в другом чате не зажигает личную комнату",()=>{
 const personal=withOwnerChatCreation("u1",()=>testRoleThread(role));
 expect(personal).toBeTruthy();
 const other=room();const id=crypto.randomUUID();
 db.prepare("INSERT INTO chat_message_queue(id,chat_id,role_id,delivery_id,payload_json,status) VALUES(?,?,?,?,?,?)").run(id,other,role,id,"{}","picked");
 const row=roomsSnapshot().roles.find(r=>r.id===role)!;
 expect(row.personal_chat_id).toBeNull();
 expect(roomTurn(personal!).running).toBe(false);
});
