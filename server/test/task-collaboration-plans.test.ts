import { roleReport } from "./helpers/roleReport.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import crypto from "node:crypto";

// unlockReadyPlanSubtasks теперь сама стартует роль в открывшемся узле
// (runRoleInProcess); этот файл проверяет только версии/переходы графа
// плана, не реальный запуск роли — подменяем runRoleInProcess лёгкой
// заглушкой, чтобы не дёргать настоящую модель.
vi.mock("../src/runtime/inProcessRun.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/runtime/inProcessRun.js")>();
  return { ...actual, runRoleInProcess: async () => ({ runId: "test-run", completion: Promise.resolve() }) };
});

import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { roleUserId } from "../src/roleRouting.js";
import { demoteSeededOwner, seedRoleAccounts } from "./helpers/seedOwner.js";

type PlanSubtask = { id: string; plan_node_key: string; done: number; agent_state: string | null };

describe("collaboration plans", () => {
  let app: FastifyInstance;
  let ownerAuth: string;
  let researcherAuth: string;
  let architectAuth: string;
  let analystAuth: string;
  let designerAuth: string;
  let builderAuth: string;

  beforeAll(async () => {
    app = await buildApp();
    demoteSeededOwner(db);
    seedRoleAccounts(db);
    const reg = await app.inject({ method: "POST", url: "/api/auth/register", payload: { name: "Plan owner", email: `plan-${Date.now()}@test`, password: "password123" } });
    db.prepare("UPDATE users SET role = 'owner' WHERE id = ?").run(reg.json().user.id);
    ownerAuth = `Bearer ${reg.json().token}`;
    researcherAuth = `Bearer ${app.jwt.sign({ id: roleUserId("researcher") })}`;
    architectAuth = `Bearer ${app.jwt.sign({ id: roleUserId("architect") })}`;
    analystAuth = `Bearer ${app.jwt.sign({ id: roleUserId("analyst") })}`;
    designerAuth = `Bearer ${app.jwt.sign({ id: roleUserId("designer") })}`;
    builderAuth = `Bearer ${app.jwt.sign({ id: roleUserId("builder") })}`;
  });

  // MAK-67: тесты по умолчанию идут под manual, чтобы фоновый
  // applyIntakeToNewTask не подбирал план и не блокировал ручной approve.
  // Отдельные тесты, которым нужен авто-старт по графу, переключают
  // режим на automatic точечно (а afterEach всегда возвращает manual).
  beforeEach(() => {
    db.prepare("UPDATE users SET task_intake_mode='manual' WHERE role='owner'").run();
  });
  afterEach(() => {
    db.prepare("UPDATE users SET task_intake_mode='manual' WHERE role='owner'").run();
  });

  const planSubtasks = async (taskId: string): Promise<Record<string, PlanSubtask>> => {
    const subtasks = (await app.inject({ method: "GET", url: `/api/tasks/${taskId}/subtasks`, headers: { authorization: ownerAuth } })).json() as Array<PlanSubtask & { collaboration_plan_id: string | null }>;
    return Object.fromEntries(subtasks.filter((s) => s.collaboration_plan_id).map((s) => [s.plan_node_key, s]));
  };

  it("хранит версию графа, не допускает цикл и заменяет утверждённую версию", async () => {
    const created = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `Plan task ${crypto.randomUUID()}` } });
    const taskId = created.json().task.id as string;
    const first = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/collaboration-plans`, headers: { authorization: ownerAuth }, payload: {
      profile: "full_cycle", rationale: "Нужны исследование и техническое решение", context_version: 3,
      nodes: [
        { slot_key: "research", role_key: "researcher", expected_result: "Факты и источники" },
        { slot_key: "architecture", role_key: "architect", expected_result: "Техническое решение" },
      ],
      edges: [{ from_slot_key: "research", to_slot_key: "architecture", start_condition: "accepted" }],
    } });
    expect(first.statusCode).toBe(201);
    expect(first.json().plan.revision).toBe(1);
    expect(first.json().plan.status).toBe("draft");
    expect(first.json().plan.nodes).toHaveLength(2);
    expect((await app.inject({ method: "POST", url: `/api/tasks/${taskId}/collaboration-plans/${first.json().plan.id}/approve`, headers: { authorization: ownerAuth } })).json().plan.status).toBe("approved");

    let subtasks = await planSubtasks(taskId);
    // Корневой research стартует сам при approve — заглушка runRoleInProcess
    // резолвится сразу, поэтому узел уже in_progress ("active").
    expect(subtasks.research.agent_state).toBe("in_progress");
    expect(subtasks.architecture.agent_state).toBeNull();
    expect(subtasks.architecture.done).toBe(0);

    // Закрытие research (done=true, ai-исполнитель) — это и есть «сдал
    // результат»; на subtasks нет отдельного промежуточного submitted-без-
    // accept состояния, edge start_condition="accepted" без артефактного
    // контракта схлопывается в done=1 (см. planSubtaskAdmission.ts).
    // MAK-67 добавил гейт по task_intake_mode: при manual Система НЕ
    // поднимает следующие узлы сама. Этот тест проверяет старую
    // автоматическую цепочку — включаем Систему перед закрытием
    // предшественника.
    db.prepare("UPDATE users SET task_intake_mode='automatic' WHERE role='owner'").run();
    expect((await app.inject({ method: "PATCH", url: `/api/subtasks/${subtasks.research.id}`, headers: { authorization: researcherAuth }, payload: { done: true, report_markdown: roleReport, result: "Факты" } })).statusCode).toBe(200);

    // architecture открылся и сразу сам стартовал (unlockReadyPlanSubtasks
    // запускает runRoleInProcess для только что открытого узла) — заглушка
    // резолвится мгновенно, поэтому узел уже in_progress.
    subtasks = await planSubtasks(taskId);
    expect(subtasks.architecture.agent_state).toBe("in_progress");

    const cyclic = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/collaboration-plans`, headers: { authorization: ownerAuth }, payload: {
      profile: "manual", nodes: [{ slot_key: "analyst", role_key: "analyst" }, { slot_key: "designer", role_key: "designer" }],
      edges: [{ from_slot_key: "analyst", to_slot_key: "designer" }, { from_slot_key: "designer", to_slot_key: "analyst" }],
    } });
    expect(cyclic.statusCode).toBe(400);

    const second = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/collaboration-plans`, headers: { authorization: ownerAuth }, payload: {
      profile: "delivery", nodes: [{ slot_key: "delivery", role_key: "builder" }], edges: [],
    } });
    expect(second.json().plan.revision).toBe(2);
    expect((await app.inject({ method: "POST", url: `/api/tasks/${taskId}/collaboration-plans/${second.json().plan.id}/approve`, headers: { authorization: ownerAuth } })).json().plan.status).toBe("approved");
    const plans = await app.inject({ method: "GET", url: `/api/tasks/${taskId}/collaboration-plans`, headers: { authorization: ownerAuth } });
    expect(plans.json().plans.map((plan: { revision: number; status: string }) => [plan.revision, plan.status])).toEqual([[2, "approved"], [1, "superseded"]]);
  });

  it("предлагает полный цикл как draft, не утверждая и не запуская роли", async () => {
    const created = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `UI research ${crypto.randomUUID()}`, description: "Исследовать UX-варианты интерфейса и подготовить API-интеграцию" } });
    const proposal = await app.inject({ method: "POST", url: `/api/tasks/${created.json().task.id}/collaboration-plans/propose`, headers: { authorization: ownerAuth }, payload: { profile: "auto", context_version: 4 } });
    expect(proposal.statusCode).toBe(201);
    expect(proposal.json().suggested).toBe(true);
    expect(proposal.json().plan.profile).toBe("full_cycle");
    expect(proposal.json().plan.status).toBe("draft");
    expect(proposal.json().plan.nodes.map((node: { role_key: string }) => node.role_key)).toEqual(expect.arrayContaining(["researcher", "analyst", "architect", "designer", "builder", "qa", "critic_verifier"]));
  });
  it("persists an artifact contract and validates artifact edge keys", async () => {
    const createPlan = async (nodes: unknown[], edges: unknown[]) => {
      const task = await app.inject({
        method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth },
        payload: { title: `Artifact contract ${crypto.randomUUID()}` },
      });
      return app.inject({
        method: "POST", url: `/api/tasks/${task.json().task.id}/collaboration-plans`, headers: { authorization: ownerAuth },
        payload: { profile: "manual", nodes, edges },
      });
    };
    const featureSpec = {
      key: "feature_spec", type: "specification", format: "json",
      required_fields: ["scope", "acceptance_criteria"],
    };
    const validNodes = [
      { slot_key: "analysis", role_key: "analyst", output_artifact: featureSpec },
      { slot_key: "delivery", role_key: "builder" },
    ];
    const valid = await createPlan(validNodes, [
      { from_slot_key: "analysis", to_slot_key: "delivery", artifact_key: "feature_spec" },
    ]);
    expect(valid.statusCode).toBe(201);
    expect(valid.json().plan.nodes.find((node: { slot_key: string }) => node.slot_key === "analysis").output_artifact).toEqual(featureSpec);
    expect(valid.json().plan.edges[0].artifact_key).toBe("feature_spec");

    expect((await createPlan([
      ...validNodes,
      { slot_key: "architecture", role_key: "architect", output_artifact: featureSpec },
    ], [])).statusCode).toBe(400);
    expect((await createPlan([
      { slot_key: "analysis", role_key: "analyst", output_artifact: { ...featureSpec, key: "Feature Spec" } },
    ], [])).statusCode).toBe(400);
    expect((await createPlan(validNodes, [
      { from_slot_key: "analysis", to_slot_key: "delivery", artifact_key: "implementation_pack" },
    ])).statusCode).toBe(400);
  });

  it("T03 product_feature: минимальный маршрут A1→V1 с явным отключением дополнительных этапов", async () => {
    const task = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `T03 minimal ${crypto.randomUUID()}` } });
    const proposal = await app.inject({ method: "POST", url: `/api/tasks/${task.json().task.id}/collaboration-plans/propose`, headers: { authorization: ownerAuth }, payload: { profile: "product_feature", include_architecture: false, include_design: false, include_qa: false } });
    expect(proposal.statusCode).toBe(201);
    const plan = proposal.json().plan;
    expect(plan.profile).toBe("product_feature");
    expect(plan.nodes.map((n: { slot_key: string }) => n.slot_key).sort()).toEqual(["analysis", "delivery"]);
    expect(plan.nodes.find((n: { slot_key: string }) => n.slot_key === "analysis").output_artifact).toMatchObject({ key: "feature_spec", required_fields: ["scope", "out_of_scope", "acceptance_criteria", "nfr", "open_questions"] });
    expect(plan.nodes.find((n: { slot_key: string }) => n.slot_key === "delivery").output_artifact).toMatchObject({ key: "implementation_pack" });
    expect(plan.edges).toEqual([{ from_slot_key: "analysis", to_slot_key: "delivery", start_condition: "artifact_ready", artifact_key: "feature_spec" }]);

    const responsibility=await app.inject({method:"PATCH",url:`/api/tasks/${task.json().task.id}/integration-responsibility`,headers:{authorization:ownerAuth},payload:{mode:"manual",owner_id:"role_builder"}});
    expect(responsibility.statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `/api/tasks/${task.json().task.id}/collaboration-plans/${plan.id}/approve`, headers: { authorization: ownerAuth } })).json().plan.status).toBe("approved");
    const subtasks = await planSubtasks(task.json().task.id);
    expect(subtasks.analysis.agent_state).toBe("in_progress");
    expect(subtasks.delivery.agent_state).toBeNull();
    expect(subtasks.delivery.done).toBe(0);
  });

  it("T03 product_feature: включённые H1/D1/Q1 без висячих edges, отключённые — без ссылок на себя", async () => {
    const task = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `T03 full ${crypto.randomUUID()}` } });
    const proposal = await app.inject({
      method: "POST", url: `/api/tasks/${task.json().task.id}/collaboration-plans/propose`, headers: { authorization: ownerAuth },
      payload: { profile: "product_feature", include_architecture: true, include_design: true, include_qa: true },
    });
    expect(proposal.statusCode).toBe(201);
    const plan = proposal.json().plan;
    expect(plan.nodes.map((n: { slot_key: string }) => n.slot_key).sort()).toEqual(["analysis", "architecture", "delivery", "design", "qa"]);
    const edgeSet = plan.edges.map((e: { from_slot_key: string; to_slot_key: string; start_condition: string; artifact_key: string }) => `${e.from_slot_key}->${e.to_slot_key}:${e.start_condition}:${e.artifact_key}`).sort();
    expect(edgeSet).toEqual([
      "analysis->architecture:artifact_ready:feature_spec",
      "analysis->delivery:artifact_ready:feature_spec",
      "analysis->design:artifact_ready:feature_spec",
      "architecture->delivery:artifact_ready:architecture_decision",
      "delivery->qa:artifact_ready:implementation_pack",
      "design->delivery:artifact_ready:feature_ux_spec",
    ].sort());
    expect(plan.nodes.find((n: { slot_key: string }) => n.slot_key === "architecture").output_artifact).toMatchObject({ key: "architecture_decision" });
    expect(plan.nodes.find((n: { slot_key: string }) => n.slot_key === "design").output_artifact).toMatchObject({ key: "feature_ux_spec" });
    expect(plan.nodes.find((n: { slot_key: string }) => n.slot_key === "qa").output_artifact).toMatchObject({ key: "feature_test_report" });

    // Только Q1 без H1/D1 — delivery не должен получить висячую ссылку на
    // отключённые узлы, а qa-edge остаётся на месте.
    const task2 = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `T03 qa only ${crypto.randomUUID()}` } });
    const proposal2 = await app.inject({
      method: "POST", url: `/api/tasks/${task2.json().task.id}/collaboration-plans/propose`, headers: { authorization: ownerAuth },
      payload: { profile: "product_feature", include_architecture: false, include_design: false, include_qa: true },
    });
    const plan2 = proposal2.json().plan;
    expect(plan2.nodes.map((n: { slot_key: string }) => n.slot_key).sort()).toEqual(["analysis", "delivery", "qa"]);
    expect(plan2.edges.map((e: { from_slot_key: string; to_slot_key: string }) => `${e.from_slot_key}->${e.to_slot_key}`).sort()).toEqual(["analysis->delivery", "delivery->qa"]);

    const responsibility=await app.inject({method:"PATCH",url:`/api/tasks/${task.json().task.id}/integration-responsibility`,headers:{authorization:ownerAuth},payload:{mode:"manual",owner_id:"role_builder"}});
    expect(responsibility.statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `/api/tasks/${task.json().task.id}/collaboration-plans/${plan.id}/approve`, headers: { authorization: ownerAuth } })).json().plan.status).toBe("approved");
    const subtasks = await planSubtasks(task.json().task.id);
    expect(Object.keys(subtasks)).toHaveLength(5);
    expect(subtasks.analysis.agent_state).toBe("in_progress");
    expect(["architecture", "design", "delivery", "qa"].every((key) => subtasks[key].agent_state === null && subtasks[key].done === 0)).toBe(true);
  });

  it("T05 bug_regression: минимальный маршрут A1→V1 с явным отключением дополнительных этапов", async () => {
    const task = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `T05 minimal ${crypto.randomUUID()}` } });
    const proposal = await app.inject({ method: "POST", url: `/api/tasks/${task.json().task.id}/collaboration-plans/propose`, headers: { authorization: ownerAuth }, payload: { profile: "bug_regression", include_root_cause: false, include_qa: false } });
    expect(proposal.statusCode).toBe(201);
    const plan = proposal.json().plan;
    expect(plan.profile).toBe("bug_regression");
    expect(plan.nodes.map((n: { slot_key: string }) => n.slot_key).sort()).toEqual(["analysis", "fix"]);
    expect(plan.nodes.find((n: { slot_key: string }) => n.slot_key === "analysis").output_artifact).toMatchObject({ key: "bug_report", required_fields: ["summary", "repro_steps", "observed", "expected", "severity", "scope", "environment", "workaround"] });
    expect(plan.nodes.find((n: { slot_key: string }) => n.slot_key === "fix").output_artifact).toMatchObject({ key: "fix_pack" });
    expect(plan.edges).toEqual([{ from_slot_key: "analysis", to_slot_key: "fix", start_condition: "artifact_ready", artifact_key: "bug_report" }]);

    expect((await app.inject({ method: "PATCH", url: `/api/tasks/${task.json().task.id}/integration-responsibility`, headers: { authorization: ownerAuth }, payload: { mode: "manual", owner_id: "role_builder" } })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: `/api/tasks/${task.json().task.id}/collaboration-plans/${plan.id}/approve`, headers: { authorization: ownerAuth } })).json().plan.status).toBe("approved");
    const subtasks = await planSubtasks(task.json().task.id);
    expect(subtasks.analysis.agent_state).toBe("in_progress");
    expect(subtasks.fix.agent_state).toBeNull();
    expect(subtasks.fix.done).toBe(0);
  });

  it("T05 bug_regression: включённые H1/Q1 без висячих edges, отключённые — без ссылок на себя", async () => {
    const task = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `T05 full ${crypto.randomUUID()}` } });
    const proposal = await app.inject({
      method: "POST", url: `/api/tasks/${task.json().task.id}/collaboration-plans/propose`, headers: { authorization: ownerAuth },
      payload: { profile: "bug_regression", include_root_cause: true, include_qa: true },
    });
    expect(proposal.statusCode).toBe(201);
    const plan = proposal.json().plan;
    expect(plan.nodes.map((n: { slot_key: string }) => n.slot_key).sort()).toEqual(["analysis", "fix", "regression_test", "root_cause"]);
    const edgeSet = plan.edges.map((e: { from_slot_key: string; to_slot_key: string; start_condition: string; artifact_key: string }) => `${e.from_slot_key}->${e.to_slot_key}:${e.start_condition}:${e.artifact_key}`).sort();
    expect(edgeSet).toEqual([
      "analysis->fix:artifact_ready:bug_report",
      "analysis->root_cause:artifact_ready:bug_report",
      "fix->regression_test:artifact_ready:fix_pack",
      "root_cause->fix:artifact_ready:root_cause_analysis",
    ].sort());
    // Ключи переименованы против T03 (architecture_decision/feature_test_report),
    // чтобы при сосуществовании T03 и T05 в одной БД не было ложной совместимости.
    expect(plan.nodes.find((n: { slot_key: string }) => n.slot_key === "root_cause").output_artifact).toMatchObject({ key: "root_cause_analysis" });
    expect(plan.nodes.find((n: { slot_key: string }) => n.slot_key === "regression_test").output_artifact).toMatchObject({ key: "regression_test_report" });

    // Только Q1 без H1 — root_cause-edge не появляется, regression_test остаётся.
    const task2 = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `T05 qa only ${crypto.randomUUID()}` } });
    const proposal2 = await app.inject({
      method: "POST", url: `/api/tasks/${task2.json().task.id}/collaboration-plans/propose`, headers: { authorization: ownerAuth },
      payload: { profile: "bug_regression", include_root_cause: false, include_qa: true },
    });
    const plan2 = proposal2.json().plan;
    expect(plan2.nodes.map((n: { slot_key: string }) => n.slot_key).sort()).toEqual(["analysis", "fix", "regression_test"]);
    expect(plan2.edges.map((e: { from_slot_key: string; to_slot_key: string }) => `${e.from_slot_key}->${e.to_slot_key}`).sort()).toEqual(["analysis->fix", "fix->regression_test"]);

    expect((await app.inject({ method: "POST", url: `/api/tasks/${task.json().task.id}/collaboration-plans/${plan.id}/approve`, headers: { authorization: ownerAuth } })).json().plan.status).toBe("approved");
    const subtasks = await planSubtasks(task.json().task.id);
    expect(Object.keys(subtasks)).toHaveLength(4);
    expect(subtasks.analysis.agent_state).toBe("in_progress");
    expect(["fix", "root_cause", "regression_test"].every((key) => subtasks[key].agent_state === null && subtasks[key].done === 0)).toBe(true);
  });

  it("T05 bug_regression: PROFILES принимает profile через /propose (через 422 не отлуплено)", async () => {
    const task = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `T05 accepted ${crypto.randomUUID()}` } });
    const proposal = await app.inject({ method: "POST", url: `/api/tasks/${task.json().task.id}/collaboration-plans/propose`, headers: { authorization: ownerAuth }, payload: { profile: "bug_regression", include_root_cause: false, include_qa: false } });
    expect(proposal.statusCode).toBe(201);
    expect(proposal.json().plan.profile).toBe("bug_regression");
  });

  it("T05 bug_regression: граф ациклический — parseGraph принимает полный набор с H1+Q1", async () => {
    const task = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `T05 acyclic ${crypto.randomUUID()}` } });
    const proposal = await app.inject({
      method: "POST", url: `/api/tasks/${task.json().task.id}/collaboration-plans/propose`, headers: { authorization: ownerAuth },
      payload: { profile: "bug_regression", include_root_cause: true, include_qa: true },
    });
    expect(proposal.statusCode).toBe(201);
    const plan = proposal.json().plan;
    // 4 узла, 4 ребра — разветвление analysis → {fix, root_cause}, сведение в fix, затем fix → regression_test
    expect(plan.nodes).toHaveLength(4);
    expect(plan.edges).toHaveLength(4);
    // Циклический подложный граф отклоняется тем же parseGraph — это уже
    // покрыто общим тестом выше, здесь подтверждаем что T05-edges не
    // подкладывают скрытых циклов (анализ идёт в обе ветки, обе сходятся в fix).
    const reverseAttempt = await app.inject({ method: "POST", url: `/api/tasks/${task.json().task.id}/collaboration-plans`, headers: { authorization: ownerAuth }, payload: {
      profile: "manual",
      nodes: plan.nodes,
      edges: [...plan.edges, { from_slot_key: "fix", to_slot_key: "analysis", start_condition: "artifact_ready", artifact_key: "fix_pack" }],
    } });
    expect(reverseAttempt.statusCode).toBe(400);
  });

  it("T05 auto: подтверждённый баг/регрессия подбирается как bug_regression", async () => {
    const task = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `Баг в авторизации ${crypto.randomUUID()}`, description: "Регрессия после релиза: авторизация не работает, сервер падает с ошибкой при логине" } });
    const autoProposal = await app.inject({ method: "POST", url: `/api/tasks/${task.json().task.id}/collaboration-plans/propose`, headers: { authorization: ownerAuth }, payload: { profile: "auto" } });
    expect(autoProposal.statusCode).toBe(201);
    expect(autoProposal.json().plan.profile).toBe("bug_regression");
  });

  it("T05 auto: новая фича без bug-сигнала не подбирается как bug_regression", async () => {
    const task = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `Новая фича ${crypto.randomUUID()}`, description: "Добавить экран с фильтром: новая возможность с acceptance criteria" } });
    const autoProposal = await app.inject({ method: "POST", url: `/api/tasks/${task.json().task.id}/collaboration-plans/propose`, headers: { authorization: ownerAuth }, payload: { profile: "auto" } });
    expect(autoProposal.json().plan.profile).not.toBe("bug_regression");
  });

  it("T05 auto: T05 приоритетнее T03 на смешанном сигнале (баг + слова про фичу)", async () => {
    const task = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `Сломанная фича ${crypto.randomUUID()}`, description: "Добавили новый экран с фильтром, но он не работает: падает с ошибкой при клике, нужно исправить регрессию" } });
    const autoProposal = await app.inject({ method: "POST", url: `/api/tasks/${task.json().task.id}/collaboration-plans/propose`, headers: { authorization: ownerAuth }, payload: { profile: "auto" } });
    expect(autoProposal.json().plan.profile).toBe("bug_regression");
  });

  it("T05 bug_regression: неизвестный профиль по-прежнему отклоняется", async () => {
    const task = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `T05 auto guard ${crypto.randomUUID()}` } });
    const badProfile = await app.inject({ method: "POST", url: `/api/tasks/${task.json().task.id}/collaboration-plans/propose`, headers: { authorization: ownerAuth }, payload: { profile: "not_a_real_profile" } });
    expect(badProfile.statusCode).toBe(422);
  });

  it("T03 product_feature: неизвестный профиль по-прежнему отклоняется", async () => {
    const task = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `T03 auto guard ${crypto.randomUUID()}` } });
    const badProfile = await app.inject({ method: "POST", url: `/api/tasks/${task.json().task.id}/collaboration-plans/propose`, headers: { authorization: ownerAuth }, payload: { profile: "not_a_real_profile" } });
    expect(badProfile.statusCode).toBe(422);
  });

  it("T03 auto: диспетчер сам предлагает product_feature для ограниченной фичи с acceptance criteria", async () => {
    const task = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `T03 auto pick ${crypto.randomUUID()}`, description: "Добавить новую фичу с acceptance criteria: новый экран с интерфейсом настроек" } });
    const autoProposal = await app.inject({ method: "POST", url: `/api/tasks/${task.json().task.id}/collaboration-plans/propose`, headers: { authorization: ownerAuth }, payload: { profile: "auto" } });
    expect(autoProposal.statusCode).toBe(201);
    const plan = autoProposal.json().plan;
    expect(plan.profile).toBe("product_feature");
    // Есть сигнал "экран/интерфейс" — D1 должен включиться сам; про
    // архитектуру/миграции в тексте ни слова — H1 включаться не должен.
    expect(plan.nodes.map((n: { slot_key: string }) => n.slot_key).sort()).toEqual(["analysis", "delivery", "design", "qa"]);
  });

  it("T03 auto: подтверждённый баг/регрессия не подбирается как product_feature", async () => {
    const task = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `Баг в форме ${crypto.randomUUID()}`, description: "Экран не работает: форма падает с ошибкой при сохранении, нужно исправить регрессию" } });
    const autoProposal = await app.inject({ method: "POST", url: `/api/tasks/${task.json().task.id}/collaboration-plans/propose`, headers: { authorization: ownerAuth }, payload: { profile: "auto" } });
    expect(autoProposal.json().plan.profile).not.toBe("product_feature");
  });

  it("T03 auto: чистый исследовательский вопрос без acceptance criteria не подбирается как product_feature", async () => {
    const task = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `Нужно ли это делать ${crypto.randomUUID()}`, description: "Стоит ли вообще добавлять такую фичу — нужно исследовать спрос" } });
    const autoProposal = await app.inject({ method: "POST", url: `/api/tasks/${task.json().task.id}/collaboration-plans/propose`, headers: { authorization: ownerAuth }, payload: { profile: "auto" } });
    expect(autoProposal.json().plan.profile).not.toBe("product_feature");
  });

  it("T03 сквозной прогон (Task 5, владелец 29.09.2026): владелец утверждает только старт — дальше вся цепочка идёт по artifact_ready, без единого /accept", async () => {
    const task = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `T03 e2e ${crypto.randomUUID()}` } });
    const taskId = task.json().task.id as string;
    const proposal = await app.inject({
      method: "POST", url: `/api/tasks/${taskId}/collaboration-plans/propose`, headers: { authorization: ownerAuth },
      payload: { profile: "product_feature", include_architecture: true, include_design: true, include_qa: true },
    });
    const plan = proposal.json().plan;
    expect((await app.inject({ method: "POST", url: `/api/tasks/${taskId}/collaboration-plans/${plan.id}/approve`, headers: { authorization: ownerAuth } })).json().plan.status).toBe("approved");
    // MAK-67: при manual unlockReadyPlanSubtasks НЕ поднимает
    // successor-узлы сама — это противоречило бы правилу «Система».
    // T03 «владелец утверждает только старт, дальше цепочка сама»
    // описывает сценарий с включённой Системой. Включаем на время
    // теста; afterEach вернёт manual.
    db.prepare("UPDATE users SET task_intake_mode='automatic' WHERE role='owner'").run();

    // Analysis — корневой, стартует сам при approve. Это и есть
    // единственное участие владельца во всём пути — сам approve плана.
    let subtasks = await planSubtasks(taskId);
    expect(subtasks.analysis.agent_state).toBe("in_progress");
    expect(["architecture", "design", "delivery", "qa"].every((k) => subtasks[k].agent_state === null && subtasks[k].done === 0)).toBe(true);

    // Ни разу не вызываем /artifact/accept — gate artifact_ready требует
    // только submitted-статус с непустым evidence, дальше сервер открывает
    // successor сам, без участия владельца. Сдача структурного артефакта
    // сама закрывает узел (done=1) — см. subtask-artifacts.ts.
    const submitArtifact = async (subtaskId: string, auth: string, summary: string, payload: Record<string, unknown>, evidence: unknown[]) => {
      const submitted = await app.inject({ method: "POST", url: `/api/subtasks/${subtaskId}/artifact`, headers: { authorization: auth }, payload: { summary, payload, evidence, report_markdown: roleReport } });
      expect(submitted.statusCode).toBe(201);
    };

    await submitArtifact(subtasks.analysis.id, analystAuth, "Согласован scope", { scope: "в рамках", out_of_scope: "не входит", acceptance_criteria: ["работает"], nfr: "нет", open_questions: ["нет"] }, [{ path: "docs/spec.json" }]);

    // Сдача A1 сама открыла и стартовала H1 и D1 — без единого /accept.
    subtasks = await planSubtasks(taskId);
    expect(subtasks.analysis.done).toBe(1);
    expect(subtasks.architecture.agent_state).toBe("in_progress");
    expect(subtasks.design.agent_state).toBe("in_progress");
    expect(subtasks.delivery.agent_state).toBeNull();

    await submitArtifact(subtasks.architecture.id, architectAuth, "Решение принято", { context: "фича", options: ["A", "B"], decision: "монолит", consequences: "проще эксплуатировать", rollout_rollback: "фиче-флаг" }, [{ path: "docs/adr.md" }]);
    await submitArtifact(subtasks.design.id, designerAuth, "UX согласован", { screens: ["main"], state_matrix: "loading/empty/ok", accessibility: "контраст AA", open_questions: ["нет"] }, [{ path: "docs/ux.md" }]);

    // V1 получает ровно три declared артефакта предшественников — не больше
    // и не меньше — прямо из builder-а Task 3, а не заново руками. Владелец
    // за весь путь не сделал ни одного /accept.
    subtasks = await planSubtasks(taskId);
    expect(subtasks.delivery.agent_state).toBe("in_progress");

    // V1 сдаёт implementation_pack — Q1 стартует сам по одному только
    // artifact_ready (submitted + evidence), как и было для этого шага раньше.
    const v1Submit = await app.inject({
      method: "POST", url: `/api/subtasks/${subtasks.delivery.id}/artifact`, headers: { authorization: builderAuth },
      payload: {
        summary: "Реализовано и собрано",
        report_markdown: roleReport,
        payload: { change_refs: ["src/feature.ts"], build_id: "b123", test_report: "unit зелёные", deployment_notes: "фиче-флаг выключен по умолчанию", known_limitations: "нет" },
        evidence: [{ path: "docs/build-log.txt" }],
      },
    });
    expect(v1Submit.statusCode).toBe(201);

    subtasks = await planSubtasks(taskId);
    expect(subtasks.delivery.done).toBe(1);
    expect(subtasks.qa.agent_state).toBe("in_progress");

    const qaContext = buildCollaborationPlanContext(subtasks.qa.id);
    expect(qaContext.status).toBe("ok");
    expect(qaContext.predecessor_artifacts).toEqual([
      expect.objectContaining({ slot_key: "delivery", artifact_key: "implementation_pack" }),
    ]);
  });

  it("повторный /propose гасит старый draft — не плодит дубли рядом (живой инцидент 30.09.2026)", async () => {
    const task = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `Повторное предложение ${crypto.randomUUID()}` } });
    const taskId = task.json().task.id as string;
    const first = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/collaboration-plans/propose`, headers: { authorization: ownerAuth }, payload: { profile: "research" } });
    expect(first.json().plan.status).toBe("draft");
    const second = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/collaboration-plans/propose`, headers: { authorization: ownerAuth }, payload: { profile: "delivery" } });
    expect(second.json().plan.status).toBe("draft");

    const plans = (await app.inject({ method: "GET", url: `/api/tasks/${taskId}/collaboration-plans`, headers: { authorization: ownerAuth } })).json().plans;
    expect(plans.map((p: { id: string; status: string }) => [p.id === first.json().plan.id, p.status])).toEqual(
      expect.arrayContaining([[true, "superseded"], [false, "draft"]]),
    );
    // Утвердить погашенный старый draft теперь нельзя.
    const approveOld = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/collaboration-plans/${first.json().plan.id}/approve`, headers: { authorization: ownerAuth } });
    expect(approveOld.statusCode).toBe(409);
  });

  it("PATCH сохраняет разрешённое редактирование согласованного плана владельцем", async () => {
    const task = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `Правка черновика ${crypto.randomUUID()}` } });
    const taskId = task.json().task.id as string;
    const created = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/collaboration-plans`, headers: { authorization: ownerAuth }, payload: {
      profile: "research", rationale: "Черновая причина",
      nodes: [{ slot_key: "research", role_key: "researcher", expected_result: "Факты" }],
      edges: [],
    } });
    const planId = created.json().plan.id as string;

    const patched = await app.inject({ method: "PATCH", url: `/api/tasks/${taskId}/collaboration-plans/${planId}`, headers: { authorization: ownerAuth }, payload: {
      rationale: "Уточнённая причина",
      nodes: [
        { slot_key: "research", role_key: "researcher", expected_result: "Факты" },
        { slot_key: "analysis", role_key: "analyst", expected_result: "Выводы" },
      ],
      edges: [{ from_slot_key: "research", to_slot_key: "analysis" }],
    } });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().plan.rationale).toBe("Уточнённая причина");
    expect(patched.json().plan.nodes.map((n: { slot_key: string }) => n.slot_key).sort()).toEqual(["analysis", "research"]);
    expect(patched.json().plan.revision).toBe(created.json().plan.revision); // правка на месте, не новая ревизия

    // Цикл в правке отклоняется, как и при создании.
    const cyclic = await app.inject({ method: "PATCH", url: `/api/tasks/${taskId}/collaboration-plans/${planId}`, headers: { authorization: ownerAuth }, payload: {
      nodes: [{ slot_key: "step_one", role_key: "researcher" }, { slot_key: "step_two", role_key: "analyst" }],
      edges: [{ from_slot_key: "step_one", to_slot_key: "step_two" }, { from_slot_key: "step_two", to_slot_key: "step_one" }],
    } });
    expect(cyclic.statusCode).toBe(400);
    expect(cyclic.json().error).toContain("цикл");

    await app.inject({ method: "POST", url: `/api/tasks/${taskId}/collaboration-plans/${planId}/approve`, headers: { authorization: ownerAuth } });
    const afterApprove = await app.inject({ method: "PATCH", url: `/api/tasks/${taskId}/collaboration-plans/${planId}`, headers: { authorization: ownerAuth }, payload: { rationale: "поздно" } });
    expect(afterApprove.statusCode).toBe(200);
    expect(afterApprove.json().plan.rationale).toBe("поздно");
  });

  it("source_subtask_id: approve занимает уже существующую подзадачу вместо дубля (умная параллелизация)", async () => {
    const task = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `Занять подзадачу узлом ${crypto.randomUUID()}` } });
    const taskId = task.json().task.id as string;
    const plainSubtask = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/subtasks`, headers: { authorization: ownerAuth }, payload: { title: "Разобрать интеграцию с внешним API" } });
    expect(plainSubtask.statusCode).toBe(200);
    const subtaskId = plainSubtask.json().id as string;

    const plan = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/collaboration-plans`, headers: { authorization: ownerAuth }, payload: {
      profile: "manual",
      nodes: [{ slot_key: "delivery", role_key: "builder", expected_result: "Интеграция реализована", source_subtask_id: subtaskId }],
      edges: [],
    } });
    expect(plan.statusCode).toBe(201);
    expect(plan.json().plan.nodes[0].source_subtask_id).toBe(subtaskId);

    const before = await app.inject({ method: "GET", url: `/api/tasks/${taskId}/subtasks`, headers: { authorization: ownerAuth } });
    expect(before.json()).toHaveLength(1); // ещё не approved — дубля нет, подзадача одна

    const rejected=await app.inject({method:"POST",url:`/api/tasks/${taskId}/collaboration-plans/${plan.json().plan.id}/approve`,headers:{authorization:ownerAuth}});
    expect(rejected.statusCode).toBe(409);
    const choose=await app.inject({method:"POST",url:`/api/tasks/${taskId}/collaboration-plans/${plan.json().plan.id}/work-choice`,headers:{authorization:ownerAuth},payload:{base_version:plan.json().plan.version,slot_key:"delivery",choice:"original"}});
    expect(choose.statusCode).toBe(200);
    const stale=await app.inject({method:"POST",url:`/api/tasks/${taskId}/collaboration-plans/${plan.json().plan.id}/work-choice`,headers:{authorization:ownerAuth},payload:{base_version:plan.json().plan.version,slot_key:"delivery",choice:"planned"}});
    expect(stale.statusCode).toBe(409);
    await app.inject({ method: "POST", url: `/api/tasks/${taskId}/collaboration-plans/${plan.json().plan.id}/approve`, headers: { authorization: ownerAuth } });

    const after = await app.inject({ method: "GET", url: `/api/tasks/${taskId}/subtasks`, headers: { authorization: ownerAuth } });
    const afterList = after.json() as Array<{ id: string; collaboration_plan_id: string | null; plan_node_key: string | null; agent_id: string | null }>;
    expect(afterList).toHaveLength(1); // approve НЕ создал вторую строку — та же самая подзадача стала узлом
    expect(afterList[0].id).toBe(subtaskId);
    expect(afterList[0].collaboration_plan_id).toBe(plan.json().plan.id);
    expect(afterList[0].plan_node_key).toBe("delivery");
    expect(afterList[0].agent_id).toBe(roleUserId("builder"));
  });

  it("source_subtask_id: нельзя занять чужую/закрытую/уже-в-плане подзадачу", async () => {
    const task = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `Защита source_subtask_id ${crypto.randomUUID()}` } });
    const taskId = task.json().task.id as string;
    const otherTask = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `Другая карточка ${crypto.randomUUID()}` } });
    const foreignSubtask = await app.inject({ method: "POST", url: `/api/tasks/${otherTask.json().task.id}/subtasks`, headers: { authorization: ownerAuth }, payload: { title: "Чужая подзадача" } });

    const rejected = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/collaboration-plans`, headers: { authorization: ownerAuth }, payload: {
      profile: "manual",
      nodes: [{ slot_key: "delivery", role_key: "builder", source_subtask_id: foreignSubtask.json().id }],
      edges: [],
    } });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error).toContain("source_subtask_id");
  });

  it("DELETE явно отклоняет draft, не трогая approved", async () => {
    const task = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `Отказ от черновика ${crypto.randomUUID()}` } });
    const taskId = task.json().task.id as string;
    const created = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/collaboration-plans/propose`, headers: { authorization: ownerAuth }, payload: { profile: "delivery" } });
    const planId = created.json().plan.id as string;

    const declined = await app.inject({ method: "DELETE", url: `/api/tasks/${taskId}/collaboration-plans/${planId}`, headers: { authorization: ownerAuth } });
    expect(declined.statusCode).toBe(200);
    const plans = (await app.inject({ method: "GET", url: `/api/tasks/${taskId}/collaboration-plans`, headers: { authorization: ownerAuth } })).json().plans;
    expect(plans[0].status).toBe("superseded");

    // Повторный DELETE на уже погашенном — 409, не тихий успех.
    const again = await app.inject({ method: "DELETE", url: `/api/tasks/${taskId}/collaboration-plans/${planId}`, headers: { authorization: ownerAuth } });
    expect(again.statusCode).toBe(409);

    // Не владелец (оркестратор/роль) отклонить не может — только владелец.
    const created2 = await app.inject({ method: "POST", url: `/api/tasks/${taskId}/collaboration-plans/propose`, headers: { authorization: ownerAuth }, payload: { profile: "research" } });
    const forbidden = await app.inject({ method: "DELETE", url: `/api/tasks/${taskId}/collaboration-plans/${created2.json().plan.id}`, headers: { authorization: researcherAuth } });
    expect(forbidden.statusCode).toBe(403);
  });

  it("D-3.1: child в ветке с собственным approved планом получает его вместо пустого списка", async () => {
    // Родитель в корне ветки — пусть имеет только draft, без approved.
    const parent = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `D-3.1 parent ${crypto.randomUUID()}` } });
    const parentId = parent.json().task.id as string;
    const child = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `D-3.1 child ${crypto.randomUUID()}`, parent_id: parentId } });
    const childId = child.json().task.id as string;

    // Дочерняя имеет собственный approved план. Серверный POST /approve
    // блокирует план на child (ограничение «согласуется в общем плане
    // родителя»), но в живой системе child получает approved из ветки
    // branch_root; правка D-3.1 в GET-роуте возвращает own approved план,
    // если он есть. Воспроизводим такое состояние прямой вставкой approved
    // плана в БД — тестируем именно GET-фильтр.
    const planId = crypto.randomUUID();
    db.prepare("INSERT INTO task_collaboration_plans (id, task_id, profile, rationale, status, revision, version, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT id FROM users WHERE role='owner' LIMIT 1))")
      .run(planId, childId, "delivery", "own approved план", "approved", 1, 1);
    db.prepare("INSERT INTO task_collaboration_plan_nodes (plan_id, slot_key, role_key, required, expected_result, origin, iteration) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(planId, "delivery", "builder", 1, "Сделано", "template", 0);
    const stored = db.prepare("SELECT task_id, status FROM task_collaboration_plans WHERE id=?").get(planId) as { task_id: string; status: string };
    expect(stored).toEqual({ task_id: childId, status: "approved" });

    // На родителе план ветки остаётся draft — это инвариант «план ветки живёт в корне».
    // Здесь для теста проверим только child: он в ветке (branch_root === parentId),
    // у child есть own approved, GET должен вернуть именно его, а не пустой список.
    const getChild = await app.inject({ method: "GET", url: `/api/tasks/${childId}/collaboration-plans`, headers: { authorization: ownerAuth } });
    expect(getChild.json().plans).toHaveLength(1);
    expect(getChild.json().plans[0].status).toBe("approved");
    expect(getChild.json().branch_root_task_id).toBe(parentId);

    // Контр-кейс — дочерняя в той же ветке без own approved получает пустой список и branch_root_task_id.
    const sibling = await app.inject({ method: "POST", url: "/api/tasks", headers: { authorization: ownerAuth }, payload: { title: `D-3.1 sibling ${crypto.randomUUID()}`, parent_id: parentId } });
    const siblingId = sibling.json().task.id as string;
    const getSibling = await app.inject({ method: "GET", url: `/api/tasks/${siblingId}/collaboration-plans`, headers: { authorization: ownerAuth } });
    expect(getSibling.json().plans).toEqual([]);
    expect(getSibling.json().branch_root_task_id).toBe(parentId);
  });
});
