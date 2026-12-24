import { legacyTaskWorkEnabled, legacyTaskMessage } from "../../lib/legacyTaskPolicy.js";
// Хранилище расписания — теперь в самой карточке задачи (владелец 05.12.2026).
//
// Решение: рутина и задача — один механизм. Расписание живёт полями карточки
// (tasks.routine_*), а не отдельной таблицей task_schedules. Карточка-шаблон —
// обычная задача: её видят в списке, правят в форме задачи; планировщик по
// расписанию создаёт из неё ВХОЖДЕНИЯ (обычные карточки, которые сразу уходят
// в конвейер роли). Вхождения помнят, из какого шаблона пришли
// (tasks.routine_origin_task_id).
//
// История запусков остаётся в schedule_runs: schedule_id теперь = id карточки-
// шаблона. UNIQUE(schedule_id, run_at) — инвариант идемпотентности: повторный
// обход планировщика в то же окно не создаёт вторую карточку.
//
// Миграция 250_task_routine переносит старые строки task_schedules в задачи,
// сохраняя id (значит, и ссылки schedule_runs / current_task_id).

import crypto from "node:crypto";
import db from "../../db.js";
import { logEvent } from "../../agentState.js";
import { localDateParts, type ScheduleRule, type ScheduleRuleKind } from "./rules.js";
import { criticApproved } from "../../lib/criticApproved.js";

export type ScheduleStatus = "active" | "paused" | "finished";
export type RunStatus = "created" | "skipped" | "failed" | "error";

/** Шаблон вхождения: что переносим в новую карточку при запуске. */
export interface TaskPayload {
  title: string;
  description?: string | null;
  /** Явный профиль штатного collaboration template; null — без плана. */
  plan_profile?: string | null;
  requires_reviewer_review?: boolean | null;
  needs_research?: boolean | null;
  /** Роль-исполнитель расписания (ключ роли); null — план или ручной запуск. */
  assignee_id?: string | null;
}

