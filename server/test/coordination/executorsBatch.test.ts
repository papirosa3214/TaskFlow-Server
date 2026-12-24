// Пакет интервалов шагов для строки задачи в списке проекта.
//
// Список проекта рисует десятки строк, и запрос на каждую строку — это N+1.
// Батч отдаёт по списку id то, что нужно полосе-ганту: шаг, роль, состояние и
// интервал захода. Проверяем:
//   1. Два id за один запрос — по каждому свои шаги, порядок как в плане.
//   2. Время берётся из последнего захода шага, у закрытого есть ended_at.
//   3. Чужая и несуществующая карточка в ответ не попадают (доступ).
//   4. Больше лимита id — 400, пустой список — пустой ответ без падения.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import { buildApp } from "../../src/index.js";
import db from "../../src/db.js";
import type { FastifyInstance } from "fastify";

const uid = (): string => crypto.randomUUID();

let app: FastifyInstance;
let ownerToken: string;
let ownerId: string;
let strangerToken: string;
let strangerId: string;
let taskA: string;
let taskB: string;
let strangerTask: string;
let stepA1: string;
let stepA2: string;
let stepB1: string;

type IntervalStep = {
  subtask_id: string;
  plan_node_key: string | null;
  role: string | null;
  role_title: string | null;
  state: string;
  state_title: string;
  done: boolean;
  skipped: boolean;
  started_at: string | null;
  ended_at: string | null;
  rework_count: number;
  intervals: Array<{ started_at: string; ended_at: string | null }>;
};

type BatchAnswer = { tasks: Array<{ task_id: string; steps: IntervalStep[] }> };

const register = async (email: string): Promise<{ id: string; token: string }> => {
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/register",
    payload: { email, password: "test-password-strong-1", name: email },
  });
  expect(res.statusCode, res.body).toBe(200);
  const body = res.json() as { user: { id: string }; token: string };
  return { id: body.user.id, token: body.token };
};

const makeTask = (title: string, creator: string): string => {
  const id = `task_${uid()}`;
  db.prepare(
    `INSERT INTO tasks (id, title, status, creator_id, assignee_id, agent_state, position, archived_at)
     VALUES (?, ?, 'active', ?, ?, NULL, 0, NULL)`,
  ).run(id, title, creator, creator);
  return id;
};

