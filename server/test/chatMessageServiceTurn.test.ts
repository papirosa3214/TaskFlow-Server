import crypto from "node:crypto";
import {afterAll, beforeAll, expect, it} from "vitest";
import {buildApp} from "../src/index.js";
import db, {withOwnerChatCreation} from "../src/db.js";
import {seedRoleAccounts} from "./helpers/seedOwner.js";
import {loadChatMessage} from "../src/lib/chatMessages.js";

// Владелец 16.11.2026: ответ, поднятый служебной подсказкой сторожа, не должен
// выглядеть обычной репликой роли. Сервер хранит метку в chat_messages.service_turn
// и отдаёт клиенту полем service_turn.

let app: any;
beforeAll(async () => { app = await buildApp(); await app.ready(); seedRoleAccounts(db); });
afterAll(async () => { await app.close(); });

function fixture(serviceTurn: string | null) {
  const chat = crypto.randomUUID();
  const message = crypto.randomUUID();
  withOwnerChatCreation("u1", () => {
    db.prepare("INSERT INTO chats(id,kind,created_by) VALUES(?,'group','u1')").run(chat);
  });
  for (const user of ["u1", "role_builder"]) db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES(?,?)").run(chat, user);
  db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,service_turn) VALUES(?,?,'role_builder','Ход',?)")
    .run(message, chat, serviceTurn);
  return {chat, message};
}

it("marks a server-raised answer as service turn", () => {
  const f = fixture("watchdog");
  const loaded = loadChatMessage(f.message);
  expect(loaded.service_turn).toBe("watchdog");
});

it("keeps a normal role answer free of the marker", () => {
  const f = fixture(null);
  expect(loadChatMessage(f.message).service_turn).toBeNull();
});
