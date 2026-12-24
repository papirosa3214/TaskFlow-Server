// MAK-409, этап 2: ручной вход запуска карточки — /run и шим
// tryStartSingleExecutorPlan с явным шаблоном создают фабричный запуск и не
// пишут в плановые/ролевые таблицы. Автоматических входов (флаг готовности,
// автодиспетчер, наследник) больше нет: без шаблона фабрика не стартует.
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { tryStartSingleExecutorPlan } from "../src/routes/dispatch.js";
import { taskExecutionState } from "../src/runtime/taskExecutionState.js";

const ownerId = `stage2b-owner-${crypto.randomUUID()}`;

describe("старые входы запуска → фабрика", () => {
  let app: FastifyInstance;
  let auth: { authorization: string };

  beforeAll(async () => {
    app = await buildApp();
    db.prepare(
      `INSERT INTO users (id, name, email, password_hash, role, type, task_intake_mode)
       VALUES (?, 'Stage2B Owner', ?, '!', 'owner', 'human', 'manual')`,
    ).run(ownerId, `${ownerId}@test`);
    auth = { authorization: `Bearer ${app.jwt.sign({ id: ownerId })}` };
  });

  afterAll(async () => {
    const tasks = db.prepare("SELECT id FROM tasks WHERE creator_id = ?").all(ownerId) as Array<{ id: string }>;
    for (const { id } of tasks) {
      db.prepare("DELETE FROM task_events WHERE task_id = ?").run(id);
      db.prepare("DELETE FROM factory_runs WHERE task_id = ?").run(id);
      db.prepare("DELETE FROM role_run_jobs WHERE task_id = ?").run(id);
      db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
    }
    db.prepare("DELETE FROM users WHERE id = ?").run(ownerId);
    await app.close();
  });

  function makeTask(label: string, extra: { assignee?: string | null; steps?: boolean } = {}): string {
    const id = crypto.randomUUID();
    db.prepare(
      `INSERT INTO tasks (id, title, description, creator_id, status, assignee_id, owner_selected_role)
       VALUES (?, ?, 'карточка этапа 2', ?, 'active', ?, 'builder')`,
    ).run(id, `Stage2B ${label}`, ownerId, extra.assignee ?? null);
    if (extra.steps) {
      db.prepare("INSERT INTO subtasks (id, task_id, title, position) VALUES (?, ?, 'Шаг', 1)").run(
        crypto.randomUUID(),
        id,
      );
    }
    return id;
  }

  function runsOf(taskId: string) {
    return db.prepare("SELECT id, template_slug, status FROM factory_runs WHERE task_id = ? ORDER BY rowid").all(taskId) as Array<{
      id: string;
      template_slug: string;
      status: string;
    }>;
  }

  it("/run (executor) с явным шаблоном создаёт фабричный запуск; повтор при активном → 409", async () => {
    const id = makeTask("run");
    const first = await app.inject({ method: "POST", url: `/api/tasks/${id}/run`, headers: auth, payload: { mode: "executor", template: "delivery" } });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ ok: true, mode: "executor", role: "factory" });
    expect(first.json().run_id).toBeTruthy();
    expect(runsOf(id)).toMatchObject([{ template_slug: "delivery", status: "queued" }]);
    const execution = first.json().execution;
    expect(execution).toMatchObject({ status: "queued", busy: true, can_change_executor: false, factory_status: "queued" });
    expect(execution.factory_run_id).toBe(first.json().run_id);
    // Действия с исполнителем заперты, пока идёт запуск.
    const patch = await app.inject({ method: "PATCH", url: `/api/tasks/${id}`, headers: auth, payload: { assignee_id: ownerId } });
    expect(patch.statusCode).toBe(409);
    const second = await app.inject({ method: "POST", url: `/api/tasks/${id}/run`, headers: auth, payload: { mode: "executor", template: "delivery" } });
    expect(second.statusCode).toBe(409);
    expect(runsOf(id)).toHaveLength(1);
    expect((db.prepare("SELECT count(*) n FROM task_collaboration_plans WHERE task_id=?").get(id) as { n: number }).n).toBe(0);
    expect((db.prepare("SELECT count(*) n FROM role_run_jobs WHERE task_id=?").get(id) as { n: number }).n).toBe(0);
  });

  it("PATCH ready_for_pickup=1 не запускает фабрику: флаг больше не старт", async () => {
    const id = makeTask("ready", { assignee: "role_builder" });
    const res = await app.inject({ method: "PATCH", url: `/api/tasks/${id}`, headers: auth, payload: { ready_for_pickup: true } });
    expect(res.statusCode).toBe(200);
    expect(runsOf(id)).toEqual([]);
    expect((db.prepare("SELECT count(*) n FROM role_run_jobs WHERE task_id=?").get(id) as { n: number }).n).toBe(0);
  });

  it("/run без шаблона отбивается понятным 400", async () => {
    const id = makeTask("no-template");
    const res = await app.inject({ method: "POST", url: `/api/tasks/${id}/run`, headers: auth, payload: { mode: "executor" } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/шаблон не выбран/);
    expect(runsOf(id)).toEqual([]);
  });

  it("/run (reviewer) запускает переданный шаблон", async () => {
    const id = makeTask("review");
    const res = await app.inject({ method: "POST", url: `/api/tasks/${id}/run`, headers: auth, payload: { mode: "reviewer", template: "audit" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, mode: "reviewer" });
    expect(runsOf(id)).toMatchObject([{ template_slug: "audit", status: "queued" }]);
  });

  it("карточка с шагами тоже стартует фабрикой с явным шаблоном", async () => {
    const id = makeTask("steps", { steps: true });
    const outcome = await tryStartSingleExecutorPlan(id, ownerId, { manualStart: true, template: "delivery" });
    expect(outcome).toMatchObject({ ok: true, reason: "started", role: "factory" });
    expect(runsOf(id)).toMatchObject([{ template_slug: "delivery" }]);
  });

  it("шим tryStartSingleExecutorPlan: без manualStart не стартует; ручной повтор даёт skipped-active", async () => {
    const id = makeTask("shim");
    const auto = await tryStartSingleExecutorPlan(id, ownerId, { system: true });
    expect(auto).toEqual({ ok: true, reason: "skipped-no-template" });
    expect(runsOf(id)).toHaveLength(0);
    const first = await tryStartSingleExecutorPlan(id, ownerId, { manualStart: true, template: "delivery" });
    expect(first).toMatchObject({ ok: true, reason: "started", role: "factory" });
    const second = await tryStartSingleExecutorPlan(id, ownerId, { manualStart: true, template: "delivery" });
    expect(second).toEqual({ ok: true, reason: "skipped-active" });
    expect(runsOf(id)).toHaveLength(1);
    expect(taskExecutionState(id).factory_status).toBe("queued");
  });

  it("гейты: нет задачи → failed 404; не активна → skipped-inactive", async () => {
    const missing = await tryStartSingleExecutorPlan("no-such-task", ownerId, { manualStart: true, template: "delivery" });
    expect(missing).toMatchObject({ ok: false, reason: "failed", code: 404 });
    const id = makeTask("done");
    db.prepare("UPDATE tasks SET status='completed' WHERE id=?").run(id);
    const res = await tryStartSingleExecutorPlan(id, ownerId, { manualStart: true, template: "delivery" });
    expect(res).toEqual({ ok: true, reason: "skipped-inactive" });
    expect(runsOf(id)).toHaveLength(0);
  });
});
