// MAK-409, этап 2 (замена MAK-67): план из одного шага заменён фабричным
// запуском task-work; правило «Система» осталось у вызывающих входов, сам
// запуск фабрики от тумблера не зависит.
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { tryStartSingleExecutorPlan } from "../src/routes/dispatch.js";

const ownerId = `mak67-owner-${crypto.randomUUID()}`;

describe("MAK-67 → фабрика: запуск карточки без плана", () => {
  let app: FastifyInstance;
  let auth: { authorization: string };

  beforeAll(async () => {
    app = await buildApp();
    db.prepare(
      `INSERT INTO users (id, name, email, password_hash, role, type, task_intake_mode)
       VALUES (?, 'MAK67 Owner', ?, '!', 'owner', 'human', 'manual')`,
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
    db.prepare("INSERT INTO tasks (id, title, creator_id, status) VALUES (?, ?, ?, 'active')").run(
      id,
      `MAK67 ${label}`,
      ownerId,
    );
    return id;
  }

  it("ручной /run создаёт ровно один фабричный запуск; повтор при активном — 409", async () => {
    const id = makeTask("manual");
    const first = await app.inject({ method: "POST", url: `/api/tasks/${id}/run`, headers: auth, payload: { mode: "executor", template: "delivery" } });
    expect(first.statusCode).toBe(200);
    expect(first.json().run_id).toBeTruthy();
    const runs = db.prepare("SELECT id, template_slug, status FROM factory_runs WHERE task_id = ?").all(id) as any[];
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ template_slug: "delivery", status: "queued" });
    const second = await app.inject({ method: "POST", url: `/api/tasks/${id}/run`, headers: auth, payload: { mode: "executor", template: "delivery" } });
    expect(second.statusCode).toBe(409);
    expect((db.prepare("SELECT count(*) n FROM factory_runs WHERE task_id = ?").get(id) as { n: number }).n).toBe(1);
  });

  it("шим стартует только ручной путь с шаблоном и не создаёт планов", async () => {
    const id = makeTask("shim");
    const auto = await tryStartSingleExecutorPlan(id, ownerId, { system: true });
    expect(auto).toEqual({ ok: true, reason: "skipped-no-template" });
    const outcome = await tryStartSingleExecutorPlan(id, ownerId, { manualStart: true, template: "delivery" });
    expect(outcome).toMatchObject({ ok: true, reason: "started", role: "factory" });
    expect((outcome as any).runId).toBeTruthy();
    expect((db.prepare("SELECT count(*) n FROM task_collaboration_plans WHERE task_id = ?").get(id) as { n: number }).n).toBe(0);
  });
});
