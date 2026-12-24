// MAK-409, этап 2: мост «владелец → фабрика» — /run без флага, выбор роли
// в owner_selected_role больше не влияет на шаблон (роли заменены узлами).
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";

const ownerId = `bridge-owner-${crypto.randomUUID()}`;

describe("мост владелец → фабрика", () => {
  let app: FastifyInstance;
  let auth: { authorization: string };

  beforeAll(async () => {
    app = await buildApp();
    db.prepare(
      `INSERT INTO users (id, name, email, password_hash, role, type, task_intake_mode)
       VALUES (?, 'Bridge Owner', ?, '!', 'owner', 'human', 'manual')`,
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

  function makeTask(label: string, role: string | null): string {
    const id = crypto.randomUUID();
    db.prepare(
      "INSERT INTO tasks (id, title, creator_id, status, owner_selected_role) VALUES (?, ?, ?, 'active', ?)",
    ).run(id, `Bridge ${label}`, ownerId, role);
    return id;
  }

  it("/run без флага готовности работает с явным шаблоном", async () => {
    const id = makeTask("no-flag", null);
    const res = await app.inject({ method: "POST", url: `/api/tasks/${id}/run`, headers: auth, payload: { mode: "executor", template: "delivery" } });
    expect(res.statusCode).toBe(200);
    expect(res.json().run_id).toBeTruthy();
    const run = db.prepare("SELECT template_slug, status FROM factory_runs WHERE task_id = ?").get(id) as any;
    expect(run).toEqual({ template_slug: "delivery", status: "queued" });
  });

  it("PATCH owner_selected_role и ready_for_pickup сразу → флаг без фабричного запуска", async () => {
    const id = makeTask("role-and-flag", null);
    const patch = await app.inject({
      method: "PATCH",
      url: `/api/tasks/${id}`,
      headers: auth,
      payload: { owner_selected_role: "designer", ready_for_pickup: true },
    });
    expect(patch.statusCode).toBe(200);
    const runs = db.prepare("SELECT template_slug FROM factory_runs WHERE task_id = ?").all(id) as any[];
    expect(runs).toHaveLength(0);
    expect((db.prepare("SELECT count(*) n FROM task_collaboration_plans WHERE task_id=?").get(id) as { n: number }).n).toBe(0);
  });

  it("встроенные шаблоны не возвращаются", () => {
    const rows = db
      .prepare("SELECT slug FROM factory_templates WHERE slug IN ('task-work','task-review','task-work-review') AND status='published'")
      .all() as Array<{ slug: string }>;
    expect(rows).toEqual([]);
  });
});
