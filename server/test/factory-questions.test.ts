// MAK-409, этап 2: вопрос фабрики владельцу вместо старой кнопки continue-slot.
// Узел заблокировался → вопрос во «Входящих» с карточкой-контекстом → ответ
// владельца через /api/questions/:id/answer возобновляет узел с owner_answer
// (или «Остановить» отменяет запуск). Старый маршрут continue-slot удалён.
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { registerFactoryScript, unregisterFactoryScript } from "../src/runtime/factoryExecutors.js";
import { processOneNode } from "../src/runtime/nodeRunWorker.js";
import { getFactoryRun, latestNodeRunFor, listNodeRuns } from "../src/lib/factoryStore.js";

const ownerId = `fq-owner-${crypto.randomUUID()}`;

describe("вопросы фабрики во «Входящих»", () => {
  let app: FastifyInstance;
  let auth: { authorization: string };

  beforeAll(async () => {
    app = await buildApp();
    db.prepare(
      `INSERT INTO users (id, name, email, password_hash, role, type) VALUES (?, 'FQ Owner', ?, '!', 'owner', 'human')`,
    ).run(ownerId, `${ownerId}@test`);
    auth = { authorization: `Bearer ${app.jwt.sign({ id: ownerId })}` };
    registerFactoryScript("ask-owner", (env: any) => {
      if (env.attempt === 1) {
        return { status: "blocked", summary: "нужен выбор", blocked: { kind: "needs_input", reason: "Выберите вариант: А или Б?" } };
      }
      const answer = env.input?.owner_answer;
      return {
        status: "succeeded",
        summary: "ответ получен",
        artifacts: [{ key: "done", kind: "json", payload: { answer }, summary: "готово" }],
        output: { answer },
      };
    });
  });

  afterAll(async () => {
    unregisterFactoryScript("ask-owner");
    const tasks = db.prepare("SELECT id FROM tasks WHERE creator_id = ?").all(ownerId) as Array<{ id: string }>;
    for (const { id } of tasks) {
      db.prepare("DELETE FROM task_events WHERE task_id = ?").run(id);
      db.prepare("DELETE FROM factory_runs WHERE task_id = ?").run(id);
      db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
    }
    db.prepare("DELETE FROM factory_templates WHERE created_by = ?").run(ownerId);
    db.prepare("DELETE FROM users WHERE id = ?").run(ownerId);
    await app.close();
  });

  async function makeBlockedRun(label: string): Promise<{ taskId: string; runId: string; questionId: string }> {
    const template = {
      slug: `fq-${label}`,
      version: 1,
      name: `FQ ${label}`,
      nodes: [
        {
          key: "work",
          kind: "script",
          title: "Работа",
          config: { builtin: "ask-owner", max_attempts: 2 },
          output_contract: { artifact_key: "done", kind: "json" },
        },
      ],
      edges: [],
    };
    const created = await app.inject({ method: "POST", url: "/api/factories/templates", headers: auth, payload: template });
    expect(created.statusCode).toBe(201);
    expect((await app.inject({ method: "POST", url: `/api/factories/${template.slug}/publish`, headers: auth, payload: { version: 1 } })).statusCode).toBe(200);
    const started = await app.inject({ method: "POST", url: `/api/factories/${template.slug}/runs`, headers: auth, payload: { input: { goal: "шаг" } } });
    expect(started.statusCode).toBe(202);
    const taskId = started.json().task_id as string;
    const runId = started.json().run_id as string;
    expect(await processOneNode({ kinds: ["script"] })).toBe(true);
    expect(getFactoryRun(runId)?.status).toBe("blocked");
    const fq = db.prepare("SELECT id FROM factory_questions WHERE run_id = ? AND status = 'open'").get(runId) as { id: string };
    expect(fq?.id).toBeTruthy();
    return { taskId, runId, questionId: fq.id };
  }

  it("блокировка узла открывает вопрос во Входящих с карточкой; ответ возобновляет узел с owner_answer", async () => {
    const { taskId, runId, questionId } = await makeBlockedRun("resume");
    // Вопрос лёг и в chat_questions (для UI ответа), и во Входящие с контекстом карточки.
    const cq = db.prepare("SELECT status, chat_id FROM chat_questions WHERE id = ?").get(questionId) as any;
    expect(cq).toMatchObject({ status: "open", chat_id: "" });
    const attention = (await app.inject({ method: "GET", url: "/api/attention", headers: auth })).json();
    const ticket = (attention.tickets as any[]).find((t) => t.id === `question:${questionId}`);
    expect(ticket).toBeTruthy();
    expect(ticket).toMatchObject({ kind: "question", task_id: taskId, title: "Выберите вариант: А или Б?" });
    expect(String(ticket.context_title)).toContain("FQ resume");
    expect(String(ticket.question?.info ?? "")).toContain("Правила ответа фабрике");
    expect(String(ticket.question?.info ?? "")).toContain("Остановить");
    const events = db.prepare("SELECT kind FROM task_events WHERE task_id = ?").all(taskId) as Array<{ kind: string }>;
    expect(events.some((e) => e.kind === "factory.question.asked")).toBe(true);

    const answer = await app.inject({
      method: "POST",
      url: `/api/questions/${questionId}/answer`,
      headers: auth,
      payload: { answers: [{ questionIndex: 0, selected: ["Продолжить"], custom: "Вариант Б" }] },
    });
    expect(answer.statusCode).toBe(200);
    expect(answer.json().resumed).toBe(true);
    const fq = db.prepare("SELECT status, answer_text FROM factory_questions WHERE id = ?").get(questionId) as any;
    expect(fq.status).toBe("answered");
    expect(fq.answer_text).toContain("Вариант Б");
    expect(getFactoryRun(runId)?.status).toBe("running");
    // Новая попытка узла в очереди, во входе — owner_answer.
    const attempts = listNodeRuns(runId).filter((nr) => nr.node_key === "work");
    expect(attempts.map((a) => [a.attempt, a.status])).toEqual([[1, "blocked"], [2, "queued"]]);
    expect(attempts[1].input.owner_answer).toContain("Вариант Б");

    expect(await processOneNode({ kinds: ["script"] })).toBe(true);
    expect(getFactoryRun(runId)?.status).toBe("succeeded");
    const product = getFactoryRun(runId)?.result as any;
    expect(product?.answer).toContain("Вариант Б");
  });

  it("ответ «Остановить» без своего текста отменяет запуск и убирает вопрос", async () => {
    const { runId, questionId } = await makeBlockedRun("stop");
    const answer = await app.inject({
      method: "POST",
      url: `/api/questions/${questionId}/answer`,
      headers: auth,
      payload: { answers: [{ questionIndex: 0, selected: ["Остановить"] }] },
    });
    expect(answer.statusCode).toBe(200);
    expect(answer.json().resumed).toBe(true);
    expect(getFactoryRun(runId)?.status).toBe("cancelled");
    const attention = (await app.inject({ method: "GET", url: "/api/attention", headers: auth })).json();
    expect((attention.tickets as any[]).some((t) => t.id === `question:${questionId}`)).toBe(false);
  });

  it("отмена запуска через фабрику закрывает открытый вопрос и убирает его из Входящих", async () => {
    const { runId, questionId } = await makeBlockedRun("cancel");
    const cancel = await app.inject({ method: "POST", url: `/api/factory-runs/${runId}/cancel`, headers: auth });
    expect(cancel.statusCode).toBe(200);
    expect((db.prepare("SELECT status FROM factory_questions WHERE id = ?").get(questionId) as any).status).toBe("cancelled");
    expect((db.prepare("SELECT status FROM chat_questions WHERE id = ?").get(questionId) as any).status).toBe("cancelled");
    const attention = (await app.inject({ method: "GET", url: "/api/attention", headers: auth })).json();
    expect((attention.tickets as any[]).some((t) => t.id === `question:${questionId}`)).toBe(false);
  });

  it("старого маршрута continue-slot больше нет", async () => {
    const res = await app.inject({ method: "POST", url: "/api/threads/any/messages/any/continue-slot", headers: auth });
    expect(res.statusCode).toBe(404);
  });
});
