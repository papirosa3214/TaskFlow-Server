import { beforeAll, describe, expect, it } from "vitest";
import db, { migrate, withOwnerChatCreation } from "../../src/db.js";
import { runMigrations } from "../../src/migrations.js";
import { unansweredOwnerMessages } from "../../src/runtime/chatTurnResume.js";

const CHAT_ID = "chat-visor-system-resume";

beforeAll(() => {
  migrate();
  runMigrations();
  withOwnerChatCreation("u1", () => {
    db.prepare("INSERT OR REPLACE INTO chats (id,title,kind,created_by) VALUES (?,?,'direct','u1')").run(CHAT_ID, "Visor system resume");
    db.prepare("INSERT OR REPLACE INTO chat_members (chat_id,member_id) VALUES (?, 'u1')").run(CHAT_ID);
  });
  for (const [id, from, type] of [
    ["visor-resume-human", "u1", null],
    ["visor-resume-system", "taskflow_system", "system"],
  ] as const) {
    db.prepare("INSERT OR REPLACE INTO chat_messages (id,chat_id,from_user_id,text,channel,message_type) VALUES (?,?,?,?,'chat',?)")
      .run(id, CHAT_ID, from, id, type);
  }
});

describe("unanswered owner messages", () => {
  it("не поднимает ход по системной карточке Visor", () => {
    const ids = unansweredOwnerMessages(CHAT_ID).map((row) => row.id);
    expect(ids).toContain("visor-resume-human");
    expect(ids).not.toContain("visor-resume-system");
  });
});
