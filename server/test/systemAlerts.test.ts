// Решение владельца 19.11.2026: внутренняя поломка TaskFlow — запись тревоги,
// а не карточка с ролями. Роль под ограниченным `tfrole` такое не доведёт
// (пример 2d86599a: правка готова и застряла в ветке). Тревогу видно во
// «Входящих» владельца (kind `alert`) и в «Состоянии системы».
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { raiseAlert, resolveAlert, openAlerts } from "../src/lib/systemAlerts.js";
import { __raiseWatchAlert } from "../src/lib/noteAccessWatcher.js";
import { seedRoleAccounts } from "./helpers/seedOwner.js";

const KEY = "note-access-watch";
let app: FastifyInstance;
const auth = () => ({ authorization: "Bearer " + app.jwt.sign({ id: "u1" }) });
const inbox = async () => (await app.inject({ method: "GET", url: "/api/attention", headers: auth() })).json();
const systemState = async () =>
  (await app.inject({ method: "GET", url: "/api/system-state", headers: auth() })).json();

beforeAll(async () => {
  app = await buildApp();
  seedRoleAccounts(db);
  db.prepare("DELETE FROM system_alerts WHERE key = ?").run(KEY);
  db.prepare("DELETE FROM tasks WHERE incident_key = ?").run(KEY);
});
afterAll(async () => {
  db.prepare("DELETE FROM system_alerts WHERE key = ?").run(KEY);
  await app.close();
});

describe("тревога сторожа — запись, а не карточка", () => {
  it("не заводит задачу с incident_key и не создаёт роль-план", () => {
    __raiseWatchAlert("проба чтения заметки не увеличила счётчик");

    const alerts = db.prepare("SELECT * FROM system_alerts WHERE key = ?").all(KEY) as any[];
    expect(alerts).toHaveLength(1);
    const cards = db
      .prepare("SELECT COUNT(*) AS n FROM tasks WHERE incident_key = ?")
      .get(KEY) as any;
    expect(cards.n).toBe(0);
    const plans = db
      .prepare("SELECT COUNT(*) AS n FROM subtasks s WHERE s.task_id IN (SELECT id FROM tasks WHERE incident_key = ?)")
      .get(KEY) as any;
    expect(plans.n).toBe(0);
  });

  it("видна во «Входящих» как alert с текстом «что случилось / что делать»", async () => {
    const body = await inbox();
    const ticket = (body.tickets as any[]).find((t) => t.kind === "alert" && t.id.startsWith("alert:"));
    expect(ticket).toBeTruthy();
    expect(ticket.title).toContain("Счётчик обращений к заметкам не работает");
    expect(ticket.body).toContain("Что случилось");
    expect(ticket.body).toContain("Что делать");
    expect(ticket.role).toBe("TaskFlow");
    // Карточки у тревоги нет — и ссылки на карточку тоже.
    expect(ticket.task_id).toBeNull();
  });

  it("видна в «Состоянии системы» как поломка TaskFlow", async () => {
    const body = await systemState();
    const row = (body.incidents as any[]).find((i) => i.key === KEY);
    expect(row).toBeTruthy();
    expect(row.fixed).toBe(false);
    expect(row.kind).toBe("alert");
    expect(body.counts.open).toBeGreaterThanOrEqual(1);
  });

  it("закрытая тревога уходит из «Входящих», а в сводке помечена починенной", async () => {
    expect(resolveAlert(KEY, "Проба снова считает обращения")).toBeGreaterThanOrEqual(1);

    const tickets = (await inbox()).tickets as any[];
    expect(tickets.some((t) => t.kind === "alert" && t.title.includes("Счётчик обращений"))).toBe(false);

    const body = await systemState();
    const row = (body.incidents as any[]).find((i) => i.key === KEY);
    expect(row?.fixed).toBe(true);
    expect((body.closed as any[]).some((c) => c.key === KEY)).toBe(true);
  });

  it("повторное срабатывание поднимает счётчик, а не плодит записи", () => {
    const first = raiseAlert({ key: KEY, title: "Проверочная тревога", description: "первое" });
    expect(first.created).toBe(true);
    const again = raiseAlert({ key: KEY, title: "Проверочная тревога", description: "второе" });
    expect(again).toEqual({ id: first.id, created: false });
    const row = db.prepare("SELECT occurrences, description FROM system_alerts WHERE id = ?").get(first.id) as any;
    expect(row.occurrences).toBe(2);
    expect(row.description).toBe("второе");
    expect(openAlerts().filter((a) => a.key === KEY)).toHaveLength(1);
  });
});
