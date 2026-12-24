import { legacyTaskWorkEnabled, legacyTaskMessage } from "../lib/legacyTaskPolicy.js";
// ARCHIVED (MAK-410, этап 3): legacy планово-ролевой контур. Новые запуски идут через фабрику
// (lib/factoryStore.ts, runtime/factoryRunner.ts, runtime/factoryEntry.ts). Файл удаляется после
// переключения клиентов; см. docs/2026-12-16-factory-legacy-archive.md.
import { cancelSubtaskAttempt } from "./control.js";
import { TEMPLATE_PROFILES, additionalTemplate, templateInstructions } from "../lib/collaborationTemplates.js";
import { SCHEDULER_USER_ID } from "../serviceUser.js";
import { submissionReceipt } from "../lib/submissionReceipt.js";
import { roleResultDocument } from "../lib/roleResultReport.js";
import { normalizePlanStartCondition } from "../runtime/planArtifactGate.js";
import { workChoices, validateWorkChoices, materializeWorkChoices } from "../lib/planWorkSelection.js";
import { parseFulfills, parseFulfillsInput, missionAssertions, missionLog, replaceMissionAssertions, assertionCoverage, validateAssertionCoverage, validateAssertionCoverageForApproval, withAssertionInstruction, missionOutcome, missionEvents, appendMissionEvent } from "../lib/missionContract.js";
import { missionSkills, registerMissionSkill, releaseMissionSkill } from "../lib/missionSkills.js";
import { settlePreparationOnApproval } from "../lib/preparationGate.js";
import { ownerIntakeMode, type IntakeMode } from "../lib/ownerIntakeMode.js";
import { ensureCardResponsible } from "../runtime/branchPlan.js";
import { beforeSlots, setNodePhase, markBranchPrep, BranchPhaseError, BRANCH_PREP_SLOT, BRANCH_PREP_RESULT, type BranchPhase } from "../runtime/branchPhase.js";
import {branchAssignmentRole} from "../runtime/branchPlan.js";
import { branchRoot,branchCards,branchPresentation,approveBranch,editBranchDraft } from "../runtime/branchPlan.js";
import { unmetDependencyIds } from "../enricher.js";
import { taskExecutionState } from "../runtime/taskExecutionState.js";
import type { FastifyInstance } from "fastify";
import crypto from "node:crypto";
import { authOrApiToken } from "../auth.js";
import { getTaskForRead, getTaskForWrite, isOrchestrator, isOwner } from "../access.js";
import db from "../db.js";
import { logEvent } from "../agentState.js";
import { ROLE_NAMES, roleUserId } from "../roleRouting.js";
import { canPlanSubtaskBecomeReady, startPlanSubtaskRun, unlockReadyPlanSubtasks, waitingForPredecessors } from "../runtime/planSubtaskAdmission.js";
import { logStepOutcome } from "../runtime/stepOutcome.js";
import {
  applyPlanOps,
  decidePlanProposal,
  pendingPlanProposals,
  planHistory,
  PlanOpError,
  type PlanOp,
} from "../runtime/planMutations.js";
import { suggestFanoutFromSubtasks } from "../runtime/subtaskRoleFanout.js";
import { pickPlanProfileByJev, type JevPlanProfilePick } from "../lib/planProfileJev.js";

import { ORCHESTRATE_SLOT, ORCHESTRATE_ASSEMBLE_SLOT } from "../runtime/orchestratedPlan.js";
import { bindManualSubtasks } from "../lib/planManualSubtasks.js";
const PROFILES = new Set<string>([...TEMPLATE_PROFILES, "manual"]);
const CONDITIONS = new Set(["submitted", "accepted", "artifact_ready"]);
const SLOT_KEY = /^[a-z][a-z0-9_]{1,63}$/;

type Plan = {
  id: string;
  task_id: string;
  revision: number;
  status: "draft" | "approved" | "superseded";
  profile: string;
  rationale: string;
  context_version: number | null;
  created_by: string;
  approved_by: string | null;
  approved_at: string | null;
  created_at: string;
  version?: number;
  paused_at?: string | null;
};

type ArtifactContract = { key: string; type: string; format: "json"; required_fields: string[] };
type NodeInput = { instructions?: unknown; slot_key?: unknown; role_key?: unknown; required?: unknown; expected_result?: unknown; output_artifact?: unknown; source_subtask_id?: unknown; fulfills?: unknown };
type EdgeInput = { from_slot_key?: unknown; to_slot_key?: unknown; start_condition?: unknown; artifact_key?: unknown };
type Node = { instructions?: string | null; slot_key: string; role_key: string; required: boolean; expected_result: string; output_artifact: ArtifactContract | null; source_subtask_id: string | null; fulfills?: string[] };
type Edge = { from_slot_key: string; to_slot_key: string; start_condition: string; artifact_key: string | null };

function mayManage(userId: string): boolean {
  return isOwner(userId) || isOrchestrator(userId);
}

type NodeExtra = {
  instructions: string | null;
  origin: string;
  added_by: string | null;
  added_reason: string | null;
  iteration: number;
  rework_of_key: string | null;
  skipped_at: string | null;
  skip_reason: string | null;
};

function presentSingle(plan: Plan) {
  const nodes = db.prepare(`SELECT slot_key, role_key, required, expected_result, output_artifact_json, source_subtask_id,
                                   instructions, origin, added_by, added_reason, iteration, rework_of_key, skipped_at, skip_reason, fulfills_json
                              FROM task_collaboration_plan_nodes WHERE plan_id = ? ORDER BY rowid`)
    .all(plan.id) as Array<Omit<Node, "required" | "output_artifact"> & NodeExtra & { required: number; output_artifact_json: string | null; fulfills_json: string | null }>;
  const edges = db.prepare("SELECT from_slot_key, to_slot_key, start_condition, artifact_key FROM task_collaboration_plan_edges WHERE plan_id = ? ORDER BY from_slot_key, to_slot_key")
    .all(plan.id) as Edge[];
  return {
    ...plan,
    nodes: nodes.map((node) => ({
      slot_key: node.slot_key,
      submission_receipt: (() => {
        const step=db.prepare("SELECT id FROM subtasks WHERE collaboration_plan_id=? AND plan_node_key=?").get(plan.id,node.slot_key) as {id:string}|undefined;
        return step ? submissionReceipt(step.id) : null;
      })(),
      result_document: (() => {
        const step = db.prepare("SELECT id FROM subtasks WHERE collaboration_plan_id=? AND plan_node_key=?").get(plan.id,node.slot_key) as {id:string}|undefined;
        return step ? roleResultDocument(step.id) : null;
      })(),
      execution_state: (()=>{const step=db.prepare("SELECT * FROM subtasks WHERE collaboration_plan_id=? AND plan_node_key=?").get(plan.id,node.slot_key) as any;
        if(!step) return 'waiting';
        if(step.done) return step.result?.startsWith('changes_requested:')?'returned':'accepted';
        if(step.agent_state==='in_progress') return 'active';
        if(step.agent_state==='blocked') return 'blocked';
        return canPlanSubtaskBecomeReady(step)?'ready':'waiting';})(),
      waiting_for: (()=>{const step=db.prepare("SELECT * FROM subtasks WHERE collaboration_plan_id=? AND plan_node_key=?").get(plan.id,node.slot_key) as any;
        return step && !step.done && !step.agent_state ? waitingForPredecessors(step) : [];})(),
      role_key: node.role_key,
      required: node.required === 1,
      expected_result: node.expected_result,
      output_artifact: node.output_artifact_json === null ? null : JSON.parse(node.output_artifact_json) as ArtifactContract,
      source_subtask_id: node.source_subtask_id ?? null,
      ...(()=>{const c=workChoices(plan.id).find(n=>n.slot_key===node.slot_key);return {work_choice:c?.work_choice??null,original_title:c?.original_title??null,planned_work:c?.planned_work??node.expected_result,requires_choice:c?.requires_choice??false};})(),
      // Живой план (01.10.2026): задание, кто и зачем добавил шаг, круг
      // доработки, пропуск с причиной.
      instructions: node.instructions ?? null,
      origin: node.origin ?? "template",
      added_by: node.added_by ?? null,
      added_reason: node.added_reason ?? null,
      iteration: node.iteration ?? 0,
      rework_of_key: node.rework_of_key ?? null,
      skipped_at: node.skipped_at ?? null,
      skip_reason: node.skip_reason ?? null,
      // Контракт ассерций (01.11.2026): какие ассерции закрывает этот шаг.
      fulfills: parseFulfills(node.fulfills_json),
    })),
    edges,
    version: plan.version ?? 1,
    paused_at: plan.paused_at ?? null,
    pending_proposals: plan.status === "superseded" ? [] : pendingPlanProposals(plan.id),
  };
}

function present(plan:Plan):ReturnType<typeof presentSingle> { return finalizePresentation(plan, branchPresentation(plan,presentSingle(plan),presentSingle)); }

/**
 * Последний проход по ответу (владелец 12.10.2026): состояние узла считает
 * только сервер, клиент его показывает. Раньше «на проверке» и «готов к
 * старту» клиент досчитывал сам, и один шаг назывался по-разному в общем
 * графе ветки и в графе одной карточки. Здесь же — группа шага родителя
 * (до/после дочерних) и номер порядка: одинаковый номер — идут параллельно,
 * следующий — ждёт предыдущий.
 */
function finalizePresentation(plan: Plan, view: any): any {
  const before = beforeSlots(plan.id);
  const stepOf = db.prepare("SELECT * FROM subtasks WHERE collaboration_plan_id = ? AND plan_node_key = ?");
  const planStatus = new Map<string, string>([[plan.id, plan.status]]);
  const statusOf = (id: string) => {
    if (!planStatus.has(id)) planStatus.set(id, (db.prepare("SELECT status FROM task_collaboration_plans WHERE id = ?").get(id) as { status: string } | undefined)?.status ?? "");
    return planStatus.get(id)!;
  };
  const nodes = (view.nodes as any[]).map((n) => {
    const planId = n.source_plan_id ?? plan.id;
    const slot = n.source_slot_key ?? n.slot_key;
    const step = stepOf.get(planId, slot) as any;
    let state = "waiting";
    if (n.skipped_at) state = "skipped";
    else if (step?.done) state = String(step.result ?? "").startsWith("changes_requested:") ? "returned" : "accepted";
    else if (step?.agent_state === "in_progress") state = "active";
    else if (step?.agent_state === "blocked") state = "blocked";
    else if (step?.agent_state === "review") state = "review";
    else if (step && statusOf(planId) === "approved" && canPlanSubtaskBecomeReady(step)) state = "ready";
    const isRootCard = !n.task_id || n.task_id === plan.task_id;
    return { ...n, execution_state: state, branch_phase: isRootCard && before.has(slot) ? "before" : "after" };
  });

  // Номер порядка — уровень в графе по прямым связям; возвраты на доработку
  // (связь в шаг более ранней попытки) порядок не задают.
  const iteration = new Map(nodes.map((n) => [n.slot_key, n.iteration ?? 0]));
  const cardOf = new Map(nodes.map((n) => [n.slot_key, n.task_id ?? plan.task_id]));
  const incoming = new Map<string, string[]>();
  for (const e of view.edges as any[]) {
    // Возврат — только внутри одной карточки. Связь из шага-доработки дочерней
    // в шаг родителя — обычный порядок «дочерняя → итог», а не возврат.
    if (cardOf.get(e.to_slot_key) === cardOf.get(e.from_slot_key)
      && (iteration.get(e.to_slot_key) ?? 0) < (iteration.get(e.from_slot_key) ?? 0)) continue;
    incoming.set(e.to_slot_key, [...(incoming.get(e.to_slot_key) ?? []), e.from_slot_key]);
  }
  const memo = new Map<string, number>();
  const level = (slot: string, path: Set<string>): number => {
    if (memo.has(slot)) return memo.get(slot)!;
    if (path.has(slot)) return 1;
    const preds = incoming.get(slot) ?? [];
    const value = preds.length ? Math.max(...preds.map((p) => level(p, new Set([...path, slot])))) + 1 : 1;
    memo.set(slot, value);
    return value;
  };
  const ordered = nodes.map((n) => ({ ...n, order: level(n.slot_key, new Set()) }));

  const out: any = { ...view, nodes: ordered };
  if (Array.isArray(view.branch_team)) {
    const priority = ["blocked", "returned", "active", "review", "ready", "waiting", "accepted", "skipped"];
    out.branch_team = view.branch_team.map((member: any) => {
      const states = ordered.filter((n) => member.slot_keys.includes(n.slot_key)).map((n) => n.execution_state);
      return { ...member, execution_state: priority.find((s) => states.includes(s)) ?? "waiting" };
    });
  }
  if (Array.isArray(view.branch_cards)) {
    // «Ждёт №…» — зависимости между карточками ветки, номерами закладок.
    const number = new Map<string, number>(view.branch_cards.map((c: any) => [c.id, c.tab_number]));
    const deps = db.prepare("SELECT depends_on_task_id FROM task_dependencies WHERE task_id = ?");
    out.branch_cards = view.branch_cards.map((c: any) => ({
      ...c,
      waits_for_numbers: (deps.all(c.id) as Array<{ depends_on_task_id: string }>)
        .map((d) => number.get(d.depends_on_task_id))
        .filter((x): x is number => typeof x === "number")
        .sort((a, b) => a - b),
    }));
  }
  return out;
}