export interface ScheduleRow {
  id: string;
  title: string;
  /** Шаблон вхождения, собирается из полей самой карточки. */
  task_payload: string;
  description: string | null;
  project_id: string | null;
  plan_profile: string | null;
  role_key: string | null;
  priority: number | null;
  duration_min: number | null;
  requires_reviewer_review: number | null;
  needs_research: number | null;
  rule_kind: ScheduleRuleKind;
  rule_expr: string | null;
  time_local: string;
  timezone: string;
  next_run_at: string | null;
  last_run_at: string | null;
  status: ScheduleStatus;
  catch_up: number;
  overlap_policy: "skip" | "allow";
  current_task_id: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface ScheduleRunRow {
  id: string;
  schedule_id: string;
  run_at: string;
  task_id: string | null;
  status: RunStatus;
  detail: string | null;
  created_at: string;
}

const uid = () => crypto.randomUUID();

/** UTC-строка в формате, который понимает SQLite и JS. */
export function toUtcIso(date: Date): string {
  return date.toISOString();
}

export function parseUtc(value: string | null | undefined): Date | null {
  if (!value) return null;
  const d = new Date(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Карточка с расписанием. Единственный источник — tasks. */
const SELECT_SCHEDULE = `
  SELECT t.id, t.title, t.description, t.project_id, t.routine_plan_profile AS plan_profile, t.routine_role_key AS role_key,
         t.priority, t.duration_min, t.requires_reviewer_review, t.needs_research,
         t.routine_rule_kind AS rule_kind, t.routine_rule_expr AS rule_expr,
         t.routine_time_local AS time_local, t.routine_timezone AS timezone,
         t.routine_next_run_at AS next_run_at, t.routine_last_run_at AS last_run_at,
         t.routine_status AS status, t.routine_catch_up AS catch_up,
         t.routine_overlap_policy AS overlap_policy,
         t.routine_current_task_id AS current_task_id,
         t.created_at, t.updated_at, t.creator_id AS created_by
    FROM tasks t
   WHERE t.routine_rule_kind IS NOT NULL AND t.routine_rule_kind <> ''`;

/** Метки шаблона по id — имена для контракта клиента. */
function presentPayload(row: ScheduleRow): TaskPayload {
  return {
    title: row.title,
    description: row.description,
    plan_profile: row.plan_profile,
    // роль-исполнитель расписания (viewTask_payload.assignee_id) — только
    // из колонки: исполнителя на карточке владелец убрал 01.12.2026.
    assignee_id: row.role_key,
    requires_reviewer_review: row.requires_reviewer_review === 1,
    needs_research: row.needs_research === 1,
  };
}

function withPayload(row: ScheduleRow): ScheduleRow {
  return { ...row, task_payload: JSON.stringify(presentPayload(row)) };
}

export function listSchedules(): ScheduleRow[] {
  if (!legacyTaskWorkEnabled()) return [];
  return (
    db.prepare(`${SELECT_SCHEDULE} ORDER BY t.created_at DESC, t.id`).all() as ScheduleRow[]
  ).map(withPayload);
}

export function getSchedule(id: string): ScheduleRow | undefined {
  const row = db.prepare(`${SELECT_SCHEDULE} AND t.id = ?`).get(id) as ScheduleRow | undefined;
  return row ? withPayload(row) : undefined;
}

export function getScheduleByTitle(title: string): ScheduleRow | undefined {
  const row = db
    .prepare(`${SELECT_SCHEDULE} AND t.title = ? ORDER BY t.created_at DESC LIMIT 1`)
    .get(title) as ScheduleRow | undefined;
  return row ? withPayload(row) : undefined;
}

/** Поля карточки, которые учитывает расписание. */
function routineColumns(rule: ScheduleRule, nextRunAt: Date | null, input: {
  catchUp: boolean;
  overlapPolicy: "skip" | "allow";
}) {
  return {
    routine_rule_kind: rule.kind,
    routine_rule_expr: rule.expr ?? null,
    routine_time_local: rule.timeLocal,
    routine_timezone: rule.timezone,
    routine_next_run_at: nextRunAt ? toUtcIso(nextRunAt) : null,
    routine_status: "active",
    routine_catch_up: input.catchUp ? 1 : 0,
    routine_overlap_policy: input.overlapPolicy,
  } as const;
}

/**
 * Расписание на существующей карточке. Если taskId не передан — заводится
 * новая карточка-шаблон. Возвращает карточку расписания (то есть задачу).
 */
export function createSchedule(input: {
  title: string;
  taskPayload: TaskPayload;
  rule: ScheduleRule;
  nextRunAt: Date | null;
  catchUp: boolean;
  overlapPolicy: "skip" | "allow";
  createdBy: string;
  taskId?: string | null;
}): ScheduleRow {
  if (!legacyTaskWorkEnabled()) throw new Error(legacyTaskMessage);
  const cols = routineColumns(input.rule, input.nextRunAt, input);
  const payload = input.taskPayload;
  const planProfile = payload.plan_profile ?? null;
  const roleKey = (payload.assignee_id as string | null | undefined) ?? null;

  if (input.taskId) {
    const existing = db.prepare("SELECT id FROM tasks WHERE id = ?").get(input.taskId);
    if (!existing) throw new Error("Карточка для расписания не найдена");
    db.prepare(
      `UPDATE tasks SET routine_rule_kind = ?, routine_rule_expr = ?, routine_time_local = ?,
              routine_timezone = ?, routine_next_run_at = ?, routine_status = ?,
              routine_catch_up = ?, routine_overlap_policy = ?, routine_plan_profile = ?,
              routine_role_key = ?,
              updated_at = datetime('now')
        WHERE id = ?`,
    ).run(
      cols.routine_rule_kind,
      cols.routine_rule_expr,
      cols.routine_time_local,
      cols.routine_timezone,
      cols.routine_next_run_at,
      cols.routine_status,
      cols.routine_catch_up,
      cols.routine_overlap_policy,
      planProfile,
      roleKey,
      input.taskId,
    );
    return getSchedule(input.taskId)!;
  }

  const id = uid();
  db.prepare(
    `INSERT INTO tasks
       (id, title, description, creator_id,
        requires_reviewer_review, needs_research, ready_for_pickup,
        routine_rule_kind, routine_rule_expr, routine_time_local, routine_timezone,
        routine_next_run_at, routine_status, routine_catch_up, routine_overlap_policy,
        routine_plan_profile, routine_role_key)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    payload.title || input.title,
    payload.description ?? null,
    input.createdBy,
    payload.requires_reviewer_review === false ? 0 : 1,
    payload.needs_research ? 1 : 0,
    cols.routine_rule_kind,
    cols.routine_rule_expr,
    cols.routine_time_local,
    cols.routine_timezone,
    cols.routine_next_run_at,
    cols.routine_status,
    cols.routine_catch_up,
    cols.routine_overlap_policy,
    planProfile,
    roleKey,
  );
  // Метки в учётной записи рутины не хранятся (владелец 07.12.2026): в карточку
  // переносится задание, а теги/проект/приоритет задаёт сама карточка.
  return getSchedule(id)!;
}

export function updateSchedule(
  id: string,
  patch: {
    title?: string;
    taskPayload?: TaskPayload;
    rule?: ScheduleRule;
    nextRunAt?: Date | null;
    status?: ScheduleStatus;
    catchUp?: boolean;
    overlapPolicy?: "skip" | "allow";
  },
): ScheduleRow | undefined {
  const existing = db.prepare(`${SELECT_SCHEDULE} AND t.id = ?`).get(id) as ScheduleRow | undefined;
  if (!existing) return undefined;
  const cols = routineColumns(patch.rule ?? {
    kind: existing.rule_kind,
    expr: existing.rule_expr,
    timeLocal: existing.time_local,
    timezone: existing.timezone,
    anchor: localDateParts(parseUtc(existing.created_at) ?? new Date(), existing.timezone),
  }, patch.nextRunAt === undefined ? parseUtc(existing.next_run_at) : patch.nextRunAt, {
    catchUp: patch.catchUp === undefined ? existing.catch_up === 1 : patch.catchUp,
    overlapPolicy: patch.overlapPolicy ?? existing.overlap_policy,
  });
  const payload = patch.taskPayload;
  db.prepare(
    `UPDATE tasks SET title = ?, description = COALESCE(?, description),
            routine_rule_kind = ?, routine_rule_expr = ?, routine_time_local = ?,
            routine_timezone = ?, routine_next_run_at = ?, routine_status = ?,
            routine_catch_up = ?, routine_overlap_policy = ?,
            routine_plan_profile = CASE WHEN ? THEN ? ELSE routine_plan_profile END,
            routine_role_key = CASE WHEN ? THEN ? ELSE routine_role_key END,
            updated_at = datetime('now')
      WHERE id = ?`,
  ).run(
    patch.title ?? existing.title,
    payload && payload.description !== undefined ? payload.description : null,
    cols.routine_rule_kind,
    cols.routine_rule_expr,
    cols.routine_time_local,
    cols.routine_timezone,
    cols.routine_next_run_at,
    patch.status ?? cols.routine_status,
    cols.routine_catch_up,
    cols.routine_overlap_policy,
    payload ? 1 : 0,
    payload ? payload.plan_profile ?? null : null,
    payload ? 1 : 0,
    payload ? payload.assignee_id ?? null : null,
    id,
  );
  return getSchedule(id);
}

/**
 * Снять расписание с карточки. Сама карточка остаётся: владелец 05.12.2026 —
 * удаление расписания не удаляет задачу и уже созданные вхождения.
 */
export function deleteSchedule(id: string): boolean {
  const changes = db
    .prepare(
      `UPDATE tasks SET routine_rule_kind = NULL, routine_rule_expr = NULL,
              routine_next_run_at = NULL, routine_status = NULL, routine_plan_profile = NULL,
              updated_at = datetime('now')
        WHERE id = ? AND routine_rule_kind IS NOT NULL`,
    )
    .run(id).changes;
  return changes > 0;
}

export function markScheduleRun(
  id: string,
  patch: { lastRunAt?: Date | null; nextRunAt?: Date | null; currentTaskId?: string | null },
): void {
  const existing = getSchedule(id);
  if (!existing) return;
  db.prepare(
    `UPDATE tasks SET routine_last_run_at = ?, routine_next_run_at = ?, routine_current_task_id = ?,
            updated_at = datetime('now')
      WHERE id = ?`,
  ).run(
    patch.lastRunAt === undefined ? existing.last_run_at : patch.lastRunAt ? toUtcIso(patch.lastRunAt) : null,
    patch.nextRunAt === undefined ? existing.next_run_at : patch.nextRunAt ? toUtcIso(patch.nextRunAt) : null,
    patch.currentTaskId === undefined ? existing.current_task_id : patch.currentTaskId,
    id,
  );
}

/**
 * Слоты, занятые в ЭТОМ процессе.
 *
 * Слот занимается ДО создания карточки (это и даёт идемпотентность), и
 * между «заняли слот» и «появилась карточка» есть окно. Если в этом окне
 * процесс упал, в истории остаётся запись «создана» без карточки — а
 * карточки нет.
 *
 * Память процесса — то, что отличает такой брошенный слот от живого
 * запуска, идущего прямо сейчас (в том числе в соседнем проходе
 * планировщика). После перезапуска сервера память пуста, и брошенный слот
 * виден как чужой.
 */
const liveSlots = new Set<string>();

const slotKey = (scheduleId: string, runAt: string) => `${scheduleId}|${runAt}`;

/**
 * Занять слот запуска. UNIQUE(schedule_id, run_at) гасит повтор: если слот
 * уже занят (второй проход планировщика в то же окно), created=false — и
 * вторая карточка не создаётся.
 *
 * Дальше результат запуска пишется updateRun в ту же строку.
 */
export function claimRun(input: {
  scheduleId: string;
  runAt: Date;
}): { created: boolean; row?: ScheduleRunRow } {
  const id = uid();
  const runAt = toUtcIso(input.runAt);
  const key = slotKey(input.scheduleId, runAt);
  try {
    db.prepare(
      `INSERT INTO schedule_runs (id, schedule_id, run_at, task_id, status, detail, created_at)
       VALUES (?, ?, ?, NULL, 'created', 'запуск', datetime('now'))`,
    ).run(id, input.scheduleId, runAt);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes("UNIQUE")) throw error;
    const row = db
      .prepare("SELECT * FROM schedule_runs WHERE schedule_id = ? AND run_at = ?")
      .get(input.scheduleId, runAt) as ScheduleRunRow | undefined;
    if (row && !row.task_id && row.status === "created" && !liveSlots.has(key)) {
      // Слот занят, карточки нет, и в этом процессе он не в работе —
      // значит, его оставил упавший процесс. Честная запись — ошибка
      // запуска, а не «создана» (D5).
      db.prepare(
        `UPDATE schedule_runs
            SET status = 'failed', detail = 'запуск прерван: карточка не создана'
          WHERE id = ?`,
      ).run(row.id);
      row.status = "failed";
      row.detail = "запуск прерван: карточка не создана";
    }
    return { created: false, row };
  }
  liveSlots.add(key);
  const row = db.prepare("SELECT * FROM schedule_runs WHERE id = ?").get(id) as ScheduleRunRow;
  return { created: true, row };
}

/** Дописать результат запуска в занятый слот. */
export function updateRun(input: {
  scheduleId: string;
  runAt: Date;
  status: RunStatus;
  detail?: string | null;
  taskId?: string | null;
}): void {
  db.prepare(
    `UPDATE schedule_runs
        SET status = ?, detail = ?, task_id = COALESCE(?, task_id)
      WHERE schedule_id = ? AND run_at = ?`,
  ).run(input.status, input.detail ?? null, input.taskId ?? null, input.scheduleId, toUtcIso(input.runAt));
  // Слот отработал — он больше не «в работе».
  liveSlots.delete(slotKey(input.scheduleId, toUtcIso(input.runAt)));
}

export function listRuns(scheduleId: string, limit = 50): ScheduleRunRow[] {
  return db
    .prepare(
      "SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY run_at DESC LIMIT ?",
    )
    .all(scheduleId, limit) as ScheduleRunRow[];
}

export function countRuns(scheduleId: string): number {
  return (
    db.prepare("SELECT COUNT(*) AS n FROM schedule_runs WHERE schedule_id = ?").get(scheduleId) as {
      n: number;
    }
  ).n;
}

/**
 * Порог «слот брошен»: 10 минут. Планировщик ходит раз в 5 минут; за это
 * время создание карточки обязано закончиться. Живой запуск отличаем по
 * памяти процесса в claimRun.
 */
export const INTERRUPTED_RUN_AFTER_MS = 10 * 60_000;

/**
 * Чинит брошенные записи запуска: помечает их ошибкой запуска.
 *
 * Отличаем от нормальной картины по двум признакам: у успешного запуска
 * есть task_id, а незавершённый старше порога (значит, он не «прямо сейчас»).
 */
export function repairInterruptedRuns(
  olderThanMs: number = INTERRUPTED_RUN_AFTER_MS,
): number {
  const rows = db
    .prepare(
      `SELECT id, schedule_id, run_at FROM schedule_runs
        WHERE status = 'created' AND task_id IS NULL
          AND CAST(strftime('%s', created_at) AS INTEGER)
              < CAST(strftime('%s', 'now') AS INTEGER) - ?`,
    )
    .all(Math.round(olderThanMs / 1000)) as Array<{
    id: string;
    schedule_id: string;
    run_at: string;
  }>;
  const update = db.prepare(
    `UPDATE schedule_runs
        SET status = 'failed', detail = 'запуск прерван: карточка не создана'
      WHERE id = ?`,
  );
  let fixed = 0;
  for (const row of rows) {
    // Живой запуск этого процесса не трогаем: он ещё в работе.
    if (liveSlots.has(slotKey(row.schedule_id, row.run_at))) continue;
    update.run(row.id);
    fixed += 1;
  }
  return fixed;
}

/** Экземпляр расписания ещё открыт? (для overlap_policy=skip). */
export function currentInstanceOpen(schedule: ScheduleRow): boolean {
  if (!schedule.current_task_id) return false;
  const task = db
    .prepare("SELECT status FROM tasks WHERE id = ?")
    .get(schedule.current_task_id) as { status?: string } | undefined;
  if (!task) return false;
  return task.status === "active";
}

export function parsePayload(row: ScheduleRow): TaskPayload {
  try {
    const parsed = JSON.parse(row.task_payload);
    return parsed && typeof parsed === "object" ? (parsed as TaskPayload) : { title: row.title };
  } catch {
    return { title: row.title };
  }
}

export function ruleOf(row: ScheduleRow, anchor: { year: number; month: number; day: number }): ScheduleRule {
  return {
    kind: row.rule_kind,
    expr: row.rule_expr,
    timeLocal: row.time_local,
    timezone: row.timezone,
    // Якорь — дата создания карточки в её зоне. Явный день правила (день
    // недели или число месяца) главнее якоря — это учитывает
    // ruleMatchesDate.
    anchor,
  };
}

/** Дата-якорь для «раз в неделю»/«раз в месяц» — местная дата создания. */
export function anchorFromCreatedAt(row: ScheduleRow): { year: number; month: number; day: number } {
  const created = parseUtc(row.created_at) ?? new Date();
  return localDateParts(created, row.timezone);
}

export function logScheduleEvent(
  taskId: string | null,
  actorId: string | null,
  kind: string,
  field?: string,
  toValue?: string,
): void {
  if (!taskId) return;
  logEvent({ taskId, actorId, kind, field: field ?? null, toValue: toValue ?? null });
}

/**
 * Вхождение расписания, работа которого одобрена, закрывается само.
 *
 * Иначе карточка навсегда остаётся «на проверке»: она висит во «Входящих»
 * и требует внимания владельца, а следующий запуск пропускается с причиной
 * «прошлый экземпляр не закрыт» (владелец 29.10.2026). Закрываем только то,
 * что действительно сделано: работа одобрена критиком.
 */
export function closeApprovedInstances(): number {
  const rows = db
    .prepare(
      `SELECT routine_current_task_id AS task_id FROM tasks
        WHERE routine_rule_kind IS NOT NULL AND routine_status = 'active'
          AND routine_current_task_id IS NOT NULL`,
    )
    .all() as { task_id: string }[];
  let closed = 0;
  for (const row of rows) {
    const task = db
      .prepare("SELECT status FROM tasks WHERE id = ?")
      .get(row.task_id) as { status?: string } | undefined;
    if (!task || task.status !== "active") continue;
    if (!criticApproved(row.task_id)) continue;
    const done = db
      .prepare(
        `UPDATE tasks SET status = 'completed', agent_state = NULL,
                completed_at = datetime('now'), updated_at = datetime('now')
          WHERE id = ? AND status = 'active'`,
      )
      .run(row.task_id);
    if (done.changes > 0) {
      closed += 1;
      logEvent({
        taskId: row.task_id,
        actorId: null,
        kind: "state_changed",
        field: "status",
        fromValue: "active",
        toValue: "completed",
      });
    }
  }
  return closed;
}
