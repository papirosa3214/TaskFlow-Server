import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { seedRoleAccounts } from "./helpers/seedOwner.js";
import { getOwnerIdsForChat } from "../src/lib/chatParticipants.js";

describe("getOwnerIdsForChat", () => {
  beforeAll(() => {
    migrate();
    runMigrations();
    seedRoleAccounts(db);
  });

  beforeEach(() => {
    db.prepare("DELETE FROM chats").run();
    withOwnerChatCreation("u1", () => {
      db.prepare("INSERT INTO chats(id,title,created_by,room_kind) VALUES('chat-participants-dm','Тред ролей','u1',NULL)").run();
      db.prepare("INSERT INTO chats(id,title,created_by,room_kind) VALUES('chat-participants-group','Группа','u1',NULL)").run();
      for(const id of ["role_builder","role_qa"]) db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES('chat-participants-dm',?)").run(id);
      db.prepare("INSERT INTO chat_members(chat_id,member_id) VALUES('chat-participants-group','u1')").run();
    });
  });

  afterAll(() => {
    db.prepare("DELETE FROM chats").run();
  });

  it("отдаёт владельцев лички", () => {
    const owners = (db.prepare("SELECT id FROM users WHERE role='owner'").all() as Array<{ id: string }>).map((r) => r.id);

    expect(new Set(getOwnerIdsForChat("chat-participants-dm"))).toEqual(new Set(owners));
  });

  it("не отдаёт владельцев группе", () => {
    expect(getOwnerIdsForChat("chat-participants-group")).toEqual([]);
  });
});
