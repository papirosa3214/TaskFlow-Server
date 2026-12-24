// Комментарии карточки как единственный канал общения ролей внутри карточки —
// решение владельца 19.11.2026.
//
// Здесь проверяется поведение через настоящие HTTP-маршруты: адресный
// комментарий роли к роли (и упоминание @роль), отказ чужому адресату, ответ на
// конкретный комментарий (reply_to_id), статус «ждёт ответа владельца»
// (awaiting_owner — отдельно от blocked, карточка попадает во «Входящие»,
// ответ владельца снимает статус и будит роль), и разделение набора
// инструментов по режиму card/chat.
import { beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";

vi.mock("../src/runtime/inProcessRun.js", async (original) => ({
  ...(await original<any>()),
  runRoleInProcess: vi.fn(async () => ({
    runId: "card-comment-test",
    completion: Promise.resolve(),
  })),
}));

import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { roleUserId } from "../src/roleRouting.js";
import { ownerId } from "../src/lib/ownerDraft.js";
import { ownerInbox } from "../src/lib/ownerInbox.js";
import { removeTaskChats } from "../src/lib/cardOnlyCleanup.js";
import { contextToolAllowed } from "../src/runtime/chatExecutionMode.js";
import { starterToolNamesFor } from "../src/runtime/roleToolCatalog.js";
import { seedRoleAccounts, demoteSeededOwner } from "./helpers/seedOwner.js";

/**
 * Переписка чатов задач в базе старше сторожа `chats_owner_creation_guard`
 * (миграция 220): через API её уже не создать, а строки, которые надо
 * убрать, выглядят именно так. В тестовой базе снимаем сторожа — база
 * одноразовая, после прогона её удаляет setup.ts.
 */
function allowLegacyTaskChats() {
  db.exec("DROP TRIGGER IF EXISTS chats_owner_creation_guard");
}

describe("Комментарии карточки: адресат, ответ, вопрос владельцу", () => {
  let app: any;
  let owner: string;
  let builder: string;
  let critic: string;
  let ownerUserId: string;
  let project: string;

  beforeAll(async () => {
    app = await buildApp();
    allowLegacyTaskChats();
    demoteSeededOwner(db);
    seedRoleAccounts(db);
    const u = (
      await app.inject({
        method: "POST",
        url: "/api/auth/register",
        payload: {
          name: "Comment owner",
          email: crypto.randomUUID() + "@test",
          password: "password123",
        },
      })
    ).json();
    db.prepare("UPDATE users SET role='owner' WHERE id=?").run(u.user.id);
    ownerUserId = u.user.id;
    owner = "Bearer " + u.token;
    builder = "Bearer " + app.jwt.sign({ id: roleUserId("builder") });
    critic = "Bearer " + app.jwt.sign({ id: roleUserId("critic_verifier") });
    project = (
      await app.inject({
        method: "POST",
        url: "/api/projects",
        headers: { authorization: owner },
        payload: { name: "Comments project " + crypto.randomUUID() },
      })
    ).json().id;
  });

  /** Карточка с планом из двух ролей: собирает builder, проверяет critic_verifier. */
  async function fixture() {
    const task = (
      await app.inject({
        method: "POST",
        url: "/api/tasks",
        headers: { authorization: owner },
        payload: {
          title: "Комментарии карточки " + crypto.randomUUID(),
          project_id: project,
        },
      })
    ).json().task;
    const plan = (
      await app.inject({
        method: "POST",
        url: `/api/tasks/${task.id}/collaboration-plans`,
        headers: { authorization: owner },
        payload: {
          profile: "manual",
          nodes: [
            { slot_key: "build", role_key: "builder", expected_result: "Собранный результат" },
            { slot_key: "verify", role_key: "critic_verifier", expected_result: "Проверка результата" },
          ],
          edges: [{ from_slot_key: "build", to_slot_key: "verify" }],
        },
      })
    ).json().plan;
    await app.inject({
      method: "PATCH",
      url: `/api/tasks/${task.id}/integration-responsibility`,
      headers: { authorization: owner },
      payload: { mode: "manual", owner_id: roleUserId("architect") },
    });
    await app.inject({
      method: "POST",
      url: `/api/tasks/${task.id}/collaboration-plans/${plan.id}/approve`,
      headers: { authorization: owner },
      payload: {},
    });
    const step = db
      .prepare("SELECT * FROM subtasks WHERE task_id=? AND plan_node_key='build'")
      .get(task.id) as any;
    db.prepare("UPDATE subtasks SET agent_id=? WHERE id=?").run(roleUserId("builder"), step.id);
    db.prepare("UPDATE tasks SET assignee_id=? WHERE id=?").run(roleUserId("builder"), task.id);
    return { task, step };
  }

  const comment = (taskId: string, as: string, payload: Record<string, unknown>) =>
    app.inject({
      method: "POST",
      url: `/api/tasks/${taskId}/comments`,
      headers: { authorization: as },
      payload,
    });

  it("адресный комментарий роли к роли сохраняет адресата и будит его", async () => {
    const f = await fixture();
    const res = await comment(f.task.id, builder, {
      text: "Проверь границы правки: сетевой слой я не трогал, менял только разбор ответа.",
      addressee: "critic_verifier",
    });
    expect(res.statusCode).toBe(200);
    const saved = res.json();
    expect(saved.addressee_role).toBe("critic_verifier");
    expect(saved.addressee_name).toBeTruthy();
    // «X спросил Y»: в ленте есть и автор, и адресат.
    expect(saved.user_name).toBeTruthy();
    expect(saved.addressee_name).not.toBe(saved.user_name);

    const jobs = db
      .prepare("SELECT * FROM role_run_jobs WHERE task_id=? AND reason='commented'")
      .all(f.task.id) as any[];
    expect(jobs.length).toBe(1);

    const card = (
      await app.inject({
        method: "GET",
        url: `/api/tasks/${f.task.id}`,
        headers: { authorization: owner },
      })
    ).json();
    const inFeed = card.comments.find((c: any) => c.id === saved.id);
    expect(inFeed.addressee_role).toBe("critic_verifier");
    expect(inFeed.addressee_name).toBe(saved.addressee_name);
  });

  it("комментарий владельца адресату без работающей роли ставится ей в очередь", async () => {
    const f = await fixture();
    const res = await comment(f.task.id, owner, {
      text: "Сначала таблица, потом текст.",
      addressee: "builder",
      subtask_id: f.step.id,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().addressee_role).toBe("builder");
    // Работающей роли здесь нет: маршрут доставил в «idle» и разбудил очередью.
    const jobs = db
      .prepare("SELECT * FROM role_run_jobs WHERE task_id=? AND reason='commented'")
      .all(f.task.id) as any[];
    expect(jobs.length).toBe(1);
    expect(jobs[0].status).toBe("queued");
  });

  it("subtask_id не из этой карточки — отказ, комментарий не создаётся", async () => {
    const f = await fixture();
    const other = await fixture();
    const before = (
      db.prepare("SELECT COUNT(*) AS n FROM comments WHERE task_id=?").get(f.task.id) as any
    ).n;
    const res = await comment(f.task.id, owner, {
      text: "Уточнение не туда.",
      addressee: "builder",
      subtask_id: other.step.id,
    });
    expect(res.statusCode).toBe(400);
    expect(String(res.json().error)).toContain("subtask_id");
    const after = (
      db.prepare("SELECT COUNT(*) AS n FROM comments WHERE task_id=?").get(f.task.id) as any
    ).n;
    expect(after).toBe(before);
  });

  it("упоминание @роль в тексте тоже адресует комментарий", async () => {
    const f = await fixture();
    const res = await comment(f.task.id, builder, {
      text: "@critic_verifier посмотри критерии приёмки, вопрос по третьему пункту.",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().addressee_role).toBe("critic_verifier");
  });

  it("адресат вне плана карточки — понятный отказ", async () => {
    const f = await fixture();
    const res = await comment(f.task.id, builder, {
      text: "Коллега, посмотри пожалуйста.",
      addressee: "designer",
    });
    expect(res.statusCode).toBe(400);
    const err = String(res.json().error);
    expect(err).toContain("designer");
    expect(err).toContain("critic_verifier");
    expect(err).toContain("не участвует в плане");
    const count = (
      db.prepare("SELECT COUNT(*) AS n FROM comments WHERE task_id=?").get(f.task.id) as any
    ).n;
    expect(count).toBe(0);
  });

  it("ответ на комментарий привязывается к вопросу, чужой id не принимается", async () => {
    const f = await fixture();
    const question = (
      await comment(f.task.id, builder, {
        text: "Вопрос адресату: считать ли пустой ответ ошибкой?",
        addressee: "critic_verifier",
      })
    ).json();
    const answer = await comment(f.task.id, critic, {
      text: "Да, пустой ответ — ошибка: это регресс разбора.",
      reply_to_id: question.id,
    });
    expect(answer.statusCode).toBe(200);
    expect(answer.json().reply_to_id).toBe(question.id);

    const card = (
      await app.inject({
        method: "GET",
        url: `/api/tasks/${f.task.id}`,
        headers: { authorization: owner },
      })
    ).json();
    const inFeed = card.comments.find((c: any) => c.id === answer.json().id);
    expect(inFeed.reply_to_id).toBe(question.id);

    const stranger = await comment(f.task.id, critic, {
      text: "Ответ на комментарий из другой карточки.",
      reply_to_id: crypto.randomUUID(),
    });
    expect(stranger.statusCode).toBe(400);
    expect(String(stranger.json().error)).toContain("reply_to_id");
  });

  it("вопрос владельцу ставит awaiting_owner, попадает во «Входящие», ответ владельца снимает статус", async () => {
    const f = await fixture();
    const asked = await app.inject({
      method: "POST",
      url: `/api/tasks/${f.task.id}/awaiting-owner`,
      headers: { authorization: builder },
      payload: { question: "Нужно решение: переносить ли миграцию в этот же релиз?" },
    });
    expect(asked.statusCode).toBe(200);
    expect(asked.json().awaiting_owner).toBe(true);

    const card = (
      await app.inject({
        method: "GET",
        url: `/api/tasks/${f.task.id}`,
        headers: { authorization: owner },
      })
    ).json();
    expect(card.awaiting_owner).toBe(true);
    // Отдельный статус, не blocked.
    expect(card.agent_state).not.toBe("blocked");

    const inbox = ownerInbox(ownerUserId).filter((t) => t.task_id === f.task.id);
    expect(inbox.map((t) => t.kind)).toContain("question");
    expect(inbox.map((t) => t.title)).toContain(
      "Нужно решение: переносить ли миграцию в этот же релиз?",
    );

    const jobsBefore = (
      db.prepare("SELECT COUNT(*) AS n FROM role_run_jobs WHERE task_id=? AND reason='commented'").get(f.task.id) as any
    ).n;
    const answered = await comment(f.task.id, owner, {
      text: "Переносим в этот же релиз, отдельную миграцию не нужно.",
    });
    expect(answered.statusCode).toBe(200);

    const after = (
      await app.inject({
        method: "GET",
        url: `/api/tasks/${f.task.id}`,
        headers: { authorization: owner },
      })
    ).json();
    expect(after.awaiting_owner).toBe(false);
    const row = db.prepare("SELECT needs_clarification, clarification_question FROM tasks WHERE id=?").get(f.task.id) as any;
    expect(row.needs_clarification).toBe(0);
    expect(row.clarification_question).toBeNull();
    // Ответ владельца будит роль.
    const jobsAfter = (
      db.prepare("SELECT COUNT(*) AS n FROM role_run_jobs WHERE task_id=? AND reason='commented'").get(f.task.id) as any
    ).n;
    expect(jobsAfter).toBe(jobsBefore + 1);
    void ownerId;
  });

  it("лента карточки — только комментарии: переписка чата задачи не подмешивается", async () => {
    const f = await fixture();
    // Так чат задачи выглядел до решения 19.11.2026. Через API такой чат уже
    // не создать (миграция 220 запрещает chats.task_id), поэтому кладём напрямую.
    const chatId = crypto.randomUUID();
    db.prepare("INSERT INTO chats (id,title,kind,created_by,task_id) VALUES (?,?,?,?,?)").run(
      chatId, "Чат задачи", "group", ownerUserId, f.task.id,
    );
    const msgId = crypto.randomUUID();
    db.prepare(
      "INSERT INTO chat_messages (id,from_user_id,text,channel,chat_id,task_id) VALUES (?,?,?,?,?,?)",
    ).run(msgId, ownerUserId, "Сообщение из чата задачи, не комментарий", "chat", chatId, f.task.id);
    await comment(f.task.id, builder, { text: "Комментарий в самой карточке, короткой строкой." });

    const card = (await app.inject({ method: "GET", url: `/api/tasks/${f.task.id}`, headers: { authorization: owner } })).json();
    const ids = (card.comments ?? []).map((c: any) => c.id);
    expect(ids).not.toContain(msgId);
    expect((card.comments ?? []).some((c: any) => c.source === "chat")).toBe(false);
    expect((card.comments ?? []).some((c: any) => String(c.text ?? "").includes("из чата задачи"))).toBe(false);
  });
});

describe("Переписка чатов задач удаляется идемпотентно", () => {
  let app: any;
  let ownerUserId: string;
  let taskId: string;

  beforeAll(async () => {
    app = await buildApp();
    allowLegacyTaskChats();
    demoteSeededOwner(db);
    seedRoleAccounts(db);
    const u = (
      await app.inject({
        method: "POST",
        url: "/api/auth/register",
        payload: {
          name: "Cleanup owner",
          email: crypto.randomUUID() + "@test",
          password: "password123",
        },
      })
    ).json();
    db.prepare("UPDATE users SET role='owner' WHERE id=?").run(u.user.id);
    ownerUserId = u.user.id;
    const project = (
      await app.inject({
        method: "POST",
        url: "/api/projects",
        headers: { authorization: "Bearer " + u.token },
        payload: { name: "Чистка чатов задач" },
      })
    ).json();
    const task = (
      await app.inject({
        method: "POST",
        url: "/api/tasks",
        headers: { authorization: "Bearer " + u.token },
        payload: { title: "Задача с перепиской в чате", project_id: project.id },
      })
    ).json().task;
    taskId = task.id;
  });

  it("удаляет сообщения и архивные чаты задач вместе со связанными строками", () => {
    const chatId = crypto.randomUUID();
    db.prepare("INSERT INTO chats (id,title,kind,created_by,task_id,archived_at) VALUES (?,?,?,?,?,datetime('now'))").run(
      chatId, "Архивный чат задачи", "group", ownerUserId, taskId,
    );
    db.prepare("INSERT INTO chat_members (chat_id,member_id) VALUES (?,?)").run(chatId, ownerUserId);
    const ids: string[] = [];
    for (const text of ["первое сообщение", "второе сообщение"]) {
      const id = crypto.randomUUID();
      ids.push(id);
      db.prepare("INSERT INTO chat_messages (id,from_user_id,text,channel,chat_id,task_id) VALUES (?,?,?,?,?,?)").run(
        id, ownerUserId, text, "chat", chatId, taskId,
      );
      db.prepare("INSERT INTO chat_message_reactions (message_id,user_id,emoji) VALUES (?,?,?)").run(id, ownerUserId, "👍");
    }

    // В этой же базе остались чаты задачи из соседнего теста, поэтому считаем
    // прирост, а не абсолют: удаляться должны все чаты задач сразу.
    const beforeChats = (db.prepare("SELECT COUNT(*) n FROM chats WHERE task_id IS NOT NULL").get() as any).n;
    const beforeMessages = (db.prepare("SELECT COUNT(*) n FROM chat_messages WHERE chat_id IN (SELECT id FROM chats WHERE task_id IS NOT NULL)").get() as any).n;
    const first = removeTaskChats();
    expect(first.chats).toBe(beforeChats);
    expect(first.messages).toBe(beforeMessages);
    expect(first.chats).toBeGreaterThanOrEqual(1);
    expect(first.messages).toBeGreaterThanOrEqual(2);
    expect((db.prepare("SELECT COUNT(*) n FROM chats WHERE task_id IS NOT NULL").get() as any).n).toBe(0);
    expect((db.prepare("SELECT COUNT(*) n FROM chat_messages WHERE chat_id=?").get(chatId) as any).n).toBe(0);
    expect((db.prepare("SELECT COUNT(*) n FROM chat_members WHERE chat_id=?").get(chatId) as any).n).toBe(0);
    for (const id of ids)
      expect((db.prepare("SELECT COUNT(*) n FROM chat_message_reactions WHERE message_id=?").get(id) as any).n).toBe(0);

    // Второй прогон — на пустом месте: миграция 227 должна переживать повтор.
    expect(removeTaskChats()).toEqual({ chats: 0, messages: 0 });
  });
});

describe("Набор инструментов различается по режиму card/chat", () => {
  const CHAT_WRITERS = [
    "taskflow_thread_send",
    "taskflow_chat_read",
    "taskflow_call_role",
    "taskflow_ask_user_question",
  ];

  it("в карточке чатовых инструментов нет, в чате они есть", () => {
    for (const name of CHAT_WRITERS) {
      expect(contextToolAllowed(name, { role: "builder", taskId: "task-1" })).toBe(false);
      expect(contextToolAllowed(name, { role: "builder", executionMode: "card" })).toBe(false);
      expect(contextToolAllowed(name, { role: "builder", executionMode: "chat" })).toBe(true);
    }
    const card = starterToolNamesFor("card", "builder");
    const chat = starterToolNamesFor("chat", "builder");
    expect(card).not.toContain("taskflow_thread_send");
    expect(card).not.toContain("taskflow_call_role");
    expect(card).toContain("taskflow_comment");
    expect(card).toContain("taskflow_ask_owner");
    expect(chat).not.toContain("taskflow_ask_owner");
  });
});
