import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { getOwnerIdsForChat } from "../src/lib/chatParticipants.js";

describe("getOwnerIdsForChat", () => {
  beforeAll(() => {
    migrate();
    runMigrations();
  });

  beforeEach(() => {
    db.prepare("DELETE FROM chats").run();
    withOwnerChatCreation("u1", () => {
      db.prepare("INSERT INTO chats(id,title,created_by,room_kind) VALUES('chat-participants-dm','Личка','u1','dm')").run();
      db.prepare("INSERT INTO chats(id,title,created_by,room_kind) VALUES('chat-participants-group','Группа','u1','personal')").run();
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
