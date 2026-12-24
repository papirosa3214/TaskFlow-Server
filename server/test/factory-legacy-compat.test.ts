// Совместимость старого плана совместной работы: план старого формата
// (role_key + expected_result + start_condition) по-прежнему создаётся,
// читается и хранит узлы; новые виды узлов фабрики его не ломают.
import crypto from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";

let app: Awaited<ReturnType<typeof buildApp>>;
let ownerAuth: string;
let ownerId: string;

describe("старый план рабочего процесса совместим с фабрикой", () => {
  beforeAll(async () => {
    app = await buildApp();
    const reg = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: { name: "Legacy Owner", email: `legacy-${crypto.randomUUID()}@test`, password: "password123" },
    });
    ownerId = reg.json().user.id;
    db.prepare("UPDATE users SET role = 'owner', task_intake_mode = 'manual' WHERE id = ?").run(ownerId);
    ownerAuth = `Bearer ${reg.json().token}`;
  });

  afterAll(async () => {
    try {
      db.prepare("DELETE FROM tasks WHERE creator_id = ?").run(ownerId);
      db.prepare("DELETE FROM users WHERE id = ?").run(ownerId);
    } catch {
      // тестовые строки остаются в тестовой БД, если на них есть внешние ссылки
    }
    await app.close();
  });

  it("создаёт и читает план старого формата с ролью и условием ребра", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: { authorization: ownerAuth },
      payload: { title: `Legacy plan ${crypto.randomUUID()}` },
    });
    const taskId = created.json().task.id as string;
    const plan = await app.inject({
      method: "POST",
      url: `/api/tasks/${taskId}/collaboration-plans`,
      headers: { authorization: ownerAuth },
      payload: {
        profile: "full_cycle",
        rationale: "Старый план",
        context_version: 1,
        nodes: [
          { slot_key: "research", role_key: "researcher", expected_result: "Факты" },
          { slot_key: "architecture", role_key: "architect", expected_result: "Решение" },
        ],
        edges: [{ from_slot_key: "research", to_slot_key: "architecture", start_condition: "accepted" }],
      },
    });
    expect([200, 201]).toContain(plan.statusCode);
    const list = await app.inject({ method: "GET", url: `/api/tasks/${taskId}/collaboration-plans`, headers: { authorization: ownerAuth } });
    expect(list.statusCode).toBe(200);
    const plans = list.json().plans as any[];
    expect(plans.length).toBeGreaterThan(0);
    const saved = plans[0].plan ?? plans[0];
    expect(saved.nodes.map((n: any) => n.role_key).sort()).toEqual(["architect", "researcher"]);
    expect(saved.edges.length).toBe(1);
    expect(saved.edges[0].from_slot_key).toBe("research");
    expect(saved.edges[0].to_slot_key).toBe("architecture");
    // Новый вид узла в старом плане отклоняется — старые данные и контракт не смешиваются.
    const bad = await app.inject({
      method: "POST",
      url: `/api/tasks/${taskId}/collaboration-plans`,
      headers: { authorization: ownerAuth },
      payload: { profile: "full_cycle", rationale: "bad", context_version: 1, nodes: [{ slot_key: "loop", role_key: "loop", expected_result: "x" }], edges: [] },
    });
    expect(bad.statusCode).toBeGreaterThanOrEqual(400);
  });
});
