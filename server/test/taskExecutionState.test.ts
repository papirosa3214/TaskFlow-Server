// MAK-409, этап 2: taskExecutionState читает последний запуск фабрики
// (factory_runs/factory_node_runs), сохраняя совместимые поля.
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { taskExecutionState } from "../src/runtime/taskExecutionState.js";

const ownerId = `state-owner-${crypto.randomUUID()}`;

describe("taskExecutionState на фабрике", () => {
  let app: FastifyInstance;
  let auth: { authorization: string };

  beforeAll(async () => {
    app = await buildApp();
    db.prepare(
      `INSERT INTO users (id, name, email, password_hash, role, type, task_intake_mode)
       VALUES (?, 'State Owner', ?, '!', 'owner', 'human', 'manual')`,
    ).run(ownerId, `${ownerId}@test`);
    auth = { authorization: `Bearer ${app.jwt.sign({ id: ownerId })}` };
  });

  afterAll(async () => {
    const tasks = db.prepare("SELECT id FROM tasks WHERE creator_id = ?").all(ownerId) as Array<{ id: string }>;
    for (const { id } of tasks) {
      db.prepare("DELETE FROM task_events WHERE task_id = ?").run(id);
      db.prepare("DELETE FROM factory_runs WHERE task_id = ?").run(id);
      db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
    }
    db.prepare("DELETE FROM users WHERE id = ?").run(ownerId);
    await app.close();
  });

  function makeTask(label: string): string {
    const id = crypto.randomUUID();
    db.prepare("INSERT INTO tasks (id, title, creator_id, status, owner_selected_role) VALUES (?, ?, ?, 'active', 'researcher')").run(
      id,
      `State ${label}`,
      ownerId,
    );
    return id;
  }

  it("запуск создаёт фабричный run и запирает конфликтующие действия", async () => {
    const id = makeTask("queued");
    const first = await app.inject({ method: "POST", url: `/api/tasks/${id}/run`, headers: auth, payload: { mode: "executor" } });
    expect(first.statusCode).toBe(200);
    const state = taskExecutionState(id);
    expect(state).toMatchObject({
      status: "queued",
      busy: true,
      can_launch: true,
      can_change_executor: false,
      factory_status: "queued",
      error: null,
    });
    expect(state.factory_run_id).toBe(first.json().run_id);
    expect(state.node_runs.length).toBeGreaterThan(0);
    expect(state.node_runs[0]).toMatchObject({ node_key: "context", status: "queued" });
    // Второй запуск при активном — отказ, новый run не создан.
    const second = await app.inject({ method: "POST", url: `/api/tasks/${id}/run`, headers: auth, payload: { mode: "executor" } });
    expect(second.statusCode).toBe(409);
    expect((db.prepare("SELECT count(*) n FROM factory_runs WHERE task_id=?").get(id) as { n: number }).n).toBe(1);
    // Смена исполнителя заперта, пока карточка занята.
    const patch = await app.inject({ method: "PATCH", url: `/api/tasks/${id}`, headers: auth, payload: { assignee_id: ownerId } });
    expect(patch.statusCode).toBe(409);
  });

  it("терминальный сбой фабрики виден в состоянии, ручной повтор стартует новый run", async () => {
    const id = makeTask("failed");
    const first = await app.inject({ method: "POST", url: `/api/tasks/${id}/run`, headers: auth, payload: { mode: "executor" } });
    const runId = first.json().run_id as string;
    db.prepare("UPDATE factory_runs SET status='failed', error='model unavailable', finished_at=datetime('now') WHERE id=?").run(runId);
    const state = taskExecutionState(id);
    expect(state).toMatchObject({ status: "failed", error: "model unavailable", factory_status: "failed", busy: false });
    expect(state.can_change_executor).toBe(true);
    const retry = await app.inject({ method: "POST", url: `/api/tasks/${id}/run`, headers: auth, payload: { mode: "executor" } });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().run_id).not.toBe(runId);
    expect(taskExecutionState(id).factory_status).toBe("queued");
  });

  it("waiting_owner показывается как review с продуктом, blocked — как blocked", async () => {
    const id = makeTask("waiting");
    const first = await app.inject({ method: "POST", url: `/api/tasks/${id}/run`, headers: auth, payload: { mode: "executor" } });
    db.prepare("UPDATE factory_runs SET status='waiting_owner', result_json=? WHERE id=?").run(JSON.stringify({ summary: "продукт" }), first.json().run_id);
    expect(taskExecutionState(id)).toMatchObject({ status: "review", factory_status: "waiting_owner", product: { summary: "продукт" } });
    db.prepare("UPDATE factory_runs SET status='blocked', error='нужен ответ' WHERE id=?").run(first.json().run_id);
    expect(taskExecutionState(id)).toMatchObject({ status: "blocked", error: "нужен ответ", factory_status: "blocked" });
  });
});