/** Ответ на ошибку правки плана — со статусом, который она несёт. */
function planOpFailure(reply: any, error: unknown) {
  if (error instanceof PlanOpError) return reply.code(error.status).send({ error: error.message });
  throw error;
}

/** После правки запущенного плана: открыть и запустить шаги, которые стали готовы. */
async function afterLiveChange(planId: string, taskId: string, actorId: string): Promise<void> {
  const plan = db.prepare("SELECT status FROM task_collaboration_plans WHERE id = ?").get(planId) as { status: string } | undefined;
  if (plan?.status !== "approved") return;
  try {
    await unlockReadyPlanSubtasks(planId, taskId, actorId);
  } catch (error) {
    logStepOutcome({ taskId, actorId, subtaskId: null, role: null, outcome: "failed", error: error instanceof Error ? error.message : String(error) });
  }
}

function parseArtifactContract(raw: unknown): ArtifactContract | null {
  if (raw === undefined) return null;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("output_artifact должен быть объектом");
  const contract = raw as Record<string, unknown>;
  const key = String(contract.key ?? "").trim();
  const type = String(contract.type ?? "").trim();
  const format = String(contract.format ?? "").trim();
  const requiredFields = contract.required_fields;
  if (!SLOT_KEY.test(key)) throw new Error("некорректный output_artifact key");
  if (!SLOT_KEY.test(type)) throw new Error("некорректный output_artifact type");
  if (format !== "json") throw new Error("output_artifact format должен быть json");
  if (!Array.isArray(requiredFields) || requiredFields.length === 0 || requiredFields.length > 32
    || requiredFields.some((field) => typeof field !== "string" || !SLOT_KEY.test(field))) {
    throw new Error("некорректный output_artifact required_fields");
  }
  return { key, type, format: "json", required_fields: requiredFields };
}

/** `taskId` — если передан, каждый `source_subtask_id` проверяется живой
 *  выборкой: подзадача этой же карточки, ещё не занята другим узлом
 *  (`collaboration_plan_id IS NULL`) и не закрыта. Без `taskId` (вызов не
 *  привязан к конкретной карточке) проверка синтаксическая — формат UUID. */
function parseGraph(body: { nodes?: unknown; edges?: unknown }, taskId?: string) {
  if (!Array.isArray(body.nodes) || body.nodes.length === 0 || body.nodes.length > 16) throw new Error("нужны от 1 до 16 nodes");
  if (body.edges !== undefined && !Array.isArray(body.edges)) throw new Error("edges должен быть массивом");
  if (Array.isArray(body.edges) && body.edges.length > 48) throw new Error("слишком много edges");

  const nodes = (body.nodes as NodeInput[]).map((raw) => ({
    instructions: raw.instructions === undefined ? undefined : raw.instructions === null ? null : String(raw.instructions),
    slot_key: String(raw.slot_key ?? "").trim(),
    role_key: String(raw.role_key ?? "").trim(),
    required: raw.required !== false,
    expected_result: String(raw.expected_result ?? "").trim(),
    output_artifact: parseArtifactContract(raw.output_artifact),
    source_subtask_id: raw.source_subtask_id === undefined || raw.source_subtask_id === null ? null : String(raw.source_subtask_id).trim(),
    // Контракт ассерций (01.11.2026): список id ассерций, которые закрывает
    // этот шаг. Разбираем строго — молча выкинутое значение превратилось бы в
    // дыру в покрытии, которую никто не увидел бы.
    fulfills: parseFulfillsInput(raw.fulfills),
  }));
  const keys = new Set<string>();
  const artifactKeys = new Set<string>();
  const sourceArtifacts = new Map<string, ArtifactContract>();
  const sourceSubtaskIds = new Set<string>();
  for (const node of nodes) {
    if ((node.instructions?.length ?? 0) > 4000) throw new Error("instructions длиннее 4000 символов");
    if (!SLOT_KEY.test(node.slot_key)) throw new Error("некорректный slot_key");
    if (!ROLE_NAMES.includes(node.role_key)) throw new Error("unknown role");
    if (node.expected_result.length > 1000) throw new Error("expected_result длиннее 1000 символов");
    if (keys.has(node.slot_key)) throw new Error("slot_key должен быть уникальным");
    if (node.output_artifact && artifactKeys.has(node.output_artifact.key)) throw new Error("output_artifact key должен быть уникальным");
    keys.add(node.slot_key);
    if (node.output_artifact) {
      artifactKeys.add(node.output_artifact.key);
      sourceArtifacts.set(node.slot_key, node.output_artifact);
    }
    if (node.source_subtask_id) {
      if (sourceSubtaskIds.has(node.source_subtask_id)) throw new Error("source_subtask_id должен быть уникальным среди узлов");
      sourceSubtaskIds.add(node.source_subtask_id);
      if (taskId) {
        const subtask = db.prepare("SELECT id FROM subtasks WHERE id = ? AND task_id = ? AND done = 0 AND collaboration_plan_id IS NULL").get(node.source_subtask_id, taskId);
        if (!subtask) throw new Error(`source_subtask_id ${node.source_subtask_id} — не найдена свободная открытая подзадача этой карточки`);
      }
    }
  }

  const edgeKeys = new Set<string>();
  const edges = ((body.edges ?? []) as EdgeInput[]).map((raw) => ({
    from_slot_key: String(raw.from_slot_key ?? "").trim(),
    to_slot_key: String(raw.to_slot_key ?? "").trim(),
    start_condition: normalizePlanStartCondition(String(raw.start_condition ?? "submitted").trim()),
    artifact_key: raw.artifact_key === undefined ? null : String(raw.artifact_key).trim(),
  }));
  for (const edge of edges) {
    if (!keys.has(edge.from_slot_key) || !keys.has(edge.to_slot_key) || edge.from_slot_key === edge.to_slot_key) throw new Error("edge должен связывать разные известные slots");
    if (!CONDITIONS.has(edge.start_condition)) throw new Error("unknown start_condition");
    const sourceArtifact = sourceArtifacts.get(edge.from_slot_key);
    if (sourceArtifact && edge.artifact_key !== sourceArtifact.key) throw new Error("edge artifact_key должен совпадать с output_artifact source node");
    if (!sourceArtifact && edge.artifact_key !== null) throw new Error("edge artifact_key требует output_artifact source node");
    const edgeKey = edge.from_slot_key + ":" + edge.to_slot_key;
    if (edgeKeys.has(edgeKey)) throw new Error("edge должен быть уникальным");
    edgeKeys.add(edgeKey);
  }

  const next = new Map<string, string[]>();
  for (const key of keys) next.set(key, []);
  for (const edge of edges) next.get(edge.from_slot_key)!.push(edge.to_slot_key);
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (key: string): boolean => {
    if (visiting.has(key)) return true;
    if (visited.has(key)) return false;
    visiting.add(key);
    if (next.get(key)!.some(visit)) return true;
    visiting.delete(key);
    visited.add(key);
    return false;
  };
  if ([...keys].some(visit)) throw new Error("граф collaboration plan содержит цикл");
  return { nodes, edges };
}

function planForTask(taskId: string, planId: string): Plan | undefined {
  return db.prepare("SELECT * FROM task_collaboration_plans WHERE id = ? AND task_id = ?").get(planId, taskId) as Plan | undefined;
}

/**
 * Режим приёма задач владельца — источник правды (users.task_intake_mode,
 * миграция 037). Реализация вынесена в `lib/ownerIntakeMode.ts` —
 * оттуда же импортируется runtime-слоем admission. Здесь
 * реэкспортируем для обратной совместимости.
 */
export { ownerIntakeMode };
export type { IntakeMode };

/**
 * Признак «этот запуск — системный допуск, а не явное действие владельца».
 * Используется MAK-67 правилом «Система»: при mode='manual' автоприём
 * возвращает refusal, а явный вызов владельца проходит. Тот же режим
 * источник — `users.task_intake_mode`; `opts.system===false` (явное
 * действие) читается вызывающим кодом и доходит до сюда как `system=false`.
 */
export type StartPlanOutcome =
  | { ok: true; planId: string; subtaskId: string; runId: string }
  | { ok: false; code: number; error: string };

/**
 * MAK-67: одна внутренняя функция «план из одного шага» — по задаче и
 * роли создаёт `single_executor`-план из одного узла, сразу утверждает его
 * и стартует узел. Заменяет девять разрозненных входов запуска (карта
 * вырезания — `docs/current/taskflow-flow.md`, раздел «Вырезание
 * одиночного запуска»). Правило «Система»: при `system=true` и
 * `task_intake_mode='manual'` возвращает 409 — автоматический допуск не
 * запускает работу без владельца; при `system=false` (явное действие
 * владельца) проходит независимо от режима.
 *
 * Не трогает готовые/утверждённые планы: при наличии у задачи активного
 * плана возвращает 409 — владелец сначала отклоняет старый или
 * переключает схему. Не запускает уже идущий узел: если у задачи
 * назначен исполнитель или узел в работе — отказ, чтобы не сорвать
 * чужую работу.
 */
