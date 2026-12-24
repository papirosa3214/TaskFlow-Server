// Граница «Новая сессия» (владелец 20.11.2026): до метки роли история для модели пуста.
import { beforeAll, describe, expect, it } from "vitest";
import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { historyBefore, historySince } from "../src/lib/chatHistoryModel.js";

const C = "marker-bound-chat";
const put = (id: string, from: string, text: string, marker = 0) =>
  db.prepare("INSERT INTO chat_messages (id, chat_id, from_user_id, text, channel, is_session_marker) VALUES (?, ?, ?, ?, \x27chat\x27, ?)").run(id, C, from, text, marker);

describe("граница «Новая сессия»: до метки роли история пуста", () => {
  beforeAll(() => {
    migrate(); runMigrations();
    for (const u of ["role_builder", "role_designer"]) db.prepare("INSERT OR IGNORE INTO users(id,name,role) VALUES (?,?,?)").run(u, u, "agent");
    withOwnerChatCreation("u1", () => db.prepare("INSERT OR REPLACE INTO chats(id,title,kind,created_by) VALUES (?,?,\x27group\x27,\x27u1\x27)").run(C, "Тест"));
    put("mb1", "u1", "до метки 1");
    put("mb2", "role_builder", "до метки 2");
    put("mb-marker", "role_builder", "Новая сессия", 1);
    put("mb3", "u1", "после метки");
    put("mb-trigger", "u1", "новый вопрос");
  });
  it("первый ход сессии видит только сообщения после метки, не до неё", () => {
    const rows = historyBefore(C, "mb-trigger", 20, "role_builder") as Array<{ id: string }>;
    expect(rows.map((r) => r.id)).toEqual(["mb3"]);
  });
  it("метка другой роли границей для этой не служит", () => {
    const rows = historyBefore(C, "mb-trigger", 20, "role_designer") as Array<{ id: string }>;
    expect(rows.map((r) => r.id).sort()).toEqual(["mb1", "mb2", "mb3"]);
  });
  it("без роли в вызове поведение прежнее (границы нет)", () => {
    const rows = historyBefore(C, "mb-trigger", 20) as Array<{ id: string }>;
    expect(rows.map((r) => r.id).sort()).toEqual(["mb1", "mb2", "mb3"]);
  });
  it("продолжение сессии тоже не заходит за метку", () => {
    const own = historySince(C, "mb-trigger", "role_builder", 30) as Array<{ id: string }>;
    expect(own.map((r) => r.id)).toEqual(["mb3"]);
  });
});
