// Полноценная регистрация background-сессий (спека v1.2 §2).
// Проверяем сценарий целиком: фоновая автоматизация получает строку в
// sessions с типом background и origin cron, а её исполнение — строку в
// реестре runs, связанную с той же сессией.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { sessionPath } from "../src/runtime/roleHome.js";
import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { registerBackgroundSession } from "../src/lib/chatSessionModel.js";
import { getRun, runsOfChat } from "../src/lib/runRegistry.js";

migrate();
runMigrations();

db.prepare("INSERT OR IGNORE INTO users(id,name,email,password_hash,role,type) VALUES('u1','Owner','owner@test','!test','owner','human')").run();
db.prepare(`INSERT OR IGNORE INTO users(id,name,email,password_hash,role,role_key,type,is_system_bot)
  VALUES('role_builder','builder','builder@test','!test','agent','builder','ai',1)`).run();
db.prepare("INSERT OR IGNORE INTO tasks(id,title) VALUES('task-bg','Фон')").run();
withOwnerChatCreation("u1", () => {
  db.prepare("INSERT OR IGNORE INTO chats(id,title,kind,room_kind,created_by) VALUES('chat-bg','Фон','direct','personal','u1')").run();
});

describe("background-сессия", () => {
  it("заводит сессию background/cron и связанный запуск", () => {
    const registered = registerBackgroundSession({
      roleId: "role_builder", taskId: "task-bg", threadId: "chat-bg", reason: "расписание",
    });
    const session = db.prepare("SELECT type, origin, context_mode, status, owner_role_id, thread_id FROM sessions WHERE id=?")
      .get(registered.sessionId) as { type: string; origin: string; context_mode: string; status: string; owner_role_id: string; thread_id: string };
    expect(session).toMatchObject({
      type: "background", origin: "cron", context_mode: "fresh", status: "active",
      owner_role_id: "role_builder", thread_id: "chat-bg",
    });
    const run = getRun(registered.runId)!;
    expect(run).toMatchObject({ kind: "background", session_id: registered.sessionId, task_id: "task-bg", role_id: "role_builder" });
    expect(run.status).toBe("running");
  });

  it("каждый запуск — своя сессия, старые не перетираются", () => {
    const first = registerBackgroundSession({ roleId: "role_builder", taskId: "task-bg" });
    const second = registerBackgroundSession({ roleId: "role_builder", taskId: "task-bg" });
    expect(second.sessionId).not.toBe(first.sessionId);
    const count = db.prepare("SELECT count(*) c FROM sessions WHERE type='background'").get() as { c: number };
    expect(count.c).toBeGreaterThanOrEqual(3);
  });

  it("у автоматизации без треда сессия живёт без thread_id", () => {
    const registered = registerBackgroundSession({ roleId: "role_builder", taskId: "task-bg" });
    const session = db.prepare("SELECT thread_id FROM sessions WHERE id=?").get(registered.sessionId) as { thread_id: string | null };
    expect(session.thread_id).toBeNull();
    const run = getRun(registered.runId)!;
    expect(run.chat_id).toBeNull();
    const directory=sessionPath("builder",registered.sessionId);
    expect(directory).toContain(path.join("threads",`session-${registered.sessionId}`,"sessions"));
    expect(JSON.parse(fs.readFileSync(path.join(directory,"context","snapshot.json"),"utf8"))).toMatchObject({kind:"background",thread_id:null});
  });
});