export async function startSingleExecutorPlan(
  taskId: string,
  actorId: string,
  opts: { roleKey: string; expectedResult?: string; rationale?: string; system?: boolean },
): Promise<StartPlanOutcome> {
  const role = String(opts.roleKey ?? "").trim();
  // В ленту автозапуск пишется от «Системы», а не от владельца: раньше
  // владелец видел «Владелец запустил», хотя ничего не нажимал (20.10.2026).
  // Полномочия (created_by, approved_by) остаются за actorId.
  const eventActor = opts.system ? SCHEDULER_USER_ID : actorId;
  if (!ROLE_NAMES.includes(role)) {
    return { ok: false, code: 400, error: `неизвестная роль «${role}»` };
  }
  const task = db.prepare("SELECT id, status, assignee_id, agent_state FROM tasks WHERE id = ?").get(taskId) as
    | { id: string; status: string; assignee_id: string | null; agent_state: string | null }
    | undefined;
  if (!task) return { ok: false, code: 404, error: "Задача не найдена" };
  if (task.status !== "active") {
    return { ok: false, code: 409, error: "Запустить можно только активную задачу" };
  }
  if (task.assignee_id) {
    return { ok: false, code: 409, error: "У задачи уже есть исполнитель — гонка за запуск проиграна" };
  }
  if (task.agent_state) {
    return { ok: false, code: 409, error: "Задача уже в работе — гонка за запуск проиграна" };
  }
  const activePlan = db.prepare(
    "SELECT id, status FROM task_collaboration_plans WHERE task_id = ? AND status IN ('draft','approved') ORDER BY revision DESC LIMIT 1",
  ).get(taskId) as { id: string; status: string } | undefined;
  if (activePlan) {
    return { ok: false, code: 409, error: "У задачи уже есть план совместной работы; явный запуск требует смены схемы" };
  }

  // Правило «Система» (MAK-67): автодопуск (system=true) запускает только
  // при включённой Системе. Явное действие владельца (system=false) идёт
  // всегда — без него владелец не сможет запустить ничего при выключенной
  // Системе, что противоречит решению «явный запуск проходит» из приёмки.
  if (opts.system === true) {
    const mode = ownerIntakeMode();
    if (mode !== "automatic") {
      logEvent({ taskId, actorId: eventActor, kind: "single_executor_plan_admission_refused", field: "manual", toValue: role });
      return {
        ok: false,
        code: 409,
        error: "Система выключена: автоприём не запускает задачи без явного действия владельца",
      };
    }
  }

  const expected = (opts.expectedResult ?? "").trim() || "Выполненный результат задачи";
  const rationale = (opts.rationale ?? "single_executor: единый исполнитель через план").trim();
  const graph = {
    nodes: [{
      slot_key: "executor",
      role_key: role,
      required: true,
      expected_result: expected.slice(0, 1000),
      output_artifact: null,
      source_subtask_id: null,
    } as Node],
    edges: [] as Edge[],
  };
  const created = createDraftPlan(taskId, actorId, "single_executor", rationale.slice(0, 2000), null, graph);
  db.prepare("UPDATE task_collaboration_plan_nodes SET origin='single_executor' WHERE plan_id=?").run(created.id);
  logEvent({ taskId, actorId: eventActor, kind: "single_executor_plan_proposed", field: `revision:${created.revision}`, toValue: role });

  // Утверждение плана + материализация корневого узла. Тело утверждения —
  // то же, что и в /approve, без HTTP-слоя: наша функция — внутренний
  // эквивалент «Запустить исполнителя» через план.
  const rootSubtask: { id: string; slotKey: string } | null = (() => {
    try {
      return db.transaction(() => {
        const plan = db.prepare("SELECT id, status, version, task_id FROM task_collaboration_plans WHERE id = ?").get(created.id) as
          | { id: string; status: string; version: number; task_id: string }
          | undefined;
        if (!plan || plan.status !== "draft") throw new Error("план изменился — старт не удался");
        const existing = db.prepare("SELECT COUNT(*) AS n FROM subtasks WHERE collaboration_plan_id = ?").get(plan.id) as { n: number };
        if (existing.n !== 0) throw new Error("узлы этой revision уже materialized");
        const maxPos = (db.prepare("SELECT COALESCE(MAX(position), 0) AS m FROM subtasks WHERE task_id = ?").get(taskId) as { m: number }).m;
        const subtaskId = crypto.randomUUID();
        db.prepare("INSERT INTO subtasks (id, task_id, title, position, agent_id, collaboration_plan_id, plan_node_key) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(subtaskId, taskId, expected, maxPos + 1, roleUserId(role), plan.id, "executor");
        db.prepare("UPDATE task_collaboration_plans SET status='superseded' WHERE task_id = ? AND status = 'approved'").run(taskId);
        db.prepare("UPDATE task_collaboration_plans SET status='approved', approved_by=?, approved_at=datetime('now') WHERE id=?").run(actorId, plan.id);
              return { id: subtaskId, slotKey: "executor" };
      })();
    } catch (error) {
      logEvent({ taskId, actorId: eventActor, kind: "single_executor_plan_approve_failed", field: created.id, toValue: error instanceof Error ? error.message : String(error) });
      return null;
    }
  })();
  if (!rootSubtask) return { ok: false, code: 409, error: "Не удалось утвердить план из одного шага" };

  const started = await startPlanSubtaskRun(rootSubtask.id, eventActor);
  if (!started.ok) return { ok: false, code: 409, error: started.error };
  // MAK-68: раньше assignee_id и dispatched_role выставлял dispatchTaskToPi,
  // который при переходе на план из одного шага вырезан. Без них карточка
  // остаётся «ничьей»: hydrateTask не отдаёт роль (tasks.ts: role =
  // dispatched_role || owner_selected_role), а экран «чем роль занята»
  // (roles.ts: currentWorkOf) читает именно dispatched_role. Поэтому запуск
  // узла фиксирует исполнителя здесь — ровно то, что обещает комментарий в
  // dispatch.ts «сам выставит assignee_id при старте узла».
  db.prepare(
    `UPDATE tasks
        SET assignee_id = ?, dispatched_role = ?, dispatched_at = datetime('now'),
            dispatched_by = ?, updated_at = datetime('now')
      WHERE id = ? AND assignee_id IS NULL`,
  ).run(roleUserId(role), role, actorId, taskId);
  logEvent({ taskId, actorId: eventActor, kind: "single_executor_plan_started", field: created.id, toValue: role });
  return { ok: true, planId: created.id, subtaskId: rootSubtask.id, runId: started.runId };
}

/** Гасит любой висящий draft этой карточки перед тем, как завести новый —
 *  владелец 30.09.2026: одновременно годен только один черновик, иначе
 *  плодятся дубли ревизий, о которых никто не спрашивал (найдено живым
 *  инцидентом: повторный /propose оставлял старый draft висеть рядом,
 *  а не гасил его). */
function supersedePendingDrafts(taskId: string): void {
  db.prepare("UPDATE task_collaboration_plans SET status = 'superseded' WHERE task_id = ? AND status = 'draft'").run(taskId);
}

export function createDraftPlan(taskId: string, createdBy: string, profile: string, rationale: string, contextVersion: number | null, graph: { nodes: Node[]; edges: Edge[] }) {
  if (!legacyTaskWorkEnabled()) throw new Error(legacyTaskMessage);
  // Шаги черновика привязываются к ручным подзадачам, чтобы не плодить
  // дубли рядом с ними (владелец 19.10.2026). Служебные планы оркестратора
  // и сборки ветки — со своими узлами, их не трогаем.
  const service = graph.nodes.some((n) => [ORCHESTRATE_SLOT, ORCHESTRATE_ASSEMBLE_SLOT, BRANCH_PREP_SLOT, "summary"].includes(n.slot_key));
  if (!service) graph = bindManualSubtasks(taskId, graph);
  supersedePendingDrafts(taskId);
  const revision = ((db.prepare("SELECT MAX(revision) AS revision FROM task_collaboration_plans WHERE task_id = ?").get(taskId) as { revision: number | null }).revision ?? 0) + 1;
  const id = `tcp_${crypto.randomUUID()}`;
  db.transaction(() => {
    db.prepare(`INSERT INTO task_collaboration_plans (id, task_id, revision, profile, rationale, context_version, created_by)
                VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, taskId, revision, profile, rationale, contextVersion, createdBy);
    const card = db.prepare("SELECT title,description FROM tasks WHERE id=?").get(taskId) as {title:string;description:string|null};
    const insertNode = db.prepare("INSERT INTO task_collaboration_plan_nodes (id, plan_id, slot_key, role_key, required, expected_result, output_artifact_json, source_subtask_id, instructions, fulfills_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const node of graph.nodes) insertNode.run("tcpn_" + crypto.randomUUID(), id, node.slot_key, node.role_key, node.required ? 1 : 0, node.expected_result, node.output_artifact === null ? null : JSON.stringify(node.output_artifact), node.source_subtask_id ?? null,
      withAssertionInstruction(node.instructions ?? templateInstructions(profile,node,card.title+"\n"+(card.description??"")), node.fulfills ?? []), node.fulfills?.length ? JSON.stringify(node.fulfills) : null);
    markBranchPrep(id);
    const insertEdge = db.prepare("INSERT INTO task_collaboration_plan_edges (id, plan_id, from_slot_key, to_slot_key, start_condition, artifact_key) VALUES (?, ?, ?, ?, ?, ?)");
    for (const edge of graph.edges) insertEdge.run("tcpe_" + crypto.randomUUID(), id, edge.from_slot_key, edge.to_slot_key, normalizePlanStartCondition(edge.start_condition), edge.artifact_key);
  })();
  ensureCardResponsible(taskId,id);
  return { id, revision };
}

/**
 * T03 «Продуктовая фича» (docs/2026-09-29-collaboration-plan-templates,
 * HANDOFF-T03-CONTRACT.md): A1/V1 обязательны всегда, H1/D1/Q1 — только по
 * флагу. При явном `profile: "product_feature"` в `/propose` флаг — прямое
 * решение вызывающего; при `profile: "auto"` флаги считает
 * `autoProductFeatureCandidate()` по тексту задачи. В обоих случаях
 * отключённый узел не оставляет edge на себя.
 *
 * Владелец 29.09.2026: участие владельца — только старт (approve плана).
 * После старта цепочка идёт сама по сданному артефакту (`artifact_ready`),
 * без ручного `accepted` на каждом внутреннем переходе — иначе смысла в
 * автоматизации нет. Владелец по-прежнему может `reject`/`revision-request`
 * в любой момент через существующие эндпоинты (Task 2), просто это больше
 * не условие для старта следующей роли.
 */
function productFeatureTemplate(flags: { includeArchitecture: boolean; includeDesign: boolean; includeQa: boolean }): { nodes: Node[]; edges: Edge[]; rationale: string } {
  const artifact = (key: string, type: string, required_fields: string[]): ArtifactContract => ({ key, type, format: "json", required_fields });
  const node = (slot_key: string, role_key: string, expected_result: string, output_artifact: ArtifactContract): Node => ({ slot_key, role_key, required: true, expected_result, output_artifact, source_subtask_id: null });
  const edge = (from_slot_key: string, to_slot_key: string, artifact_key: string): Edge => ({ from_slot_key, to_slot_key, start_condition: "artifact_ready", artifact_key });

  const nodes: Node[] = [
    node("analysis", "analyst", "feature_spec: scope, out_of_scope, acceptance_criteria, nfr, open_questions", artifact("feature_spec", "specification", ["scope", "out_of_scope", "acceptance_criteria", "nfr", "open_questions"])),
  ];
  const edges: Edge[] = [];
  const included = ["A1"];

  if (flags.includeArchitecture) {
    nodes.push(node("architecture", "architect", "architecture_decision: варианты, решение, последствия, rollout/rollback", artifact("architecture_decision", "decision", ["context", "options", "decision", "consequences", "rollout_rollback"])));
    edges.push(edge("analysis", "architecture", "feature_spec"));
    included.push("H1");
  }
  if (flags.includeDesign) {
    nodes.push(node("design", "designer", "feature_ux_spec: экраны, state matrix, доступность, открытые вопросы", artifact("feature_ux_spec", "specification", ["screens", "state_matrix", "accessibility", "open_questions"])));
    edges.push(edge("analysis", "design", "feature_spec"));
    included.push("D1");
  }

  nodes.push(node("delivery", "builder", "implementation_pack: изменения, build id, тесты, deployment notes", artifact("implementation_pack", "pack", ["change_refs", "build_id", "test_report", "deployment_notes", "known_limitations"])));
  edges.push(edge("analysis", "delivery", "feature_spec"));
  if (flags.includeArchitecture) edges.push(edge("architecture", "delivery", "architecture_decision"));
  if (flags.includeDesign) edges.push(edge("design", "delivery", "feature_ux_spec"));
  included.push("V1");

  if (flags.includeQa) {
    nodes.push(node("qa", "qa", "feature_test_report: acceptance matrix, evidence, дефекты, рекомендация", artifact("feature_test_report", "report", ["acceptance_matrix", "evidence", "defects", "recommendation"])));
    edges.push(edge("delivery", "qa", "implementation_pack"));
    included.push("Q1");
  }

  return { nodes, edges, rationale: `T03 «Продуктовая фича»: ${included.join(" → ")}` };
}

/**
 * T03 в auto-подборе (владелец 29.09.2026: шаблон выбирает диспетчер по
 * правилам, а не владелец вручную именем профиля). Правила — прямо из
 * HANDOFF-T03-CONTRACT.md «Применимость» и «Триггеры условных узлов»:
 * ограниченная фича с проверяемыми AC — да; исследование необходимости
 * функции (T01), подтверждённый баг/регрессия (T05) или внешний
 * API-контракт как главный результат (T04) — нет, даже если совпадают
 * прочие ключевые слова. Детерминированный regex, не embeddings — тот
 * подбор остаётся отдельным будущим шагом (README «Предлагаемая целевая
 * модель»), пока не накопится больше шаблонов, которые есть смысл ранжировать.
 * Возвращает null, если T03 неприменим — тогда решают остальные профили ниже.
 */
function autoProductFeatureCandidate(text: string): { includeArchitecture: boolean; includeDesign: boolean; includeQa: boolean } | null {
  if (bugSignals(text)) return null;
  const isPureResearchQuestion = /нужно ли|стоит ли|имеет ли смысл|целесообразно/.test(text) && !/критери[ийя]? приём|acceptance criteria/.test(text);
  const isApiContractOnly = /(внешн\w* api|api[- ]контракт|спецификация api)/.test(text) && !/(экран|интерфейс|\bui\b|\bux\b)/.test(text);
  if (isPureResearchQuestion || isApiContractOnly) return null;

  const hasFeatureSignal = /\bфич[ауеы]?\b|новая возможность|новый экран|добавить|расшир[ияь]|критери[ийя]? приём|acceptance criteria/.test(text);
  if (!hasFeatureSignal) return null;

  return {
    includeArchitecture: /миграц|интеграц|кросс-сервис|контракт api|\bnfr\b|производительн|масштаб|инфраструктур/.test(text),
    includeDesign: /экран|интерфейс|\bui\b|\bux\b|дизайн|пользовательск\w*\s+(путь|сценари)/.test(text),
    includeQa: true,
  };
}

/**
 * Общий детектор бага/регрессии в свободном тексте. Раньше жил
 * inline-локальной переменной в autoProductFeatureCandidate (T03) как
 * `isBugOrRegression`, что не давало переиспользовать его для auto-подбора
 * T05 — тот же сигнал должен снимать T03 и поднимать T05, а не дублироваться
 * в двух regex'ах, которые со временем разъедутся. Детерминированный
 * regex, не embeddings: подбор по ключевым словам остаётся отдельным
 * будущим шагом (README «Предлагаемая целевая модель»), пока не накопится
 * больше шаблонов, которые есть смысл ранжировать.
 */
function bugSignals(text: string): boolean {
  return /\bбаг\b|регресси|дефект|не работает|сломал|ошибк[аи]|падает|краш|почин|исправ/.test(text);
}

/**
 * T05 «Подтверждённый баг/регрессия» (docs/2026-09-30-collaboration-plan-
 * editable/, HANDOFF-T03-CONTRACT.md как референс формы контракта; отдельный
 * HANDOFF-T05-CONTRACT пока не заведён — решение владельца 30.09.2026):
 * A1 (analyst, bug_report) и V1 (builder, fix_pack) обязательны всегда,
 * H1 (architect, root_cause_analysis) — только при includeRootCause,
 * Q1 (qa, regression_test_report) — только при includeQa. Ключи артефактов
 * переименованы против T03 (root_cause_analysis/regression_test_report
 * вместо architecture_decision/feature_test_report): при сосуществовании
 * T03 и T05 в одной БД совпадение ключей давало бы ложное чувство
 * совместимости — а контракты у них разные (root_cause_analysis для бага
 * ссылается на bug_report, а не на feature_spec).
 *
 * Владелец 29.09.2026: после approve вся цепочка идёт по artifact_ready,
 * без ручного accept на каждом внутреннем переходе (тот же принцип, что и
 * в T03). Дизайнера (D1) в T05 нет — для визуальных багов отдельный узел
 * не нужен; если появится живая потребность, добавим отдельным флагом
 * позже.
 */
function bugRegressionTemplate(flags: { includeRootCause: boolean; includeQa: boolean }): { nodes: Node[]; edges: Edge[]; rationale: string } {
  const artifact = (key: string, type: string, required_fields: string[]): ArtifactContract => ({ key, type, format: "json", required_fields });
  const node = (slot_key: string, role_key: string, expected_result: string, output_artifact: ArtifactContract): Node => ({ slot_key, role_key, required: true, expected_result, output_artifact, source_subtask_id: null });
  const edge = (from_slot_key: string, to_slot_key: string, artifact_key: string): Edge => ({ from_slot_key, to_slot_key, start_condition: "artifact_ready", artifact_key });

  const nodes: Node[] = [
    node("analysis", "analyst", "bug_report: summary, repro_steps, observed, expected, severity, scope, environment, workaround", artifact("bug_report", "report", ["summary", "repro_steps", "observed", "expected", "severity", "scope", "environment", "workaround"])),
  ];
  const edges: Edge[] = [];
  const included = ["A1"];

  if (flags.includeRootCause) {
    nodes.push(node("root_cause", "architect", "root_cause_analysis: context, options, decision, consequences, rollout_rollback", artifact("root_cause_analysis", "decision", ["context", "options", "decision", "consequences", "rollout_rollback"])));
    edges.push(edge("analysis", "root_cause", "bug_report"));
    included.push("H1");
  }

  nodes.push(node("fix", "builder", "fix_pack: change_refs, root_cause_summary, build_id, test_report, deployment_notes, known_limitations", artifact("fix_pack", "pack", ["change_refs", "root_cause_summary", "build_id", "test_report", "deployment_notes", "known_limitations"])));
  edges.push(edge("analysis", "fix", "bug_report"));
  if (flags.includeRootCause) edges.push(edge("root_cause", "fix", "root_cause_analysis"));
  included.push("V1");

  if (flags.includeQa) {
    nodes.push(node("regression_test", "qa", "regression_test_report: acceptance_matrix, evidence, defects, recommendation", artifact("regression_test_report", "report", ["acceptance_matrix", "evidence", "defects", "recommendation"])));
    edges.push(edge("fix", "regression_test", "fix_pack"));
    included.push("Q1");
  }

  return { nodes, edges, rationale: `T05 «Подтверждённый баг/регрессия»: ${included.join(" → ")}` };
}

/**
 * T05 в auto-подборе (тот же принцип, что и T03 — шаблон выбирает
 * диспетчер по правилам, а не владелец вручную именем профиля): сигнал
 * бага/регрессии снимает T03 (см. bugSignals в autoProductFeatureCandidate)
 * и поднимает T05 как более специфичный шаблон — баг требует своего
 * обязательного bug_report с repro_steps, а не feature_spec с acceptance
 * criteria. includeRootCause: true если в тексте сервер/миграция/
 * интеграция/производительность/масштаб/инфраструктура/после релиза/на
 * проде/под нагрузкой (та же лексика, что и H1 в T03). includeQa: true
 * по умолчанию; владелец может снять include_qa: false в /propose, как и
 * в T03. Детерминированный regex, не embeddings — ранжирование шаблонов
 * отдельный будущий шаг. Возвращает null, если T05 неприменим — тогда
 * решают остальные профили ниже.
 */
function autoBugRegressionCandidate(text: string): { includeRootCause: boolean; includeQa: boolean } | null {
  if (!bugSignals(text)) return null;
  return {
    includeRootCause: /миграц|интеграц|кросс-сервис|\bnfr\b|производительн|масштаб|инфраструктур|после релиза|на проде|под нагрузкой|сервер/.test(text),
    includeQa: true,
  };
}

/** jevPick — выбор JEV (lib/planProfileJev.ts), посчитанный заранее
 *  асинхронным вызывающим: сама функция синхронная, её зовут и из
 *  транзакций. Действует ТОЛЬКО там, где раньше решали регулярки по словам
 *  (`auto`, после баг/фича-шаблонов). Нет выбора — всё как было. */
export function proposalFor(taskId: string, requested: string, productFeatureFlags?: { includeArchitecture: boolean; includeDesign: boolean; includeQa: boolean }, bugRegressionFlags?: { includeRootCause: boolean; includeQa: boolean }, jevPick?: JevPlanProfilePick | null) {
  if(db.prepare("SELECT 1 FROM tasks WHERE parent_id=?").get(taskId)){
    const root=branchRoot(taskId)===taskId, role=root?'architect':'analyst';
    const task=db.prepare("SELECT title FROM tasks WHERE id=?").get(taskId) as {title:string};
    const assembly = {profile:'single_executor',rationale:'Сборка результатов существующей ветки; запуск всего процесса согласуется в корневой карточке.',nodes:[{slot_key:'summary',role_key:role,required:true,expected_result:`Собрать и проверить совместимость дочерних результатов: ${task.title}`,output_artifact:null,source_subtask_id:null}] as Node[],edges:[] as Edge[]};
    // Стандартный цикл ветки: у родителя перед сборкой итога — подготовка
    // (branchPhase.ts). Дочерние ждут её и получают её результат вводными.
    if(!root) return assembly;
    return {...assembly,profile:'manual' as const,
      nodes:[{slot_key:BRANCH_PREP_SLOT,role_key:'architect',required:true,expected_result:BRANCH_PREP_RESULT,output_artifact:null,source_subtask_id:null} as Node,...assembly.nodes],
      edges:[{from_slot_key:BRANCH_PREP_SLOT,to_slot_key:'summary',start_condition:'submitted',artifact_key:null} as Edge]};
  }
  if(requested==='auto' && branchRoot(taskId)!==taskId){
    const card=db.prepare("SELECT title,description FROM tasks WHERE id=?").get(taskId) as {title:string;description:string|null};
    return {profile:'single_executor',rationale:'Поручение общей команды: декомпозиция уже задана дочерней карточкой.',
      nodes:[{slot_key:'work',role_key:branchAssignmentRole(card.title),required:true,
        expected_result:card.title,output_artifact:{key:'card_result',type:'result_pack',format:'json',required_fields:['summary','evidence','document_refs']},source_subtask_id:null}] as Node[],edges:[] as Edge[]};
  }
  const extra = additionalTemplate(requested);
  if (extra) return {profile: requested, ...extra};
  if (requested === "bug_regression") {
    return { profile: "bug_regression", ...bugRegressionTemplate(bugRegressionFlags ?? { includeRootCause: true, includeQa: true }) };
  }
  if (requested === "product_feature") {
    return { profile: "product_feature", ...productFeatureTemplate(productFeatureFlags ?? { includeArchitecture: true, includeDesign: true, includeQa: true }) };
  }
  const task = db.prepare("SELECT title, description FROM tasks WHERE id = ?").get(taskId) as { title: string; description: string | null };
  const text = `${task.title}\n${task.description ?? ""}`.toLowerCase();
  if (requested === "auto") {
    // T05 раньше T03: баг/регрессия — более специфичный сигнал.
    const t05 = autoBugRegressionCandidate(text);
    if (t05) return { profile: "bug_regression", ...bugRegressionTemplate(t05) };
    const t03 = autoProductFeatureCandidate(text);
    if (t03) return { profile: "product_feature", ...productFeatureTemplate(t03) };
  }
  const profile = requested === "auto" && jevPick ? jevPick.profile
    : requested === "auto"
    ? (/\b(ui|ux|api)\b|дизайн|интерфейс|экран/.test(text) && /исслед|анализ|сравн|вариант/.test(text) ? "full_cycle"
      : /\b(ui|ux|api)\b|сервер|миграц|swift|react|код|интеграц/.test(text) ? "delivery"
      : /исслед|анализ|сравн|вариант|источник/.test(text) ? "research"
      : "single_executor")
    : requested;
  const node = (slot_key: string, role_key: string, expected_result: string): Node => ({ slot_key, role_key, required: true, expected_result, output_artifact: null, source_subtask_id: null });
  const edge = (from_slot_key: string, to_slot_key: string): Edge => ({ from_slot_key, to_slot_key, start_condition: "submitted", artifact_key: null });
  const templates: Record<string, { nodes: Node[]; edges: Edge[]; rationale: string }> = {
    single_executor: { nodes: [node("executor", "builder", "Выполненный результат задачи")], edges: [], rationale: "Низкая неопределённость: достаточно основного исполнителя." },
    research: { nodes: [node("research", "researcher", "Факты, источники и ограничения"), node("analysis", "analyst", "Требования, выводы и критерии")], edges: [edge("research", "analysis")], rationale: "Сначала собрать факты, затем превратить их в проверяемые выводы." },
    delivery: { nodes: [node("architecture", "architect", "Техническое решение и риски"), node("executor", "builder", "Реализация"), node("qa", "qa", "Сценарий владельца из критериев приёмки пройден вживую в приложении, результат виден; дефекты"), node("critic", "critic_verifier", "Вердикт по живой проверке сценария владельца")], edges: [edge("architecture", "executor"), edge("executor", "qa"), edge("qa", "critic")], rationale: "Нужны техническое решение, реализация и независимая проверка." },
    full_cycle: { nodes: [node("research", "researcher", "Факты, источники и ограничения"), node("analysis", "analyst", "Требования и критерии"), node("architecture", "architect", "Техническое решение"), node("design", "designer", "Пользовательский сценарий и UX-решение"), node("executor", "builder", "Реализация"), node("qa", "qa", "Сценарий владельца из критериев приёмки пройден вживую в приложении, результат виден; дефекты"), node("critic", "critic_verifier", "Вердикт по живой проверке сценария владельца")], edges: [edge("research", "analysis"), edge("analysis", "architecture"), edge("analysis", "design"), edge("architecture", "executor"), edge("design", "executor"), edge("executor", "qa"), edge("qa", "critic")], rationale: "Высокая неопределённость: исследование, анализ, техническая и UX-ветки, реализация и две проверки." },
    // Режим «Оркестратор» (владелец 13.10.2026): сам код не пишет — первым
    // шагом раскладывает работу по ролям в этом же плане, вторым принимает
    // их результаты, вливает в main и собирает итог. Инструкции — task.orchestrate.
    orchestrated: { nodes: [node(ORCHESTRATE_SLOT, "code_orchestrator", "Разложить работу по ролям и запустить команду"), node(ORCHESTRATE_ASSEMBLE_SLOT, "code_orchestrator", "Принять результаты команды и собрать итог")], edges: [edge(ORCHESTRATE_SLOT, ORCHESTRATE_ASSEMBLE_SLOT)], rationale: "Режим оркестратора: декомпозиция, назначение ролей, приёмка и сборка итога — за Оркестратором." },
  };
  const chosen = additionalTemplate(profile) ?? templates[profile];
  if (requested === "auto" && jevPick) {
    return { profile, ...chosen, rationale: `${chosen.rationale} Состав выбран JEV (уверенность ${Math.round(jevPick.confidence * 100)}%).` };
  }
  return { profile, ...chosen };
}

/** Автоплан при создании карточки — с выбором шаблона через JEV, если он
 *  включён галочкой. Асинхронная обёртка: JEV — сетевой вызов, а сама
 *  autoProposeCollaborationPlanIfNeeded синхронная (её зовёт импорт Linear). */
export async function autoProposeCollaborationPlanWithJev(taskId: string): Promise<{ id: string; profile: string; revision: number } | null> {
  if (!legacyTaskWorkEnabled()) return null;
  const jevPick = await pickPlanProfileByJev(taskId).catch(() => null);
  return autoProposeCollaborationPlanIfNeeded(taskId, undefined, jevPick);
}

/**
 * Владелец 28.09.2026: карточки не получали план сами — `propose` нигде не
 * вызывался автоматически, только вручную через API. Вызывается сразу после
 * создания задачи (routes/tasks.ts). Для одиночного исполнителя план не
 * создаём — не даёт пользы, только шум. Утверждает план по-прежнему
 * ТОЛЬКО владелец (`/collaboration-plans/:planId/approve` — это не трогали).
 *
 * created_by — владелец трекера. До 01.10.2026 здесь брался первый
 * пользователь с ролью `orchestrator` — архивная учётка «Оркестратор
 * Claude», и владелец увидел в карточке T05 постороннего автора плана:
 * «когда появляется какое-то тело, становится не по себе». План предлагает
 * сервер от имени владельца; утверждает по-прежнему только он.
 */
function resolveAutoProposalActorId(): string | null {
  const owner = db.prepare("SELECT id FROM users WHERE role = 'owner' AND COALESCE(archived, 0) = 0 ORDER BY created_at LIMIT 1").get() as { id: string } | undefined;
  return owner?.id ?? null;
}

/** Import can request a visible draft even for a single executor. Existing
 * plans are owner work: neither imports nor retries replace their revisions. */
export function autoProposeCollaborationPlanIfNeeded(taskId: string, options?: { actorId: string; imported: true }, jevPick?: JevPlanProfilePick | null): { id: string; profile: string; revision: number } | null {
  if (!legacyTaskWorkEnabled()) return null;
  const task = db.prepare("SELECT title,status,agent_state,ready_for_pickup,context_version,parent_id FROM tasks WHERE id=?").get(taskId) as any;
  if (options && (!task || task.status === "completed" || task.agent_state || task.ready_for_pickup || db.prepare("SELECT 1 FROM task_collaboration_plans WHERE task_id=? LIMIT 1").get(taskId))) return null;
  // Владелец 12.10.2026: «дочерняя задача принудительно… план формируется не тот,
  // который был». Дочерняя карточка — часть декомпозиции родителя: её состав и
  // исполнители задаёт план родителя (или ручное решение владельца), а шаблон
  // из четырёх ролей поверх неё только мешает. Поэтому дочерним карточкам
  // план не предлагается — это первый старт, дальше всё руками. Автопредложение
  // при создании обычной (не дочерней) задачи остаётся: это была осознанная
  // договорённость 28.09.2026.
  if (task?.parent_id) return null;
  let proposal = proposalFor(taskId, "auto", undefined, undefined, jevPick);
  if (!options && proposal.profile === "single_executor" && !db.prepare("SELECT 1 FROM tasks WHERE parent_id=?").get(taskId)) return null;
  const actorId = options?.actorId ?? resolveAutoProposalActorId();
  if (!actorId) return null;
  let instructions: string | null = null;
  if (options) {
    const children = db.prepare("SELECT id,title,status FROM tasks WHERE parent_id=? ORDER BY created_at,id").all(taskId) as Array<{id:string;title:string;status:string}>;
    if (children.length) {
      // The existing hierarchy already owns decomposition. Parent work is
      // synthesis/review, not another copy of its children's execution.
      const role = branchRoot(taskId)===taskId ? "architect" : "analyst";
      if (!role) return null;
      proposal = { profile: "single_executor", rationale: "Дочерние карточки уже существуют. Предложение касается сводного результата родителя; их работа не дублируется.",
        nodes: [{slot_key:"summary",role_key:role,required:true,expected_result:`Сводный результат «${task.title.slice(0,400)}»: собрать и проверить результаты ${children.length} дочерних карточек. Не выполнять их работу повторно; недостающие результаты явно указать.`,output_artifact:null,source_subtask_id:null}], edges:[] };
      instructions = `Работай с существующими дочерними карточками TaskFlow. Не создавай повторную декомпозицию и не считай неполученный результат готовым. Вся ветка согласуется одним общим планом в корневой карточке; сборка ждёт принятых дочерних результатов.\n${children.slice(0,20).map(child=>`${child.id}: ${child.title} [${child.status}]`).join("\n")}\nПолный состав — в иерархии родительской карточки.`.slice(0,4000);
    } else {
      const unavailable = proposal.nodes.filter(node => !ROLE_NAMES.includes(node.role_key));
      if (unavailable.length) {
        // Do not drop intermediate roles and accidentally turn a sequential
        // template into parallel execution. Offer one enabled executor instead.
        const role = ["builder", "analyst"].find(key => ROLE_NAMES.includes(key)) ?? ROLE_NAMES[0];
        if (!role) return null;
        proposal = {profile:"single_executor", rationale:`Часть ролей шаблона выключена (${unavailable.map(node=>node.role_key).join(", ")}). Предложен доступный исполнитель; состав и критерии нужно проверить перед утверждением.`,nodes:[{slot_key:"executor",role_key:role,required:true,expected_result:`Проверяемый результат задачи «${task.title.slice(0,400)}» по её описанию`,output_artifact:null,source_subtask_id:null}],edges:[]};
      }
      instructions = "Предложение для импортированной карточки. Используй её описание, комментарии и историю источника. Проверь актуальность внешнего результата и уточни критерии до утверждения; внешние исполнители не назначают внутренние роли.";
    }
  }
  const created = createDraftPlan(taskId, actorId, proposal.profile, proposal.rationale, options ? task.context_version ?? null : null, proposal);
  if (!options) db.prepare("UPDATE task_collaboration_plan_nodes SET origin='auto_template' WHERE plan_id=?").run(created.id);
  if (options) db.prepare("UPDATE task_collaboration_plan_nodes SET origin='linear_import',instructions=CASE WHEN instructions IS NULL THEN ? ELSE instructions || char(10) || ? END,added_by=? WHERE plan_id=?").run(instructions, instructions, actorId, created.id);
  logEvent({ taskId, actorId, kind: "collaboration_plan_proposed", field: `revision:${created.revision}`, toValue: `${proposal.profile}: ${options ? "Linear import draft" : "auto on create"}` });
  return { id:created.id, profile: proposal.profile, revision: created.revision };
}

/**
 * Автоплан для карточки, созданной СРАЗУ с подзадачами (владелец 16.10.2026).
 * Шаблон по словам названия подзадач не видит: на caecdeee узлы плана встали
 * своими подзадачами, а три написанные помощником остались пустыми. Здесь
 * план собирается из самих подзадач — узлы займут их (source_subtask_id),
 * и у владельца появляется выбор «своя подзадача / работа плана». Не вышло
 * собрать — прежний шаблон.
 */
export async function autoProposeFromSubtasksOnCreate(taskId: string): Promise<{ id: string; profile: string; revision: number } | null> {
  if (!legacyTaskWorkEnabled()) return null;
  const task = db.prepare("SELECT parent_id FROM tasks WHERE id=?").get(taskId) as { parent_id: string | null } | undefined;
  if (!task || task.parent_id) return null;
  const actorId = resolveAutoProposalActorId();
  if (!actorId) return null;
  const suggestion = await suggestFanoutFromSubtasks(taskId);
  if (!suggestion.suggested) return autoProposeCollaborationPlanWithJev(taskId);
  if (db.prepare("SELECT 1 FROM task_collaboration_plans WHERE task_id=? AND status IN ('draft','approved')").get(taskId)) return null;
  const graph = { nodes: suggestion.nodes.map((n) => ({ ...n, required: true, output_artifact: null })), edges: suggestion.edges.map((e) => ({ ...e, artifact_key: null })) };
  const created = createDraftPlan(taskId, actorId, "manual", suggestion.rationale, null, graph);
  logEvent({ taskId, actorId, kind: "collaboration_plan_proposed", field: `revision:${created.revision}`, toValue: "manual: subtask fanout (auto on create)" });
  return { id: created.id, profile: "manual", revision: created.revision };
}

/**
 * Подзадачи пришли ПОСЛЕ создания карточки (владелец 20.10.2026). Оркестратор
 * заводит карточку пустой и добавляет подзадачи следом: черновик к этому
 * моменту уже собран шаблоном, к подзадачам не привязан, и выбора «своя /
 * по плану» нет. Если черновик целиком шаблонный и его никто не правил —
 * пересобираем из подзадач. Подзадачи идут пачкой, поэтому ждём паузы.
 */
const draftRebuildTimers = new Map<string, NodeJS.Timeout>();
export const DRAFT_REBUILD_DELAY_MS = 3000;

export function scheduleDraftRebuildFromSubtasks(taskId: string, delayMs = DRAFT_REBUILD_DELAY_MS): void {
  const pending = draftRebuildTimers.get(taskId);
  if (pending) clearTimeout(pending);
  const timer = setTimeout(() => {
    draftRebuildTimers.delete(taskId);
    void rebuildTemplateDraftFromSubtasks(taskId).catch(() => undefined);
  }, delayMs);
  timer.unref?.();
  draftRebuildTimers.set(taskId, timer);
}

function untouchedTemplateDraft(planId: string): boolean {
  const nodes = db.prepare(`SELECT COUNT(*) AS total, SUM(origin='auto_template') AS template,
      SUM(source_subtask_id IS NOT NULL) AS linked FROM task_collaboration_plan_nodes WHERE plan_id=?`)
    .get(planId) as { total: number; template: number | null; linked: number | null };
  if (!nodes.total || nodes.template !== nodes.total || nodes.linked) return false;
  const plan = db.prepare("SELECT status FROM task_collaboration_plans WHERE id=?").get(planId) as { status: string } | undefined;
  if (plan?.status !== "draft") return false;
  return !db.prepare("SELECT 1 FROM task_collaboration_plan_ops WHERE plan_id=? LIMIT 1").get(planId);
}

export async function rebuildTemplateDraftFromSubtasks(taskId: string): Promise<{ id: string; revision: number } | null> {
  const draft = db.prepare("SELECT id FROM task_collaboration_plans WHERE task_id=? AND status='draft' ORDER BY revision DESC LIMIT 1").get(taskId) as { id: string } | undefined;
  if (!draft || !untouchedTemplateDraft(draft.id)) return null;
  const actorId = resolveAutoProposalActorId();
  if (!actorId) return null;
  const suggestion = await suggestFanoutFromSubtasks(taskId);
  // Не собралось — шаблонный черновик остаётся как был. Пока считали роли,
  // черновик могли тронуть — тогда тоже не перетираем.
  if (!suggestion.suggested || !untouchedTemplateDraft(draft.id)) return null;
  const graph = { nodes: suggestion.nodes.map((n) => ({ ...n, required: true, output_artifact: null })), edges: suggestion.edges.map((e) => ({ ...e, artifact_key: null })) };
  const created = createDraftPlan(taskId, actorId, "manual", suggestion.rationale, null, graph);
  logEvent({ taskId, actorId, kind: "collaboration_plan_proposed", field: `revision:${created.revision}`, toValue: "manual: subtask fanout (subtasks added after create)" });
  return { id: created.id, revision: created.revision };
}

export function registerTaskCollaborationPlanRoutes(app: FastifyInstance): void {
  // PUT …/nodes/:slot/phase — отнести шаг родителя к подготовке («до
  // дочерних») или к итогу («после дочерних»). Владелец или оркестратор.
  app.put<{ Params: { id: string; planId: string; slot: string }; Body: { phase?: unknown } }>(
    "/api/tasks/:id/collaboration-plans/:planId/nodes/:slot/phase",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      if (!mayManage(req.userId)) return reply.code(403).send({ error: "группу шага меняет владелец или оркестратор" });
      const task = getTaskForRead(req.params.id, req.userId);
      const plan = db.prepare("SELECT * FROM task_collaboration_plans WHERE id = ?").get(req.params.planId) as Plan | undefined;
      if (!task || !plan || plan.task_id !== task.id) return reply.code(404).send({ error: "Not found" });
      try {
        setNodePhase(plan.id, req.params.slot, req.body?.phase as BranchPhase);
      } catch (error) {
        if (error instanceof BranchPhaseError) return reply.code(error.status).send({ error: error.message });
        throw error;
      }
      await afterLiveChange(plan.id, task.id, req.userId);
      const fresh = db.prepare("SELECT * FROM task_collaboration_plans WHERE id = ?").get(plan.id) as Plan;
      return { plan: present(fresh) };
    },
  );

  app.get<{ Params: { id: string } }>("/api/tasks/:id/collaboration-plans", { preHandler: authOrApiToken }, async (req: any, reply) => {
    const task = getTaskForRead(req.params.id, req.userId);
    if (!task) return reply.code(404).send({ error: "Not found" });
    // Читать план может и любая роль-агент (владелец 14.10.2026): видеть, кто
    // из коллег за какой этап отвечает и в каком порядке. Править — нет.
    const roleAccount = !!db.prepare("SELECT 1 FROM users WHERE id = ? AND type = 'ai' AND role_key IS NOT NULL").get(req.userId);
    if (!mayManage(req.userId) && !roleAccount) return reply.code(403).send({ error: "collaboration plan доступен владельцу, оркестратору и ролям на чтение" });
    const plans = db.prepare("SELECT * FROM task_collaboration_plans WHERE task_id = ? ORDER BY revision DESC").all(task.id) as Plan[];
    // D-3.1 (Task 2b130833): child в ветке с собственным approved планом
    // получает его, иначе план ветки остаётся в корне (см. branchPlan.ts:251)
    // — инвариант «план ветки живёт в корневой карточке» сохраняется.
    const rootId = branchRoot(task.id);
    const hasOwnApproved = plans.some((plan) => plan.status === "approved");
    const isChildInBranch = rootId !== task.id;
    const plansForClient = hasOwnApproved ? plans.map(present)
      : isChildInBranch ? []
      : plans.map(present);
    return { plans: plansForClient, branch_root_task_id: isChildInBranch ? rootId : null };
  });

  app.post<{ Params: { id: string }; Body: { profile?: unknown; rationale?: unknown; context_version?: unknown; nodes?: unknown; edges?: unknown } }>("/api/tasks/:id/collaboration-plans", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!mayManage(req.userId)) return reply.code(403).send({ error: "collaboration plan создаёт владелец или оркестратор" });
    const task = getTaskForRead(req.params.id, req.userId);
    if (!task) return reply.code(404).send({ error: "Not found" });
    const profile = String(req.body?.profile ?? "").trim();
    const rationale = String(req.body?.rationale ?? "").trim();
    const contextVersion = req.body?.context_version === undefined ? null : Number(req.body.context_version);
    if (!PROFILES.has(profile)) return reply.code(422).send({ error: "unknown collaboration profile" });
    if (rationale.length > 2000) return reply.code(400).send({ error: "rationale длиннее 2000 символов" });
    if (contextVersion !== null && (!Number.isInteger(contextVersion) || contextVersion < 1)) return reply.code(400).send({ error: "context_version должен быть положительным целым" });
    let graph: { nodes: Node[]; edges: Edge[] };
    try { graph = parseGraph(req.body ?? {}, task.id); } catch (error) { return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) }); }
    const created = createDraftPlan(task.id, req.userId, profile, rationale, contextVersion, graph);
    logEvent({ taskId: task.id, actorId: req.userId, kind: "collaboration_plan_proposed", field: `revision:${created.revision}`, toValue: profile });
    return reply.code(201).send({ plan: present(planForTask(task.id, created.id)!) });
  });

  app.post<{ Params: { id: string }; Body: { profile?: unknown; context_version?: unknown; include_architecture?: unknown; include_design?: unknown; include_qa?: unknown; include_root_cause?: unknown } }>("/api/tasks/:id/collaboration-plans/propose", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!mayManage(req.userId)) return reply.code(403).send({ error: "collaboration plan предлагает владелец или оркестратор" });
    const task = getTaskForRead(req.params.id, req.userId);
    if (!task) return reply.code(404).send({ error: "Not found" });
    if (!taskExecutionState(task.id).can_use_plan) return reply.code(409).send({error:"командный план недоступен: карточка занята или для неё уже есть активный план"});
    const requested = String(req.body?.profile ?? "auto").trim();
    if (requested !== "auto" && !PROFILES.has(requested)) return reply.code(422).send({ error: "unknown collaboration profile" });
    const contextVersion = req.body?.context_version === undefined ? null : Number(req.body.context_version);
    if (contextVersion !== null && (!Number.isInteger(contextVersion) || contextVersion < 1)) return reply.code(400).send({ error: "context_version должен быть положительным целым" });
    // Явный выбор пакета включает полный стандарт без повторного выбора маршрута.
    // Старые API-клиенты могут явно отключить этапы через false. Auto-подбор сохраняет свою политику.
    const productFeatureFlags = requested === "product_feature"
      ? { includeArchitecture: req.body?.include_architecture !== false, includeDesign: req.body?.include_design !== false, includeQa: req.body?.include_qa !== false }
      : undefined;
    const bugRegressionFlags = requested === "bug_regression"
      ? { includeRootCause: req.body?.include_root_cause !== false, includeQa: req.body?.include_qa !== false }
      : undefined;
    const jevPick = requested === "auto" ? await pickPlanProfileByJev(task.id).catch(() => null) : null;
    const proposal = proposalFor(task.id, requested, productFeatureFlags, bugRegressionFlags, jevPick);
    const created = createDraftPlan(task.id, req.userId, proposal.profile, proposal.rationale, contextVersion, proposal);
    logEvent({ taskId: task.id, actorId: req.userId, kind: "collaboration_plan_proposed", field: `revision:${created.revision}`, toValue: `${proposal.profile}: template` });
    return reply.code(201).send({ plan: present(planForTask(task.id, created.id)!), suggested: true });
  });

  // Умная параллелизация: подобрать план ИЗ уже написанных подзадач
  // (subtaskRoleFanout.ts), не из шаблона по ключевым словам карточки.
  // Ничего не утверждает и не запускает — ровно draft, как и /propose;
  // владелец так же правит его PATCH'ем или утверждает как есть.
  app.post<{ Params: { id: string }; Body: { context_version?: unknown } }>("/api/tasks/:id/collaboration-plans/suggest-from-subtasks", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!mayManage(req.userId)) return reply.code(403).send({ error: "collaboration plan предлагает владелец или оркестратор" });
    const task = getTaskForRead(req.params.id, req.userId);
    if (!task) return reply.code(404).send({ error: "Not found" });
    if (!taskExecutionState(task.id).can_use_plan) return reply.code(409).send({error:"командный план недоступен: карточка занята или для неё уже есть активный план"});
    const contextVersion = req.body?.context_version === undefined ? null : Number(req.body.context_version);
    if (contextVersion !== null && (!Number.isInteger(contextVersion) || contextVersion < 1)) return reply.code(400).send({ error: "context_version должен быть положительным целым" });

    const suggestion = await suggestFanoutFromSubtasks(task.id);
    if (!suggestion.suggested) return { suggested: false, reason: suggestion.reason };

    const graph = { nodes: suggestion.nodes.map((n) => ({ ...n, required: true, output_artifact: null })), edges: suggestion.edges.map((e) => ({ ...e, artifact_key: null })) };
    const created = createDraftPlan(task.id, req.userId, "manual", suggestion.rationale, contextVersion, graph);
    logEvent({ taskId: task.id, actorId: req.userId, kind: "collaboration_plan_proposed", field: `revision:${created.revision}`, toValue: "manual: subtask fanout" });
    return reply.code(201).send({ plan: present(planForTask(task.id, created.id)!), suggested: true });
  });

  app.post<{Params:{id:string;planId:string};Body:{base_version:number;slot_key:string;choice:string|null}}>("/api/tasks/:id/collaboration-plans/:planId/work-choice", {preHandler:authOrApiToken}, async(req:any,reply)=>{
    if(!isOwner(req.userId)&&!isOrchestrator(req.userId))return reply.code(403).send({error:"Выбор работы доступен владельцу"});
    try { db.transaction(()=>{
      const plan=planForTask(req.params.id,req.params.planId);
      if(!plan||plan.status!=="draft"||!getTaskForRead(plan.task_id,req.userId))throw new Error("Выбор доступен только в черновике плана");
      if(req.body.base_version!==(plan.version??1))throw new Error("План изменился — обновите карточку");
      if(![null,"original","planned"].includes(req.body.choice))throw new Error("choice: original | planned | null");
      const n=workChoices(plan.id).find(n=>n.slot_key===req.body.slot_key);
      if(!n?.requires_choice)throw new Error("У слота нет альтернативной работы");
      db.prepare("UPDATE task_collaboration_plan_nodes SET work_choice=?,original_title=COALESCE(original_title,?) WHERE plan_id=? AND slot_key=?").run(req.body.choice,n.original_title,plan.id,n.slot_key);
      db.prepare("UPDATE task_collaboration_plans SET version=version+1 WHERE id=?").run(plan.id);
      logEvent({taskId:plan.task_id,actorId:req.userId,kind:"collaboration_plan_changed",field:n.slot_key,toValue:req.body.choice??"Выбор сброшен"});
    })();return {plan:present(planForTask(req.params.id,req.params.planId)!)};
    }catch(error){return reply.code(409).send({error:error instanceof Error?error.message:String(error)});}
  });

  app.post<{ Params: { id: string; planId: string } }>("/api/tasks/:id/collaboration-plans/:planId/approve", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!isOwner(req.userId) && !isOrchestrator(req.userId)) return reply.code(403).send({ error: "collaboration plan утверждает владелец" });
    const task = getTaskForRead(req.params.id, req.userId);
    if (!task) return reply.code(404).send({ error: "Not found" });
    if (!taskExecutionState(task.id).can_use_plan) return reply.code(409).send({error:"командный план недоступен: карточка занята или для неё уже есть активный план"});
    const plan = planForTask(task.id, req.params.planId);
    if (!plan) return reply.code(404).send({ error: "plan not found" });
    if (plan.status !== "draft") return reply.code(409).send({ error: "утвердить можно только draft plan" });
    if(req.body?.base_version!==undefined && req.body.base_version!==(plan.version??1))return reply.code(409).send({error:"План изменился — обновите карточку"});
    try {validateWorkChoices(plan.id);}catch(error){return reply.code(409).send({error:(error as Error).message});}
    // Контракт ассерций (01.11.2026): «готово» определено заранее, и каждая
    // ассерция должна быть заявлена РОВНО ОДНОЙ работой. Дыра в покрытии
    // отменяет утверждение плана, а не проходит молча. Карточка без контракта
    // проверку не проходит вовсе — живёт по-старому.
    try {validateAssertionCoverageForApproval(plan.id);}catch(error){return reply.code(409).send({error:(error as Error).message});}

    if(branchRoot(task.id)!==task.id) return reply.code(409).send({error:"План этой карточки согласуется в общем плане родителя",branch_root_task_id:branchRoot(task.id)});
    if(branchCards(task.id).length>1){
      try{
        // Ветка: контракт проверяем у каждой карточки — у каждой свой план,
        // и ассерции контракта закрываются работами её плана (01.11.2026).
        for(const card of branchCards(task.id)){
          const cardPlan=db.prepare("SELECT id FROM task_collaboration_plans WHERE task_id=? AND status IN ('draft','approved') ORDER BY CASE status WHEN 'draft' THEN 0 ELSE 1 END,revision DESC LIMIT 1").get(card.id) as {id:string}|undefined;
          if(cardPlan)validateAssertionCoverage(cardPlan.id);
        }
        const snapshot=typeof req.body?.branch_snapshot==='string' ? req.body.branch_snapshot : '';
        const plans=approveBranch(plan.id,req.userId,snapshot);
        logEvent({taskId:task.id,actorId:req.userId,kind:"branch_plan_approved",field:plan.id,toValue:String(plans.length)});
        for(const member of plans) await unlockReadyPlanSubtasks(member.id,member.task_id,req.userId);
        return {plan:present(planForTask(task.id,plan.id)!)};
      }catch(error){return reply.code(409).send({error:error instanceof Error ? error.message : String(error)});}
    }
    // Подготовка и вопрос модели владельца не блокируют: утверждение — его слово (см. lib/preparationGate.ts).
    settlePreparationOnApproval(task.id);
    const nodes = db.prepare("SELECT slot_key, role_key, expected_result, source_subtask_id FROM task_collaboration_plan_nodes WHERE plan_id = ? ORDER BY slot_key").all(plan.id) as Array<{ slot_key: string; role_key: string; expected_result: string; source_subtask_id: string | null }>;
    const incoming = new Set((db.prepare("SELECT to_slot_key FROM task_collaboration_plan_edges WHERE plan_id = ?").all(plan.id) as Array<{ to_slot_key: string }>).map((edge) => edge.to_slot_key));
    // Корневые (без входящих рёбер) узлы плана собираем отдельно — их нужно
    // не только вставить как обычные подзадачи, но и сразу стартовать, а
    // db.transaction() принимает только синхронный колбэк (better-sqlite3),
    // поэтому реальный async-старт роли идёт после коммита, не внутри него.
    const rootSubtasks: Array<{ id: string; slotKey: string }> = [];
    try {
      db.transaction(() => {
      const current=planForTask(task.id,plan.id);
      if(current?.status!=="draft" || (req.body?.base_version!==undefined && current.version!==req.body.base_version))throw new Error("План изменился — обновите карточку");
      const existing = db.prepare("SELECT COUNT(*) AS count FROM subtasks WHERE collaboration_plan_id = ?").get(plan.id) as { count: number };
      if (existing.count !== 0) throw new Error("узлы этой revision уже materialized");
      const maxPos = (db.prepare("SELECT COALESCE(MAX(position), 0) AS m FROM subtasks WHERE task_id = ?").get(task.id) as { m: number }).m;
      const insertSubtask = db.prepare(`INSERT INTO subtasks (id, task_id, title, position, agent_id, collaboration_plan_id, plan_node_key)
                                        VALUES (?, ?, ?, ?, ?, ?, ?)`);
      // Узел с source_subtask_id — умная параллелизация из уже написанных
      // подзадач (владелец 30.09.2026: «у нас всё завязано на подзадачах»):
      // занимаем ТУ ЖЕ строку вместо дубля. WHERE done=0 AND
      // collaboration_plan_id IS NULL — та же гонка, что и при PATCH-правке
      // черновика, могла успеть измениться между правкой и approve; 0
      // затронутых строк — не тихий пропуск узла, а отказ approve целиком.
      const claimSubtask = db.prepare(`UPDATE subtasks SET collaboration_plan_id = ?, plan_node_key = ?, agent_id = ?
                                        WHERE id = ? AND task_id = ? AND done = 0 AND collaboration_plan_id IS NULL`);
      materializeWorkChoices(plan.id);
      nodes.forEach((node, index) => {
        if (node.source_subtask_id) {
          const claimed = claimSubtask.run(plan.id, node.slot_key, roleUserId(node.role_key), node.source_subtask_id, task.id);
          if (claimed.changes !== 1) throw new Error(`подзадача узла «${node.slot_key}» больше не свободна — её забрал другой план или она уже закрыта`);
          if (!incoming.has(node.slot_key)) rootSubtasks.push({ id: node.source_subtask_id, slotKey: node.slot_key });
          return;
        }
        const subtaskId = crypto.randomUUID();
        const title = node.expected_result || node.slot_key;
        insertSubtask.run(subtaskId, task.id, title, maxPos + index + 1, roleUserId(node.role_key), plan.id, node.slot_key);
        if (!incoming.has(node.slot_key)) rootSubtasks.push({ id: subtaskId, slotKey: node.slot_key });
      });
      db.prepare("UPDATE task_collaboration_plans SET status = 'superseded' WHERE task_id = ? AND status = 'approved'").run(task.id);
      db.prepare("UPDATE task_collaboration_plans SET status = 'approved', approved_by = ?, approved_at = datetime('now') WHERE id = ?").run(req.userId, plan.id);
      })();
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) });
    }
    logEvent({ taskId: task.id, actorId: req.userId, kind: "collaboration_plan_approved", field: `revision:${plan.revision}`, toValue: plan.profile });
    // Утверждение плана — тот самый момент, когда роль должна сама впрячься
    // в работу, а не ждать ручного триггера. Неудача одного корневого узла
    // не должна ронять утверждение плана целиком или блокировать соседние
    // независимые ветки — try/catch на каждый, тот же fallback, что и в
    // unlockReadyPlanSubtasks.
    for (const rootSubtask of rootSubtasks) {
      try {
        const started = await startPlanSubtaskRun(rootSubtask.id, req.userId);
        if (!started.ok) {
          logStepOutcome({ taskId: task.id, actorId: req.userId, subtaskId: rootSubtask.id, outcome: "failed", error: started.error });
        }
      } catch (error) {
        logStepOutcome({ taskId: task.id, actorId: req.userId, subtaskId: rootSubtask.id, outcome: "failed", error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { plan: present(planForTask(task.id, plan.id)!) };
  });

  // Правка черновика ДО утверждения — владелец 30.09.2026: «план пока я
  // его не утвердил, он должен быть редактируемым». Раньше правки не было
  // вообще: единственный способ «поменять» план — предложить заново через
  // /propose, а старый черновик просто оставался висеть рядом (см.
  // supersedePendingDrafts выше — тот же инцидент навёл и на эту дыру).
  // Правит владелец или оркестратор, как и создаёт; только пока draft —
  // у approved/superseded плана менять уже нечего, это история.
  app.patch<{
    Params: { id: string; planId: string };
    Body: { profile?: unknown; rationale?: unknown; nodes?: unknown; edges?: unknown };
  }>("/api/tasks/:id/collaboration-plans/:planId", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!mayManage(req.userId)) return reply.code(403).send({ error: "collaboration plan правит владелец или оркестратор" });
    const task = getTaskForRead(req.params.id, req.userId);
    if (!task) return reply.code(404).send({ error: "Not found" });
    if (!taskExecutionState(task.id).can_use_plan) return reply.code(409).send({error:"командный план недоступен: карточка занята или для неё уже есть активный план"});
    const plan = planForTask(task.id, req.params.planId);
    if (!plan) return reply.code(404).send({ error: "plan not found" });
    // Карточка 71c1cd6e: PATCH метаданных (rationale) согласованного плана
    // — разрешён, чтобы владелец мог пояснить, почему не нажал approve
    // раньше, или поправить формулировку. Граф (nodes/edges) по-прежнему
    // правится только у draft — это держит порядок исполнения.
    const editingGraph = req.body?.nodes !== undefined;
    if (plan.status !== "draft" && editingGraph) return reply.code(409).send({ error: "граф редактируется только у draft plan" });

    const sets: string[] = [];
    const values: unknown[] = [];
    if (req.body?.profile !== undefined) {
      const profile = String(req.body.profile).trim();
      if (!PROFILES.has(profile)) return reply.code(422).send({ error: "unknown collaboration profile" });
      sets.push("profile = ?");
      values.push(profile);
    }
    if (req.body?.rationale !== undefined) {
      const rationale = String(req.body.rationale).trim();
      if (rationale.length > 2000) return reply.code(400).send({ error: "rationale длиннее 2000 символов" });
      sets.push("rationale = ?");
      values.push(rationale);
    }
    // nodes/edges — только вместе, тем же parseGraph, что и при создании:
    // частичная правка графа (один node без своих edges) не имеет
    // однозначного смысла — проще прислать граф целиком, как и создаётся.
    let graph: { nodes: Node[]; edges: Edge[] } | null = null;
    if (req.body?.nodes !== undefined) {
      try { graph = parseGraph(req.body, task.id); } catch (error) { return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) }); }
    }
    if (!sets.length && !graph) return reply.code(422).send({ error: "нечего менять" });

    db.transaction(() => {
      if (sets.length) db.prepare(`UPDATE task_collaboration_plans SET ${sets.join(", ")} WHERE id = ?`).run(...values, plan.id);
      db.prepare("UPDATE task_collaboration_plan_nodes SET origin='owner' WHERE plan_id=? AND origin IN ('auto_template','linear_import','auto_preparation')").run(plan.id);
      if (graph) {
        const prior = db.prepare("SELECT slot_key,role_key,instructions,fulfills_json FROM task_collaboration_plan_nodes WHERE plan_id=?").all(plan.id) as Array<{slot_key:string;role_key:string;instructions:string|null;fulfills_json:string|null}>;
        db.prepare("DELETE FROM task_collaboration_plan_edges WHERE plan_id = ?").run(plan.id);
        db.prepare("DELETE FROM task_collaboration_plan_nodes WHERE plan_id = ?").run(plan.id);
        const insertNode = db.prepare("INSERT INTO task_collaboration_plan_nodes (id, plan_id, slot_key, role_key, required, expected_result, output_artifact_json, source_subtask_id, instructions, fulfills_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
        for (const node of graph.nodes) {
          const priorNode = prior.find(n=>n.slot_key===node.slot_key);
          const fulfills = node.fulfills === undefined ? parseFulfills(priorNode?.fulfills_json ?? null) : node.fulfills;
          const baseInstructions = node.instructions === undefined ? prior.find(n=>n.slot_key===node.slot_key && n.role_key===node.role_key)?.instructions ?? null : node.instructions;
          insertNode.run("tcpn_" + crypto.randomUUID(), plan.id, node.slot_key, node.role_key, node.required ? 1 : 0, node.expected_result, node.output_artifact === null ? null : JSON.stringify(node.output_artifact), node.source_subtask_id,
            withAssertionInstruction(baseInstructions, fulfills),
            fulfills.length ? JSON.stringify(fulfills) : null);
        }
        const insertEdge = db.prepare("INSERT INTO task_collaboration_plan_edges (id, plan_id, from_slot_key, to_slot_key, start_condition, artifact_key) VALUES (?, ?, ?, ?, ?, ?)");
        for (const edge of graph.edges) insertEdge.run("tcpe_" + crypto.randomUUID(), plan.id, edge.from_slot_key, edge.to_slot_key, normalizePlanStartCondition(edge.start_condition), edge.artifact_key);
      }
    })();
    logEvent({ taskId: task.id, actorId: req.userId, kind: "collaboration_plan_edited", field: `revision:${plan.revision}`, toValue: graph ? "graph+meta" : "meta" });
    return { plan: present(planForTask(task.id, plan.id)!) };
  });

  // Живой план (владелец 01.10.2026): правка операциями — и черновика, и
  // уже запущенного. Сданное и идущее не трогается; новые шаги запущенного
  // плана становятся подзадачами и стартуют сами, когда готовы.
  app.post<{
    Params: { id: string; planId: string };
    Body: { base_version?: unknown; ops?: unknown; reason?: unknown };
  }>("/api/tasks/:id/collaboration-plans/:planId/ops", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!mayManage(req.userId)) return reply.code(403).send({ error: "план правит владелец или оркестратор; роли — через свой шаг" });
    const task = getTaskForRead(req.params.id, req.userId);
    if (!task) return reply.code(404).send({ error: "Not found" });
    const plan = planForTask(task.id, req.params.planId);
    if (!plan) return reply.code(404).send({ error: "plan not found" });
    const base = req.body?.base_version;
    if (base !== undefined && base !== null && !Number.isInteger(base)) return reply.code(400).send({ error: "base_version — целое" });
    try {
      if(typeof req.body?.branch_snapshot==='string') {
        const edited=editBranchDraft(task.id,plan.id,req.body.branch_snapshot,req.body.ops as PlanOp[],req.userId);
        await afterLiveChange(edited.sourcePlanId,edited.sourceTaskId,req.userId);
        return {result:edited.result,plan:present(planForTask(task.id,plan.id)!)};
      }
      const result = applyPlanOps(plan.id, req.body?.ops as PlanOp[], { kind: "owner", id: req.userId }, {
        baseVersion: (base as number | null | undefined) ?? null,
        reason: typeof req.body?.reason === "string" ? req.body.reason : null,
      });
      await afterLiveChange(plan.id, task.id, req.userId);
      return { result, plan: present(planForTask(task.id, plan.id)!) };
    } catch (error) {
      return planOpFailure(reply, error);
    }
  });

  // Пауза миссии (владелец 05.11.2026): идущие шаги прерываются, новые не стартуют.
  // Снятие паузы запускает всё, что к этому моменту готово.
  for (const action of ["pause", "resume"] as const) {
    app.post<{ Params: { id: string; planId: string } }>(
      `/api/tasks/:id/collaboration-plans/:planId/${action}`,
      { preHandler: authOrApiToken },
      async (req: any, reply) => {
        if (!mayManage(req.userId)) return reply.code(403).send({ error: "паузу ставит владелец или оркестратор" });
        const task = getTaskForRead(req.params.id, req.userId);
        if (!task) return reply.code(404).send({ error: "Not found" });
        const plan = planForTask(task.id, req.params.planId);
        if (!plan) return reply.code(404).send({ error: "plan not found" });
        if (plan.status !== "approved") return reply.code(409).send({ error: "на паузу ставят только утверждённый план" });
        const pausing = action === "pause";
        if (pausing === !!plan.paused_at) return { plan: present(plan) };
        db.prepare("UPDATE task_collaboration_plans SET paused_at = ? WHERE id = ?").run(pausing ? new Date().toISOString() : null, plan.id);
        if (pausing) {
          const running = db.prepare("SELECT id FROM subtasks WHERE collaboration_plan_id = ? AND done = 0 AND agent_state IN ('in_progress','todo')").all(plan.id) as Array<{ id: string }>;
          for (const step of running) cancelSubtaskAttempt(step.id, "Пауза миссии", req.userId);
        }
        appendMissionEvent(task.id, { kind: pausing ? "mission_paused" : "mission_resumed", actor_id: req.userId, payload: {} });
        if (!pausing) await afterLiveChange(plan.id, task.id, req.userId);
        return { plan: present(planForTask(task.id, plan.id)!) };
      },
    );
  }

  // Предложение роли сверх лимита — решает владелец.
  for (const decision of ["approve", "reject"] as const) {
    app.post<{ Params: { id: string; planId: string; opId: string } }>(
      `/api/tasks/:id/collaboration-plans/:planId/proposals/:opId/${decision}`,
      { preHandler: authOrApiToken },
      async (req: any, reply) => {
        const owner = isOwner(req.userId);
        if (!owner && !isOrchestrator(req.userId)) return reply.code(403).send({ error: "по предложениям ролей решает владелец" });
        const task = getTaskForRead(req.params.id, req.userId);
        if (!task) return reply.code(404).send({ error: "Not found" });
        const plan = planForTask(task.id, req.params.planId);
        if (!plan) return reply.code(404).send({ error: "plan not found" });
        // Режим «Оркестратор»: в таком плане по предложениям ролей решает и он.
        if (!owner && plan.profile !== "orchestrated") return reply.code(403).send({ error: "по предложениям ролей решает владелец" });
        const owned = db.prepare("SELECT 1 FROM task_collaboration_plan_ops WHERE id = ? AND plan_id = ?").get(req.params.opId, plan.id);
        if (!owned) return reply.code(404).send({ error: "предложение не найдено" });
        try {
          const result = decidePlanProposal(req.params.opId, req.userId, decision === "approve");
          await afterLiveChange(plan.id, task.id, req.userId);
          return { result, plan: present(planForTask(task.id, plan.id)!) };
        } catch (error) {
          return planOpFailure(reply, error);
        }
      },
    );
  }

  // История плана: кто, что и зачем менял.
  app.get<{ Params: { id: string; planId: string } }>("/api/tasks/:id/collaboration-plans/:planId/history", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!mayManage(req.userId)) return reply.code(403).send({ error: "collaboration plan доступен владельцу или оркестратору" });
    const task = getTaskForRead(req.params.id, req.userId);
    if (!task) return reply.code(404).send({ error: "Not found" });
    const plan = planForTask(task.id, req.params.planId);
    if (!plan) return reply.code(404).send({ error: "plan not found" });
    return { history: planHistory(plan.id) };
  });

  // Роль достраивает план из своего идущего шага: нужен ещё шаг (add_step)
  // или, у QA/критика, доработка (rework). В пределах лимита — сразу, выше —
  // предложением владельцу.
  app.post<{
    Params: { id: string };
    Body: { kind?: unknown; role?: unknown; expected_result?: unknown; instructions?: unknown; reason?: unknown; after?: unknown; before?: unknown; defects?: unknown };
  }>("/api/subtasks/:id/plan-request", { preHandler: authOrApiToken }, async (req: any, reply) => {
    const step = db.prepare("SELECT id, task_id, collaboration_plan_id, plan_node_key, agent_id FROM subtasks WHERE id = ?")
      .get(req.params.id) as { id: string; task_id: string; collaboration_plan_id: string | null; plan_node_key: string | null; agent_id: string | null } | undefined;
    if (!step || !getTaskForRead(step.task_id, req.userId)) return reply.code(404).send({ error: "Not found" });
    if (!step.collaboration_plan_id || !step.plan_node_key) return reply.code(400).send({ error: "это не шаг плана совместной работы" });
    const node = db.prepare("SELECT role_key FROM task_collaboration_plan_nodes WHERE plan_id = ? AND slot_key = ?")
      .get(step.collaboration_plan_id, step.plan_node_key) as { role_key: string } | undefined;
    if (!node || roleUserId(node.role_key) !== req.userId) return reply.code(403).send({ error: "менять план можно только из своего шага" });
    const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : undefined);
    const kind = String(req.body?.kind ?? "add_step");
    if (!["add_step","request_help","rework"].includes(kind)) return reply.code(400).send({error:"kind: add_step | request_help | rework"});
    if (kind === "request_help" && req.body?.before !== undefined) return reply.code(400).send({error:"request_help сам добавляет помощника перед твоим шагом; before не задавай"});
    if (!String(req.body?.reason ?? "").trim()) return reply.code(400).send({error:"reason обязателен: зачем менять план"});
    const op: PlanOp = kind === "request_help"
      ? {op:"request_help",from_slot:step.plan_node_key,role_key:String(req.body?.role ?? ""),expected_result:String(req.body?.expected_result ?? ""),
          instructions:req.body?.instructions ? String(req.body.instructions) : undefined,after:list(req.body?.after)}
      : kind === "rework"
      ? { op: "rework", from_slot: step.plan_node_key, role_key: req.body?.role ? String(req.body.role) : undefined, defects: String(req.body?.defects ?? req.body?.expected_result ?? "") }
      : { op: "add_step", role_key: String(req.body?.role ?? ""), expected_result: String(req.body?.expected_result ?? ""),
          instructions: req.body?.instructions ? String(req.body.instructions) : undefined, after: list(req.body?.after), before: list(req.body?.before) };
    try {
      const result = applyPlanOps(step.collaboration_plan_id, [op], { kind: "role", id: req.userId, roleKey: node.role_key, slotKey: step.plan_node_key }, {
        reason: typeof req.body?.reason === "string" ? req.body.reason : null,
      });
      // Новые шаги стартуют после сдачи текущего (они ждут его), но шаг,
      // добавленный без зависимости от автора, может открыться сразу.
      await afterLiveChange(step.collaboration_plan_id, step.task_id, req.userId);
      const plan = db.prepare("SELECT * FROM task_collaboration_plans WHERE id = ?").get(step.collaboration_plan_id) as Plan;
      const view = present(plan);
      return {
        result,
        waiting_for_help: kind === "request_help" && result.status === "applied",
        plan: view.nodes.map((n) => ({ slot_key: n.slot_key, role: n.role_key, expected_result: n.expected_result, skipped: Boolean(n.skipped_at) })),
        edges: view.edges.map((e) => `${e.from_slot_key} → ${e.to_slot_key}`),
      };
    } catch (error) {
      return planOpFailure(reply, error);
    }
  });

  // Явный отказ от черновика — владелец решил «нет, не план, одного
  // исполнителя хватит» БЕЗ того, чтобы попутно его запускать (это уже
  // делает PATCH ready_for_pickup=true, dispatch.ts). Раньше единственный
  // способ погасить draft — начать раздачу; отдельного «просто отклонить»
  // не было вообще.
  app.delete<{ Params: { id: string; planId: string } }>("/api/tasks/:id/collaboration-plans/:planId", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!isOwner(req.userId) && !isOrchestrator(req.userId)) return reply.code(403).send({ error: "collaboration plan отклоняет владелец" });
    const task = getTaskForRead(req.params.id, req.userId);
    if (!task) return reply.code(404).send({ error: "Not found" });
    const plan = planForTask(task.id, req.params.planId);
    if (!plan) return reply.code(404).send({ error: "plan not found" });
    if (plan.status !== "draft") return reply.code(409).send({ error: "отклонить можно только draft plan" });
    db.prepare("UPDATE task_collaboration_plans SET status = 'superseded' WHERE id = ?").run(plan.id);
    logEvent({ taskId: task.id, actorId: req.userId, kind: "collaboration_plan_declined", field: `revision:${plan.revision}`, toValue: plan.profile });
    return { ok: true };
  });

  // MAK-67: явное действие владельца — создать план из одного шага и
  // сразу стартовать. Проходит при ЛЮБОМ режиме приёма («Система»
  // включена или нет) — это ручка владельца, не системный допуск. По
  // семантике то же, что и POST /api/tasks/:id/run, но идёт через
  // план: карточка получает видимый узел, отдельную ветку роли, журнал
  // плана и обычный сценарий проверки. Используется владельцем, когда
  // он хочет видеть шаги (а не просто «запустить»), и как общая точка
  // входа для остальных запусков, которые будут переведены на
  // `startSingleExecutorPlan()` в MAK-68.
  app.post<{
    Params: { id: string };
    Body: { role_key?: unknown; expected_result?: unknown; rationale?: unknown };
  }>("/api/tasks/:id/single-executor-plan", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!isOwner(req.userId)) return reply.code(403).send({ error: "явный запуск плана из одного шага доступен только владельцу" });
    const task = getTaskForRead(req.params.id, req.userId);
    if (!task) return reply.code(404).send({ error: "Not found" });
    const roleKey = String(req.body?.role_key ?? "").trim();
    if (!roleKey) return reply.code(400).send({ error: "нужно поле role_key" });
    const expected = req.body?.expected_result === undefined ? undefined : String(req.body.expected_result);
    const rationale = req.body?.rationale === undefined ? undefined : String(req.body.rationale);
    const outcome = await startSingleExecutorPlan(task.id, req.userId, {
      roleKey,
      expectedResult: expected,
      rationale,
      system: false,
    });
    if (!outcome.ok) return reply.code(outcome.code).send({ error: outcome.error });
    return reply.code(201).send({ plan_id: outcome.planId, subtask_id: outcome.subtaskId, run_id: outcome.runId });
  });

  /**
   * Контракт ассерций карточки (01.11.2026). «Готово» определено ДО работы:
   * список проверяемых утверждений с указанием, чем проверять и какие
   * доказательства обязательны. Работа (узел плана) закрывает ассерцию полем
   * `fulfills`; инвариант — ровно одна работа на ассерцию, проверяется при
   * утверждении плана.
   *
   * Запись контракта — владелец или оркестратор. Роль-исполнитель контракт не
   * пишет: это утверждение о готовности, то есть слово владельца.
   */
  app.get<{ Params: { id: string } }>("/api/tasks/:id/mission-assertions", { preHandler: authOrApiToken }, async (req: any, reply) => {
    const task = getTaskForRead(req.params.id, req.userId);
    if (!task) return reply.code(404).send({ error: "Not found" });
    return { assertions: missionAssertions(task.id), outcome: missionOutcome(task.id) };
  });

  app.post<{ Params: { id: string }; Body: { assertions?: unknown } }>("/api/tasks/:id/mission-assertions", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!isOwner(req.userId) && !isOrchestrator(req.userId)) return reply.code(403).send({ error: "контракт ассерций пишет владелец или оркестратор" });
    const task = getTaskForWrite(req.params.id, req.userId);
    if (!task) return reply.code(404).send({ error: "Not found" });
    let written;
    try {
      written = replaceMissionAssertions(task.id, req.body?.assertions);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
    appendMissionEvent(task.id, { kind: "contract_replaced", actor_id: req.userId, payload: { count: written.length } });
    logEvent({ taskId: task.id, actorId: req.userId, kind: "mission_assertions_replaced", field: String(written.length) });
    return { assertions: written, outcome: missionOutcome(task.id) };
  });

  /**
   * Навыки миссии. Роль уже умеет писать навыки в свою папку — здесь они
   * попадают в реестр миссии, чтобы у них был срок жизни: при закрытии
   * карточки навыки уходят в архив и перестают влиять на будущие задачи
   * той же роли.
   */
  app.get<{ Params: { id: string } }>("/api/tasks/:id/mission-skills", { preHandler: authOrApiToken }, async (req: any, reply) => {
    const task = getTaskForRead(req.params.id, req.userId);
    if (!task) return reply.code(404).send({ error: "Not found" });
    return { skills: missionSkills(task.id) };
  });

  app.post<{ Params: { id: string }; Body: { role?: unknown; name?: unknown; description?: unknown; body?: unknown; source_slot?: unknown } }>("/api/tasks/:id/mission-skills", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!isOwner(req.userId) && !isOrchestrator(req.userId)) return reply.code(403).send({ error: "навык миссии пишет владелец или оркестратор" });
    const task = getTaskForWrite(req.params.id, req.userId);
    if (!task) return reply.code(404).send({ error: "Not found" });
    let skill;
    try {
      skill = registerMissionSkill(task.id, {
        role: String(req.body?.role ?? ""),
        name: String(req.body?.name ?? ""),
        description: String(req.body?.description ?? ""),
        body: req.body?.body === undefined ? null : String(req.body.body),
        sourceSlot: req.body?.source_slot === undefined || req.body?.source_slot === null ? null : String(req.body.source_slot),
      });
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : String(error) });
    }
    return reply.code(201).send({ skill });
  });

  app.delete<{ Params: { id: string }; Body: { role?: unknown; name?: unknown } }>("/api/tasks/:id/mission-skills", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!isOwner(req.userId) && !isOrchestrator(req.userId)) return reply.code(403).send({ error: "навык миссии снимает владелец или оркестратор" });
    const task = getTaskForWrite(req.params.id, req.userId);
    if (!task) return reply.code(404).send({ error: "Not found" });
    const role = String(req.body?.role ?? "").trim();
    const name = String(req.body?.name ?? "").trim();
    if (!role || !name) return reply.code(400).send({ error: "нужны role и name навыка" });
    const released = releaseMissionSkill(task.id, role, name);
    if (!released) return reply.code(404).send({ error: "навык не найден или уже снят" });
    return { released: `${role}/${name}` };
  });

  /**
   * Журнал миссии: кто какие ассерции проверял, что упало, какая доработка
   * открылась. Append-only, читается как есть.
   */
  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>("/api/tasks/:id/mission-events", { preHandler: authOrApiToken }, async (req: any, reply) => {
    const task = getTaskForRead(req.params.id, req.userId);
    if (!task) return reply.code(404).send({ error: "Not found" });
    const limit = Number(req.query?.limit ?? 200) || 200;
    return { events: missionLog(task.id, limit) };
  });

  /**
   * Покрытие контракта планом — сухая проверка перед утверждением: что не
   * покрыто и что заявлено лишнее. Тот же расчёт, что и гейт approve, но
   * без отказа — чтобы владелец видел дыру до нажатия.
   */
  app.get<{ Params: { id: string; planId: string } }>("/api/tasks/:id/collaboration-plans/:planId/assertion-coverage", { preHandler: authOrApiToken }, async (req: any, reply) => {
    const task = getTaskForRead(req.params.id, req.userId);
    if (!task) return reply.code(404).send({ error: "Not found" });
    const plan = planForTask(task.id, req.params.planId);
    if (!plan) return reply.code(404).send({ error: "plan not found" });
    return assertionCoverage(plan.id);
  });
}