const makePlan = (taskId: string, creator: string, steps: Array<{ key: string; role: string }>): string => {
  const planId = `plan_${uid()}`;
  db.prepare(
    `INSERT INTO task_collaboration_plans (id, task_id, status, revision, profile, rationale, created_by)
     VALUES (?, ?, 'approved', 1, 'manual', 'executors-batch', ?)`,
  ).run(planId, taskId, creator);
  const insertNode = db.prepare(
    `INSERT INTO task_collaboration_plan_nodes
       (id, plan_id, slot_key, role_key, expected_result, output_artifact_json, instructions, iteration, skipped_at, rework_of_key)
     VALUES (?, ?, ?, ?, 'result', NULL, NULL, 0, NULL, NULL)`,
  );
  const insertSlot = db.prepare(
    `INSERT INTO subtasks (id, task_id, title, position, done, collaboration_plan_id, plan_node_key, agent_state)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  steps.forEach((step, index) => {
    insertNode.run(`node_${uid()}`, planId, step.key, step.role);
    insertSlot.run(`sub_${uid()}`, taskId, step.key, index, 0, planId, step.key, null);
  });
  return planId;
};

const slotId = (taskId: string, key: string): string =>
  (
    db
      .prepare("SELECT id FROM subtasks WHERE task_id = ? AND plan_node_key = ?")
      .get(taskId, key) as { id: string } | undefined
  )!.id;

const addAttempt = (
  taskId: string,
  subtaskId: string,
  startedAt: string,
  endedAt: string | null,
  executorId: string,
): void => {
  db.prepare(
    `INSERT INTO attempts (id, task_id, subtask_id, executor_id, started_at, ended_at, outcome)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(`att_${uid()}`, taskId, subtaskId, executorId, startedAt, endedAt, endedAt ? "success" : null);
};

beforeAll(async () => {
  app = await buildApp();
  await app.ready();

  const owner = await register(`batch-owner-${Date.now()}@test.local`);
  ownerId = owner.id;
  ownerToken = owner.token;
  db.prepare("UPDATE users SET role = 'owner' WHERE id = ?").run(ownerId);

  const stranger = await register(`batch-stranger-${Date.now()}@test.local`);
  strangerId = stranger.id;
  strangerToken = stranger.token;

  taskA = makeTask("batch-a", ownerId);
  makePlan(taskA, ownerId, [
    { key: "work_1", role: "infra_engineer" },
    { key: "work_2", role: "qa" },
  ]);
  stepA1 = slotId(taskA, "work_1");
  stepA2 = slotId(taskA, "work_2");
  addAttempt(taskA, stepA1, "2026-11-15 18:00:00", "2026-11-15 18:08:00", ownerId);
  // У второго шага два захода: в ответ идёт последний.
  addAttempt(taskA, stepA2, "2026-11-15 18:08:00", "2026-11-15 18:10:00", ownerId);
  addAttempt(taskA, stepA2, "2026-11-15 18:30:00", "2026-11-15 18:41:00", ownerId);

  taskB = makeTask("batch-b", ownerId);
  makePlan(taskB, ownerId, [{ key: "work_1", role: "builder" }]);
  stepB1 = slotId(taskB, "work_1");
  db.prepare("UPDATE subtasks SET done = 1 WHERE id = ?").run(stepB1);

  strangerTask = makeTask("batch-stranger", strangerId);
});

afterAll(async () => {
  await app.close();
});

describe("GET /api/coordination/executors", () => {
  it("отдаёт шаги обеих карточек одним ответом, в порядке плана", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/coordination/executors?ids=${taskA},${taskB}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as BatchAnswer;

    expect(body.tasks.map((t) => t.task_id)).toEqual([taskA, taskB]);
    expect(body.tasks[0].steps.map((s) => s.plan_node_key)).toEqual(["work_1", "work_2"]);
    expect(body.tasks[1].steps).toHaveLength(1);
  });

  // Одна строка на узел плана (владелец 19.11.2026): повторные заходы узла не
  // добавляют строк — время полосы идёт от первого захода до последнего
  // закрытого, все заходы едут в `intervals` для заливки, а их число — в
  // `rework_count` (жёлтая стрелка «↩1»).
  it("время полосы — первый заход и последний закрытый, все заходы в intervals", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/coordination/executors?ids=${taskA},${taskB}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    const body = res.json() as BatchAnswer;
    const [first, second] = body.tasks[0].steps;

    expect(first.role).toBe("infra_engineer");
    expect(first.started_at).toBe("2026-11-15 18:00:00");
    expect(first.ended_at).toBe("2026-11-15 18:08:00");

    expect(second.started_at).toBe("2026-11-15 18:08:00");
    expect(second.ended_at).toBe("2026-11-15 18:41:00");
    expect(second.intervals).toEqual([
      { started_at: "2026-11-15 18:08:00", ended_at: "2026-11-15 18:10:00" },
      { started_at: "2026-11-15 18:30:00", ended_at: "2026-11-15 18:41:00" },
    ]);
    expect(first.rework_count).toBe(0);
    // У второго узла два захода — один возврат.
    expect(second.rework_count).toBe(1);

    const closed = body.tasks[1].steps[0];
    expect(closed.done).toBe(true);
    expect(closed.state).toBe("done");
    expect(closed.state_title).toBe("Готово");
  });

  it("не отдаёт чужую и несуществующую карточку", async () => {
    // Владелец видит все карточки, поэтому закрытость проверяем от лица
    // обычного пользователя: его задача остаётся, задача владельца — нет.
    const res = await app.inject({
      method: "GET",
      url: `/api/coordination/executors?ids=${strangerTask},${taskA},no-such-task`,
      headers: { authorization: `Bearer ${strangerToken}` },
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as BatchAnswer;
    expect(body.tasks.map((t) => t.task_id)).toEqual([strangerTask]);
  });

  it("пустой список — пустой ответ, больше лимита — 400", async () => {
    const empty = await app.inject({
      method: "GET",
      url: "/api/coordination/executors",
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(empty.statusCode, empty.body).toBe(200);
    expect((empty.json() as BatchAnswer).tasks).toEqual([]);

    const many = Array.from({ length: 51 }, (_, i) => `task_${i}`).join(",");
    const tooMany = await app.inject({
      method: "GET",
      url: `/api/coordination/executors?ids=${many}`,
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(tooMany.statusCode).toBe(400);
    expect((tooMany.json() as { error: string }).error).toBe("too_many_ids");
  });

  it("без токена — 401", async () => {
    const res = await app.inject({ method: "GET", url: `/api/coordination/executors?ids=${taskA}` });
    expect(res.statusCode).toBe(401);
  });
});
