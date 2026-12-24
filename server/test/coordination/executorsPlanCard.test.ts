// Строка-карточка задачи в списках: пакет интервалов отдаёт и ЧЕРНОВОЙ план.
//
// Владелец 19.11.2026: карточка задачи (макет task-plan-card.html) заменяет
// строку задачи. Блок «Команда» строится по плану карточки:
//   • плана нет — блока нет;
//   • план сформирован, но не утверждён — только роли (кружок + имя);
//   • план утверждён — полосы со временем, кольцами и шкалой.
// Поэтому батч обязан отдавать узлы плана и в статусе `draft` (раньше от были
// видны только через подзадачи, а они появляются лишь при утверждении), вместе
// с признаком статуса плана, порядком шага, долей готовых пунктов работы роли,
// тем, кого шаг ждёт, и причиной блокировки.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import { buildApp } from "../../src/index.js";
import db from "../../src/db.js";
import type { FastifyInstance } from "fastify";

const uid = (): string => crypto.randomUUID();

let app: FastifyInstance;
let ownerToken: string;
let ownerId: string;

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

const makeTask = (title: string, creator: string, blockedReason: string | null = null): string => {
  const id = `task_${uid()}`;
  db.prepare(
    `INSERT INTO tasks (id, title, status, creator_id, assignee_id, agent_state, position, archived_at, blocked_reason)
     VALUES (?, ?, 'active', ?, ?, NULL, 0, NULL, ?)`,
  ).run(id, title, creator, creator, blockedReason);
  return id;
};

const makePlan = (
  taskId: string,
  creator: string,
  status: "draft" | "approved",
  steps: Array<{ key: string; role: string }>,
  opts: { subtasks?: boolean } = {},
): string => {
  const planId = `plan_${uid()}`;
  db.prepare(
    `INSERT INTO task_collaboration_plans (id, task_id, status, revision, profile, rationale, created_by)
     VALUES (?, ?, ?, 1, 'manual', 'plan-card', ?)`,
  ).run(planId, taskId, status, creator);
  const insertNode = db.prepare(
    `INSERT INTO task_collaboration_plan_nodes
       (id, plan_id, slot_key, role_key, expected_result, output_artifact_json, instructions, iteration, skipped_at, rework_of_key)
     VALUES (?, ?, ?, ?, 'result', NULL, NULL, 0, NULL, NULL)`,
  );
  const insertSlot = db.prepare(
    `INSERT INTO subtasks (id, task_id, title, position, done, collaboration_plan_id, plan_node_key, agent_state)
     VALUES (?, ?, ?, ?, 0, ?, ?, NULL)`,
  );
  steps.forEach((step, index) => {
    insertNode.run(`node_${uid()}`, planId, step.key, step.role);
    if (opts.subtasks !== false) {
      insertSlot.run(`sub_${uid()}`, taskId, step.key, index, planId, step.key);
    }
  });
  return planId;
};

const addEdge = (planId: string, from: string, to: string): void => {
  db.prepare(
    `INSERT INTO task_collaboration_plan_edges (id, plan_id, from_slot_key, to_slot_key, start_condition)
     VALUES (?, ?, ?, ?, 'submitted')`,
  ).run(`edge_${uid()}`, planId, from, to);
};

const slotId = (taskId: string, key: string): string =>
  (
    db
      .prepare("SELECT id FROM subtasks WHERE task_id = ? AND plan_node_key = ?")
      .get(taskId, key) as { id: string } | undefined
  )!.id;

