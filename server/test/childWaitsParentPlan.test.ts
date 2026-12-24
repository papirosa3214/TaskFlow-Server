// Владелец 20.10.2026: оркестратор завёл родителя и три дочерние карточки, и
// через 30 с автоприём сам запустил все три — пока план родителя (подготовка →
// дочерние → итог) висел неутверждённым черновиком. В ленте запуск значился
// от имени владельца, хотя он ничего не нажимал.
//
// Приёмка (после отказа от автозапуска без шаблона, 20.12.2026):
//  • автоприём без manualStart не стартует ни одну карточку, даже без плана
//    у предков;
//  • явный запуск владельцем (manualStart) с шаблоном проходит.
//
// Карточки заводятся в ручном режиме: в автоматическом сервер отдаёт их
// исполнителю прямо при создании, ещё до привязки к родителю.
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { FastifyInstance } from "fastify";

vi.mock("../src/runtime/inProcessRun.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/runtime/inProcessRun.js")>();
  return {
    ...actual,
    runRoleInProcess: async () => ({
      runId: "child-waits-run",
      completion: Promise.resolve(),
    }),
  };
});

import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { demoteSeededOwner, seedRoleAccounts } from "./helpers/seedOwner.js";
import { tryStartSingleExecutorPlan } from "../src/routes/dispatch.js";
import { SCHEDULER_USER_ID } from "../src/serviceUser.js";

describe("дочерняя карточка ждёт план родителя", () => {
  let app: FastifyInstance;
  let ownerAuth: { authorization: string };
  let ownerId: string;

  beforeAll(async () => {
    app = await buildApp();
    demoteSeededOwner(db);
    seedRoleAccounts(db);
    const reg = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: {
        name: "child-waits owner",
        email: `child-waits-${Date.now()}@test`,
        password: "password123",
      },
    });
    ownerId = reg.json().user.id as string;
    db.prepare("UPDATE users SET role='owner' WHERE id=?").run(ownerId);
    ownerAuth = { authorization: `Bearer ${reg.json().token}` };
  });

  beforeEach(() => setMode("manual"));

  afterAll(async () => {
    if (app) await app.close();
  });

  function setMode(mode: "automatic" | "manual"): void {
    db.prepare("UPDATE users SET task_intake_mode=? WHERE id=?").run(
      mode,
      ownerId,
    );
  }

  async function postTask(title: string, parentId?: string): Promise<string> {
    const r = await app.inject({
      method: "POST",
      url: "/api/tasks",
      headers: ownerAuth,
      payload: { title },
    });
    expect(r.statusCode).toBe(200);
    const id = (r.json().task as { id: string }).id;
    if (parentId)
      db.prepare("UPDATE tasks SET parent_id=? WHERE id=?").run(parentId, id);
    return id;
  }

  async function draftPlan(taskId: string): Promise<void> {
    const r = await app.inject({
      method: "POST",
      url: `/api/tasks/${taskId}/collaboration-plans`,
      headers: ownerAuth,
      payload: {
        profile: "single_executor",
        rationale: "План ветки родителя",
        nodes: [
          {
            slot_key: "executor",
            role_key: "architect",
            expected_result: "Итог ветки",
          },
        ],
        edges: [],
      },
    });
    expect(r.statusCode).toBe(201);
  }

  const plansOf = (taskId: string) =>
    db
      .prepare("SELECT status FROM task_collaboration_plans WHERE task_id=?")
      .all(taskId) as Array<{ status: string }>;

  it("автоприём без шаблона не запускает дочернюю, даже если у родителя есть план", async () => {
    const parent = await postTask("Родитель с черновиком плана");
    await draftPlan(parent);
    const child = await postTask("Дочерняя карточка", parent);

    setMode("automatic");
    const outcome = await tryStartSingleExecutorPlan(child, ownerId, {
      system: true,
    });
    expect(outcome).toEqual({ ok: true, reason: "skipped-no-template" });
    expect(plansOf(child)).toHaveLength(0);
  });

  it("автоприём без шаблона не запускает и внучку", async () => {
    const grand = await postTask("Дед");
    const parent = await postTask("Родитель без плана", grand);
    const child = await postTask("Внучка", parent);

    setMode("automatic");
    const outcome = await tryStartSingleExecutorPlan(child, ownerId, {
      system: true,
    });
    expect(outcome).toEqual({ ok: true, reason: "skipped-no-template" });
  });

  it("явный запуск владельцем дочерней карточки проходит", async () => {
    const parent = await postTask("Родитель для явного запуска");
    await draftPlan(parent);
    const child = await postTask("Дочерняя для явного запуска", parent);

    const outcome = await tryStartSingleExecutorPlan(child, ownerId, {
      manualStart: true,
      template: "delivery",
    });
    expect(outcome.ok && outcome.reason).toBe("started");
  });

  it("ручной запуск без шаблона отбивается 400", async () => {
    const child = await postTask("Дочерняя без шаблона");

    const outcome = await tryStartSingleExecutorPlan(child, ownerId, {
      manualStart: true,
    });
    expect(outcome).toMatchObject({ ok: false, reason: "failed", code: 400 });
  });
});

describe("исполнитель карточки следует за идущим слотом", () => {
  it("старт слота ставит его роль исполнителем, человека не трогает", async () => {
    const { followSlotAssignee } = await import("../src/runtime/planSubtaskAdmission.js");
    const id = `follow-slot-${Date.now()}`;
    const owner = (db.prepare("SELECT id FROM users WHERE role='owner' LIMIT 1").get() as { id: string }).id;
    db.prepare("INSERT INTO tasks(id,title,creator_id,assignee_id) VALUES(?,?,?,?)").run(id, "Слоты", owner, "role_builder");
    const assignee = () => (db.prepare("SELECT assignee_id FROM tasks WHERE id=?").get(id) as { assignee_id: string | null }).assignee_id;

    followSlotAssignee(id, "qa", SCHEDULER_USER_ID);
    expect(assignee()).toBe("role_qa");
    followSlotAssignee(id, "critic_verifier", SCHEDULER_USER_ID);
    expect(assignee()).toBe("role_critic_verifier");

    db.prepare("UPDATE tasks SET assignee_id=? WHERE id=?").run(owner, id);
    followSlotAssignee(id, "builder", SCHEDULER_USER_ID);
    expect(assignee()).toBe(owner);
  });
});
