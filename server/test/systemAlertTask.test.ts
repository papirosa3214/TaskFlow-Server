import { afterAll, beforeAll, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { openAlerts, raiseAlert } from "../src/lib/systemAlerts.js";

let app: FastifyInstance;
const auth = (id = "u1") => ({ authorization: "Bearer " + app.jwt.sign({ id }) });
beforeAll(async () => { app = await buildApp(); });
afterAll(async () => { await app.close(); });

const state = async () => (await app.inject({ method: "GET", url: "/api/system-state", headers: auth() })).json().incidents;
const save = (alertId: string, user = "u1") => app.inject({
  method: "POST", url: "/api/tasks", headers: auth(user),
  payload: { title: "Исправить сбой", description: "Заполненное описание", system_alert_id: alertId },
});

it("links the existing incident to one ordinary task, retries are idempotent and completion resolves the alert", async () => {
  const { id } = raiseAlert({ key: "manual-test-complete", title: "Сбой", description: "Подробности" });
  expect((await state()).find((x: any) => x.id === id)).toMatchObject({
    task_id: null, can_create_task: true, description: "Подробности",
  });
  const result = await save(id);
  expect(result.statusCode).toBe(200);
  const task = result.json().task;
  expect((await save(id)).json().task.id).toBe(task.id);
  expect(db.prepare("SELECT service_hidden FROM tasks WHERE id = ?").get(task.id)).toMatchObject({ service_hidden: 0 });
  expect((await state()).find((x: any) => x.id === id)).toMatchObject({
    task_id: task.id, can_create_task: false, fixed: false,
  });
  db.prepare("UPDATE tasks SET status='completed', completed_at=datetime('now') WHERE id=?").run(task.id);
  expect((await state()).find((x: any) => x.id === id)).toMatchObject({ fixed: true, task_id: task.id });
  expect(openAlerts().some(a => a.id === id)).toBe(false);
  expect(raiseAlert({ key: "manual-test-complete", title: "Новый сбой", description: "Снова" }).created).toBe(true);
});

it("archiving the linked card hides its incident without deleting the incident record", async () => {
  const { id } = raiseAlert({ key: "manual-test-archive", title: "Сбой", description: "Подробности" });
  const result = await save(id);
  expect(result.statusCode).toBe(200);
  const task = result.json().task;
  const archive = await app.inject({ method: "POST", url: `/api/tasks/${task.id}/archive`, headers: auth() });
  expect(archive.statusCode).toBe(200);
  expect((await state()).some((x: any) => x.id === id)).toBe(false);
  expect(openAlerts().some(a => a.id === id)).toBe(false);
  expect(db.prepare("SELECT id FROM system_alerts WHERE id = ?").get(id)).toEqual({ id });
  expect((await save(id)).statusCode).toBe(409);
});

it("does not turn a missing alert into an unrelated task", async () => {
  expect((await save("missing-alert")).statusCode).toBe(404);
});

it("cannot be opened for writing by a regular agent", async () => {
  db.prepare(`INSERT INTO users (id, name, email, password_hash, role, type)
    VALUES ('test-alert-agent', 'Agent', 'alert-agent@example.test', 'x', 'agent', 'ai')`).run();
  const { id } = raiseAlert({ key: "manual-test-permissions", title: "Сбой", description: "Подробности" });
  expect((await save(id, "test-alert-agent")).statusCode).toBe(403);
  expect(db.prepare("SELECT linked_task_id FROM system_alerts WHERE id = ?").get(id)).toEqual({ linked_task_id: null });
});
