// API реестра исполнения (§8, этап 5): владелец спрашивает «что сейчас идёт»
// и «чем закончилась карточка» по базе, а не по живой ленте.
//
// Проверяем: доступ только владельцу, фильтры (состояние, вид, карточка),
// привязка к задаче и то, что закрытый запуск виден как завершённый.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { finishRun, startRun, waitRun } from "../src/lib/runRegistry.js";

migrate();
runMigrations();

const TASK = "task-runs-api";
const CHAT = "chat-runs-api";

db.prepare("INSERT OR IGNORE INTO users(id,name,email,password_hash,role,type) VALUES('u1','Owner','owner@test','!test','owner','human')").run();
db.prepare(`INSERT OR IGNORE INTO users(id,name,email,password_hash,role,role_key,type,is_system_bot)
  VALUES('role_builder','Builder','b@test','!test','agent','builder','ai',1)`).run();

let app: FastifyInstance;
let ownerAuth: Record<string, string>;
let strangerAuth: Record<string, string>;

async function reg(name: string) {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { name, email: `${name}-${Date.now()}@runs.test`, password: "password123" },
  });
  const body = res.json();
  return { id: body.user.id as string, auth: { authorization: `Bearer ${body.token}` } };
}

beforeAll(async () => {
  app = await buildApp();
  const owner = await reg("RunsOwner");
  db.prepare("UPDATE users SET role='agent' WHERE role='owner' AND id<>?").run(owner.id);
  db.prepare("UPDATE users SET role='owner' WHERE id=?").run(owner.id);
  ownerAuth = owner.auth;
  strangerAuth = (await reg("RunsStranger")).auth;

  db.prepare("INSERT OR IGNORE INTO tasks(id,title,description) VALUES(?,'Карточка с запусками','проверка реестра')").run(TASK);
  withOwnerChatCreation(owner.id, () => {
    db.prepare("INSERT INTO chats(id,title,kind,created_by) VALUES(?,'Реестр API','direct',?)").run(CHAT, owner.id);
    db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text) VALUES('msg-runs-api',?,?,'работай')").run(CHAT, owner.id);
  });
  db.prepare("INSERT OR IGNORE INTO chat_members(chat_id,member_id) VALUES(?,?)").run(CHAT, "role_builder");

  // Живой запуск карточки и закрытый запуск чата.
  startRun({ kind: "task", taskId: TASK, roleId: "role_builder" });
  const chatRun = startRun({ kind: "chat", chatId: CHAT, roleId: "role_builder", triggerMessageId: "msg-runs-api" });
  finishRun(chatRun.run.id, { status: "completed" });
});

afterAll(async () => {
  if (app) await app.close();
});

describe("API реестра исполнения", () => {
  it("чужому реестр закрыт", async () => {
    const res = await app.inject({ method: "GET", url: "/api/runs", headers: strangerAuth });
    expect(res.statusCode).toBe(403);
  });

  it("активные запуски: карточка в работе, закрытый чат не в списке", async () => {
    const res = await app.inject({ method: "GET", url: "/api/runs/active", headers: ownerAuth });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.registry_ready).toBe(true);
    const kinds = body.runs.map((r: any) => r.kind);
    expect(kinds).toContain("task");
    expect(kinds).not.toContain("chat");
    const task = body.runs.find((r: any) => r.kind === "task");
    expect(task.task_id).toBe(TASK);
    expect(task.кратко).toContain("работает");
  });

  it("завершённые запуски видны по фильтру", async () => {
    const res = await app.inject({ method: "GET", url: "/api/runs?state=finished&kind=chat", headers: ownerAuth });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.всего).toBeGreaterThanOrEqual(1);
    expect(body.runs[0]).toMatchObject({ kind: "chat", status: "completed", chat_id: CHAT });
  });

  it("неизвестный вид — 400, а не пустой список", async () => {
    const res = await app.inject({ method: "GET", url: "/api/runs?kind=нет", headers: ownerAuth });
    expect(res.statusCode).toBe(400);
  });

  it("запуски карточки: вид task и ожидание ответа на месте", async () => {
    const waiting = startRun({ kind: "role_call", taskId: TASK, roleId: "role_builder", discussionId: "disc-runs-api" });
    waitRun(waiting.run.id, "ждёт ответа роли");
    const res = await app.inject({ method: "GET", url: `/api/tasks/${TASK}/runs`, headers: ownerAuth });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const statuses = body.runs.map((r: any) => r.status);
    expect(statuses).toContain("waiting");
    expect(body.runs.find((r: any) => r.status === "waiting").кратко).toContain("ждёт");
  });
});
