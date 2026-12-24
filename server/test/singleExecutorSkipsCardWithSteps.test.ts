// MAK-409, этап 2 (замена гейта skipped-has-steps): карточка с шагами тоже
// запускается фабрикой — плановых шагов single_executor больше нет.
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { tryStartSingleExecutorPlan } from "../src/routes/dispatch.js";

const ownerId = `steps-owner-${crypto.randomUUID()}`;

describe("карточка со шагами стартует фабрикой", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp();
    db.prepare(
      `INSERT INTO users (id, name, email, password_hash, role, type, task_intake_mode)
       VALUES (?, 'Steps Owner', ?, '!', 'owner', 'human', 'manual')`,
    ).run(ownerId, `${ownerId}@test`);
  });

  afterAll(async () => {
    const tasks = db.prepare("SELECT id FROM tasks WHERE creator_id = ?").all(ownerId) as Array<{ id: string }>;
    for (const { id } of tasks) {
      db.prepare("DELETE FROM task_events WHERE task_id = ?").run(id);
      db.prepare("DELETE FROM factory_runs WHERE task_id = ?").run(id);
      db.prepare("DELETE FROM subtasks WHERE task_id = ?").run(id);
      db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
    }
    db.prepare("DELETE FROM users WHERE id = ?").run(ownerId);
    await app.close();
  });

  it("карточка с шагом получает фабричный запуск с явным шаблоном и ни одного плана", async () => {
    const id = crypto.randomUUID();
    db.prepare("INSERT INTO tasks (id, title, creator_id, status) VALUES (?, 'Карточка с шагом', ?, 'active')").run(id, ownerId);
    db.prepare("INSERT INTO subtasks (id, task_id, title, position) VALUES (?, ?, 'Шаг 1', 1)").run(crypto.randomUUID(), id);
    const outcome = await tryStartSingleExecutorPlan(id, ownerId, { manualStart: true, template: "delivery" });
    expect(outcome).toMatchObject({ ok: true, reason: "started", role: "factory" });
    const run = db.prepare("SELECT template_slug, status FROM factory_runs WHERE task_id = ?").get(id) as any;
    expect(run).toEqual({ template_slug: "delivery", status: "queued" });
    expect((db.prepare("SELECT count(*) n FROM task_collaboration_plans WHERE task_id=?").get(id) as { n: number }).n).toBe(0);
  });
});