const addAttempt = (taskId: string, subtaskId: string, startedAt: string, endedAt: string | null): void => {
  db.prepare(
    `INSERT INTO attempts (id, task_id, subtask_id, executor_id, started_at, ended_at, outcome)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(`att_${uid()}`, taskId, subtaskId, ownerId, startedAt, endedAt, endedAt ? "success" : null);
};

const addWorkPlan = (subtaskId: string, states: string[]): void => {
  db.prepare(
    `INSERT INTO subtask_work_plans (subtask_id, revision, items_json, author_id, updated_at)
     VALUES (?, 1, ?, ?, '2026-11-15T18:00:00.000Z')`,
  ).run(subtaskId, JSON.stringify(states.map((state, i) => ({ id: `i${i}`, title: `пункт ${i}`, state }))), ownerId);
};

const roleTitle = (key: string): string =>
  (db.prepare("SELECT title FROM roles WHERE key = ?").get(key) as { title: string } | undefined)?.title ?? key;

type Step = {
  subtask_id: string | null;
  plan_node_key: string | null;
  role: string | null;
  role_title: string | null;
  state: string;
  state_title: string;
  done: boolean;
  skipped: boolean;
  started_at: string | null;
  ended_at: string | null;
  position: number;
  plan_status: "draft" | "approved" | null;
  progress: number | null;
  waiting_for: string | null;
  block_reason: string | null;
  rework_count: number;
  is_rework: boolean;
  intervals: Array<{ started_at: string; ended_at: string | null }>;
};

type Answer = {
  tasks: Array<{
    task_id: string;
    plan_status: "draft" | "approved" | null;
    done_count: number;
    total_count: number;
    total_minutes: number | null;
    steps: Step[];
  }>;
};

const read = async (ids: string[]): Promise<Answer> => {
  const res = await app.inject({
    method: "GET",
    url: `/api/coordination/executors?ids=${ids.join(",")}`,
    headers: { authorization: `Bearer ${ownerToken}` },
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as Answer;
};

let draftTask: string;
let approvedTask: string;
let plainTask: string;
let blockedTask: string;
let waitingTask: string;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  const owner = await register(`plan-card-owner-${Date.now()}@test.local`);
  ownerId = owner.id;
  ownerToken = owner.token;
  db.prepare("UPDATE users SET role = 'owner' WHERE id = ?").run(ownerId);

  // Черновой план: узлы есть, подзадач ещё нет — их создаёт утверждение.
  draftTask = makeTask("plan-card-draft", ownerId);
  makePlan(draftTask, ownerId, "draft", [
    { key: "work_1", role: "infra_engineer" },
    { key: "work_2", role: "qa" },
  ], { subtasks: false });

  // Утверждённый план: роли, порядок, доля готовых пунктов, ожидание и время.
  approvedTask = makeTask("plan-card-approved", ownerId);
  const approvedPlan = makePlan(approvedTask, ownerId, "approved", [
    { key: "work_1", role: "infra_engineer" },
    { key: "work_2", role: "qa" },
  ]);
  addEdge(approvedPlan, "work_1", "work_2");
  const first = slotId(approvedTask, "work_1");
  addAttempt(approvedTask, first, "2026-11-15 18:00:00", "2026-11-15 18:08:00");
  db.prepare("UPDATE subtasks SET done = 1 WHERE id = ?").run(first);
  addWorkPlan(slotId(approvedTask, "work_2"), ["done", "done", "pending"]);

  // Подзадачи без плана (старые карточки) — строки остаются, статуса плана нет.
  plainTask = makeTask("plan-card-plain", ownerId);
  db.prepare(
    `INSERT INTO subtasks (id, task_id, title, position, done, collaboration_plan_id, plan_node_key, agent_state)
     VALUES (?, ?, 'шаг без плана', 0, 0, NULL, NULL, NULL)`,
  ).run(`sub_${uid()}`, plainTask);

  // Первый шаг ещё не закрыт — второй ждёт именно его роль.
  waitingTask = makeTask("plan-card-waiting", ownerId);
  const waitingPlan = makePlan(waitingTask, ownerId, "approved", [
    { key: "work_1", role: "infra_engineer" },
    { key: "work_2", role: "qa" },
  ]);
  addEdge(waitingPlan, "work_1", "work_2");
  db.prepare("UPDATE subtasks SET agent_state = 'in_progress' WHERE task_id = ? AND plan_node_key = 'work_1'").run(waitingTask);

  blockedTask = makeTask("plan-card-blocked", ownerId, "нет доступа к репозиторию");
  const blockedPlan = makePlan(blockedTask, ownerId, "approved", [{ key: "work_1", role: "builder" }]);
  expect(blockedPlan.length).toBeGreaterThan(0);
  db.prepare("UPDATE subtasks SET agent_state = 'blocked' WHERE task_id = ?").run(blockedTask);
});

afterAll(async () => {
  await app.close();
});

describe("GET /api/coordination/executors — карточка плана", () => {
  it("черновой план отдаёт роли по узлам плана, без подзадач", async () => {
    const body = await read([draftTask]);
    const task = body.tasks[0];
    expect(task.plan_status).toBe("draft");
    expect(task.steps.map((s) => s.plan_node_key)).toEqual(["work_1", "work_2"]);
    expect(task.steps.map((s) => s.role_title)).toEqual([roleTitle("infra_engineer"), roleTitle("qa")]);
    expect(task.steps.every((s) => s.subtask_id === null)).toBe(true);
    expect(task.steps.every((s) => s.state === "waiting")).toBe(true);
    expect(task.steps.map((s) => s.position)).toEqual([1, 2]);
  });

  it("утверждённый план: порядок, счёт и общее время карточки", async () => {
    const body = await read([approvedTask]);
    const task = body.tasks[0];
    expect(task.plan_status).toBe("approved");
    expect(task.steps.map((s) => s.plan_node_key)).toEqual(["work_1", "work_2"]);
    expect(task.steps[0].done).toBe(true);
    expect(task.steps[0].started_at).toBe("2026-11-15 18:00:00");
    expect(task.done_count).toBe(1);
    expect(task.total_count).toBe(2);
    expect(task.total_minutes).toBe(8);
  });

  it("доля готовых пунктов работы роли — из чек-листа шага", async () => {
    const body = await read([approvedTask]);
    const step = body.tasks[0].steps.find((s) => s.plan_node_key === "work_2")!;
    expect(step.progress).toBeCloseTo(2 / 3, 3);
  });

  it("шаг ждёт незакрытую роль-предшественника по связям плана", async () => {
    const blocked = await read([blockedTask]);
    expect(blocked.tasks[0].steps[0].block_reason).toBe("нет доступа к репозиторию");
    expect(blocked.tasks[0].steps[0].state).toBe("blocked");

    // work_1 закрыт, поэтому work_2 не ждёт.
    const approved = await read([approvedTask]);
    const waiting = approved.tasks[0].steps.find((s) => s.plan_node_key === "work_2")!;
    expect(waiting.waiting_for).toBeNull();

    // А здесь первый шаг ещё идёт: второй называет, кого именно ждёт.
    const busy = await read([waitingTask]);
    const second = busy.tasks[0].steps.find((s) => s.plan_node_key === "work_2")!;
    expect(second.waiting_for).toBe(roleTitle("infra_engineer"));
    expect(busy.tasks[0].steps.find((s) => s.plan_node_key === "work_1")!.state).toBe("working");
  });

  it("шаг без плана остаётся строкой без статуса плана", async () => {
    const body = await read([plainTask]);
    const task = body.tasks[0];
    expect(task.plan_status).toBeNull();
    expect(task.steps).toHaveLength(1);
    expect(task.steps[0].plan_status).toBeNull();
    expect(task.steps[0].position).toBe(1);
  });
});

// Одна строка на узел плана (владелец 19.11.2026, уточнение к «одной полосе»):
// узлы рисуются как они есть — у роли может быть несколько узлов, и каждый идёт
// своей строкой. Строка не дублируется из-за возвратов: повторные заходы узла
// собираются в его полосу, а число возвратов уходит в `rework_count` — жёлтая
// стрелка «↩2» рядом с кольцом. Пример — длинная задача про Telegram: у builder
// один узел, куда он заходил трижды.
describe("GET /api/coordination/executors — на ком встала заблокированная карточка", () => {
  it("первый шаг, готовый к запуску, но не идущий, помечается заблокированным", async () => {
    const taskId = makeTask("plan-card-stalled", ownerId, "ждёт решения владельца");
    makePlan(taskId, ownerId, "approved", [
      { key: "a", role: "architect" },
      { key: "b", role: "builder" },
      { key: "c", role: "qa" },
    ]);
    db.prepare("UPDATE subtasks SET done = 1 WHERE id = ?").run(slotId(taskId, "a"));
    const body = await read([taskId]);
    const steps = body.tasks[0].steps;
    expect(steps.map((s) => s.state)).toEqual(["done", "blocked", "waiting"]);
    expect(steps[1].block_reason).toBe("ждёт решения владельца");
  });

  it("не заблокированная карточка шагов заблокированными не помечает", async () => {
    const taskId = makeTask("plan-card-not-stalled", ownerId);
    makePlan(taskId, ownerId, "approved", [
      { key: "a", role: "architect" },
      { key: "b", role: "builder" },
    ]);
    db.prepare("UPDATE subtasks SET done = 1 WHERE id = ?").run(slotId(taskId, "a"));
    const body = await read([taskId]);
    expect(body.tasks[0].steps.map((s) => s.state)).not.toContain("blocked");
  });
});

describe("GET /api/coordination/executors — одна строка на узел плана", () => {
  const addNode = (
    planId: string,
    taskId: string,
    key: string,
    role: string,
    position: number,
    reworkOf: string | null,
    agentState: string | null = null,
  ): string => {
    db.prepare(
      `INSERT INTO task_collaboration_plan_nodes
         (id, plan_id, slot_key, role_key, expected_result, output_artifact_json, instructions,
          iteration, skipped_at, rework_of_key)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?)`,
    ).run(`node_${uid()}`, planId, key, role, `result ${key}`, reworkOf ? 1 : 0, reworkOf);
    const subtask = `sub_${uid()}`;
    db.prepare(
      `INSERT INTO subtasks (id, task_id, title, position, done, collaboration_plan_id, plan_node_key, agent_state)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(subtask, taskId, key, position, planId, key, agentState);
    return subtask;
  };

  it("повторные заходы узла сохраняют интервалы без ложной доработки", async () => {
    const taskId = makeTask("plan-card-rework", ownerId);
    makePlan(taskId, ownerId, "approved", [
      { key: "build_1", role: "builder" },
      { key: "check_1", role: "qa" },
    ]);
    const base = slotId(taskId, "build_1");
    addAttempt(taskId, base, "2026-11-15 21:04:00", "2026-11-15 21:12:00");
    // Техническое возобновление: та же подзадача, без rework-узла.
    addAttempt(taskId, base, "2026-11-15 21:48:00", null);

    const body = await read([taskId]);
    const task = body.tasks[0];
    // Одна полоса на узел: build_1 — одна строка, check_1 — вторая.
    expect(task.steps.map((s) => s.plan_node_key)).toEqual(["build_1", "check_1"]);
    expect(task.steps.map((s) => s.role)).toEqual(["builder", "qa"]);
    const builder = task.steps[0];
    expect(builder.rework_count).toBe(0);
    expect(builder.state).toBe("working");
    expect(builder.done).toBe(false);
    expect(builder.started_at).toBe("2026-11-15 21:04:00");
    expect(builder.ended_at).toBeNull();
    expect(builder.intervals).toEqual([
      { started_at: "2026-11-15 21:04:00", ended_at: "2026-11-15 21:12:00" },
      { started_at: "2026-11-15 21:48:00", ended_at: null },
    ]);
    expect(task.steps[1].position).toBe(2);
    expect(task.steps[1].rework_count).toBe(0);
  });

  it("узел-доработка не добавляет строку: возврат — стрелка и число у исходного узла", async () => {
    const taskId = makeTask("plan-card-rework-node", ownerId);
    const planId = makePlan(taskId, ownerId, "approved", [{ key: "build_1", role: "builder" }]);
    const base = slotId(taskId, "build_1");
    db.prepare("UPDATE subtasks SET done = 1 WHERE id = ?").run(base);
    addAttempt(taskId, base, "2026-11-15 21:04:00", "2026-11-15 21:12:00");
    const fix = addNode(planId, taskId, "build_1_fix", "builder", 1, "build_1", "in_progress");
    addAttempt(taskId, fix, "2026-11-15 21:48:00", null);

    const body = await read([taskId]);
    const steps = body.tasks[0].steps;
    // Доработка — не новый участник: одна строка, ключ исходного узла.
    expect(steps.map((s) => s.plan_node_key)).toEqual(["build_1"]);
    expect(steps[0].rework_count).toBe(1);
    expect(steps[0].is_rework).toBe(true);
    // Состояние и время — по последнему узлу цепочки: доработка идёт.
    expect(steps[0].state).toBe("working");
    expect(steps[0].done).toBe(false);
    expect(steps[0].intervals).toHaveLength(2);
    expect(body.tasks[0].total_count).toBe(1);
  });

  it("заходы одной роли не наслаиваются: перекрытый обрывается началом следующего", async () => {
    const taskId = makeTask("plan-card-overlap", ownerId);
    makePlan(taskId, ownerId, "approved", [{ key: "build_1", role: "builder" }]);
    const base = slotId(taskId, "build_1");
    addAttempt(taskId, base, "2026-11-15 21:00:00", "2026-11-15 21:45:00");
    addAttempt(taskId, base, "2026-11-15 21:30:00", "2026-11-15 21:50:00");
    addAttempt(taskId, base, "2026-11-15 21:40:00", null);
    const body = await read([taskId]);
    expect(body.tasks[0].steps[0].intervals).toEqual([
      { started_at: "2026-11-15 21:00:00", ended_at: "2026-11-15 21:30:00" },
      { started_at: "2026-11-15 21:30:00", ended_at: "2026-11-15 21:40:00" },
      { started_at: "2026-11-15 21:40:00", ended_at: null },
    ]);
  });

  it("повтор роли в плане сохраняет одну строку без стрелки доработки", async () => {
    const taskId = makeTask("plan-card-repeat-role", ownerId);
    makePlan(taskId, ownerId, "approved", [
      { key: "orc_1", role: "architect" },
      { key: "dev_1", role: "builder" },
      { key: "orc_2", role: "architect" },
      { key: "orc_3", role: "architect" },
    ]);
    db.prepare("UPDATE subtasks SET done = 1 WHERE id = ?").run(slotId(taskId, "orc_1"));
    const body = await read([taskId]);
    const steps = body.tasks[0].steps;
    expect(steps.map((s) => s.role)).toEqual(["architect", "builder"]);
    expect(steps[0].rework_count).toBe(0);
    expect(steps[0].plan_node_key).toBe("orc_1");
    expect(body.tasks[0].total_count).toBe(2);
  });

  it("обычный блок после доработки не становится новым возвратом и останавливает открытый заход", async () => {
    const taskId = makeTask("plan-card-block-after-rework", ownerId);
    const planId = makePlan(taskId, ownerId, "approved", [{ key: "build_1", role: "builder" }]);
    const base = slotId(taskId, "build_1");
    db.prepare("UPDATE subtasks SET done = 1 WHERE id = ?").run(base);
    addAttempt(taskId, base, "2026-12-02 06:00:00", "2026-12-02 06:12:00");
    const fix = addNode(planId, taskId, "build_fix", "builder", 1, "build_1", "blocked");
    db.prepare("UPDATE subtasks SET block_type = 'capability', blocked_at = '2026-12-02 06:23:00' WHERE id = ?").run(fix);
    addAttempt(taskId, fix, "2026-12-02 06:14:00", null);
    const step = (await read([taskId])).tasks[0].steps[0];
    expect(step.state).toBe("blocked");
    expect(step.is_rework).toBe(false);
    expect(step.rework_count).toBe(1);
    expect(step.ended_at).toBe("2026-12-02 06:23:00");
    expect(step.intervals[1]).toEqual({ started_at: "2026-12-02 06:14:00", ended_at: "2026-12-02 06:23:00" });
  });

  it("три рабочих отрезка сохраняют две паузы и считают только работу", async () => {
    const taskId = makeTask("plan-card-three-intervals", ownerId);
    makePlan(taskId, ownerId, "approved", [{ key: "build_1", role: "builder" }]);
    const base = slotId(taskId, "build_1");
    db.prepare("UPDATE subtasks SET agent_state = 'blocked', blocked_at = '2026-12-02 06:51:00' WHERE id = ?").run(base);
    addAttempt(taskId, base, "2026-12-02 06:14:00", "2026-12-02 06:23:00");
    addAttempt(taskId, base, "2026-12-02 06:33:00", "2026-12-02 06:40:00");
    addAttempt(taskId, base, "2026-12-02 06:46:00", "2026-12-02 06:51:00");
    const task = (await read([taskId])).tasks[0];
    expect(task.steps[0].intervals).toEqual([
      { started_at: "2026-12-02 06:14:00", ended_at: "2026-12-02 06:23:00" },
      { started_at: "2026-12-02 06:33:00", ended_at: "2026-12-02 06:40:00" },
      { started_at: "2026-12-02 06:46:00", ended_at: "2026-12-02 06:51:00" },
    ]);
    expect(task.total_minutes).toBe(21);
    expect(task.steps[0].rework_count).toBe(0);
    expect(task.steps[0].is_rework).toBe(false);
  });

  it("шаг без узлов плана тоже останавливается на известном blocked_at", async () => {
    const taskId = makeTask("plan-card-plain-block", ownerId);
    makePlan(taskId, ownerId, "approved", [{ key: "build_1", role: "builder" }]);
    const base = slotId(taskId, "build_1");
    db.prepare("DELETE FROM task_collaboration_plan_nodes WHERE plan_id IN (SELECT id FROM task_collaboration_plans WHERE task_id = ?)").run(taskId);
    db.prepare("UPDATE subtasks SET agent_state = 'blocked', blocked_at = '2026-12-02 06:23:00' WHERE id = ?").run(base);
    addAttempt(taskId, base, "2026-12-02 06:14:00", null);
    const task = (await read([taskId])).tasks[0];
    expect(task.steps[0].intervals).toEqual([{ started_at: "2026-12-02 06:14:00", ended_at: "2026-12-02 06:23:00" }]);
    expect(task.total_minutes).toBe(9);
  });

  it("округляет суммарное время один раз, сохраняя короткие рабочие отрезки", async () => {
    const taskId = makeTask("plan-card-short-intervals", ownerId);
    makePlan(taskId, ownerId, "approved", [{ key: "build_1", role: "builder" }]);
    const base = slotId(taskId, "build_1");
    db.prepare("UPDATE subtasks SET done = 1 WHERE id = ?").run(base);
    addAttempt(taskId, base, "2026-12-02 06:14:00", "2026-12-02 06:14:20");
    addAttempt(taskId, base, "2026-12-02 06:15:00", "2026-12-02 06:15:20");
    addAttempt(taskId, base, "2026-12-02 06:16:00", "2026-12-02 06:16:20");
    expect((await read([taskId])).tasks[0].total_minutes).toBe(1);
  });

  it("число возвратов не больше предела доработок (3)", async () => {
    const taskId = makeTask("plan-card-rework-cap", ownerId);
    const planId = makePlan(taskId, ownerId, "approved", [{ key: "build_1", role: "builder" }]);
    const base = slotId(taskId, "build_1");
    addAttempt(taskId, base, "2026-11-15 21:00:00", "2026-11-15 21:05:00");
    let previous = "build_1";
    for (let n = 1; n <= 5; n++) {
      const key = `build_1_fix${n}`;
      const sub = addNode(planId, taskId, key, "builder", n, previous, "in_progress");
      addAttempt(taskId, sub, `2026-11-15 2${n}:10:00`, `2026-11-15 2${n}:20:00`);
      previous = key;
    }
    const body = await read([taskId]);
    expect(body.tasks[0].steps).toHaveLength(1);
    expect(body.tasks[0].steps[0].rework_count).toBe(3);
  });
});
