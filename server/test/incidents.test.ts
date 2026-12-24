import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { openIncidentTaskId, incidentRaisedRecently } from "../src/lib/incidents.js";
import { purgeTasks } from "../src/lib/taskPurge.js";
import { legacyIncidentCard } from "./helpers/legacyIncident.js";

// Решение владельца 19.11.2026: карточку починки сервер больше не заводит
// (тревога — запись system_alerts, см. systemAlerts.test.ts). Уже открытые
// карточки старого образца не удаляются: их по-прежнему видно в «Состоянии
// системы» и по ним работают сторожа.
describe("карточки починки старого образца только читаются", () => {
  let app: FastifyInstance;
  const KEY = "test-incident-legacy";
  const owner = () => (db.prepare("SELECT id FROM users WHERE role = 'owner' LIMIT 1").get() as any).id as string;
  const headers = () => ({ authorization: "Bearer " + app.jwt.sign({ id: owner() }) });
  const clean = () =>
    purgeTasks((db.prepare("SELECT id FROM tasks WHERE incident_key = ?").all(KEY) as any[]).map((r) => r.id));

  beforeAll(async () => { app = await buildApp(); clean(); });
  afterAll(async () => { clean(); await app.close(); });

  it("старая карточка открывается по ключу и считается свежей поломкой", () => {
    const { taskId } = legacyIncidentCard({
      key: KEY,
      title: "Проверочная поломка шлюза",
      description: "## Что случилось\nпроба",
    });
    expect(openIncidentTaskId(KEY)).toBe(taskId);
    expect(incidentRaisedRecently(KEY)).toBe(true);
  });

  it("та же старая карточка видна в «Состоянии системы»", async () => {
    const id = openIncidentTaskId(KEY)!;
    const res = await app.inject({ method: "GET", url: "/api/system-state", headers: headers() });
    expect(res.statusCode).toBe(200);
    const mine = (res.json() as any).incidents.find((i: any) => i.id === id);
    expect(mine).toMatchObject({ key: KEY, fixed: false });
  });

  it("закрытая карточка ключ не держит", () => {
    const id = openIncidentTaskId(KEY)!;
    db.prepare("UPDATE tasks SET status = 'completed' WHERE id = ?").run(id);
    expect(openIncidentTaskId(KEY)).toBeNull();
  });
});
