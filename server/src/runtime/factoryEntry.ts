// Единая точка запуска фабрики для ручного пути владельца (MAK-409, этап 2).
//
// После отказа от автозапуска без шаблона (20.12.2026) остались только
// ручные входы — /run исполнителя и критики. Они передают шаблон явно и
// больше не знают про активные запуски и идемпотентность. Новые записи в
// task_collaboration_plans / role_run_jobs этот путь не создаёт.

import crypto from "node:crypto";
import db from "../db.js";
import { logEvent } from "../agentState.js";
import {
  FactoryStoreError,
  getFactoryRun,
  listFactoryRuns,
  startFactoryRun,
} from "../lib/factoryStore.js";
import { FactoryValidationError } from "../lib/factoryTemplateSchema.js";
import type { FactoryRun, FactoryRunStatus } from "../lib/factoryTypes.js";

export type FactoryEntry = "manual-executor" | "manual-reviewer";

export const ACTIVE_FACTORY_RUN_STATUSES: readonly FactoryRunStatus[] = [
  "queued",
  "running",
  "blocked",
  "waiting_owner",
];

export interface StartTaskFactoryInput {
  taskId: string;
  entry: FactoryEntry;
  actorId: string | null;
  manualStart?: boolean;
  system?: boolean;
  template?: string;
  input?: Record<string, unknown>;
  idempotencyKey?: string | null;
}

export type StartTaskFactoryOutcome =
  | { ok: true; reason: "started"; taskId: string; runId: string; template: string }
  | {
      ok: false;
      reason: "active" | "skipped" | "failed";
      code?: number;
      error: string;
      runId?: string;
    };

/** Активный (незавершённый) запуск фабрики по карточке, если он есть. */
export function getActiveFactoryRun(taskId: string): FactoryRun | null {
  const runs = listFactoryRuns({ taskId, limit: 20 });
  return runs.find((r) => ACTIVE_FACTORY_RUN_STATUSES.includes(r.status)) ?? null;
}

export function getLatestFactoryRun(taskId: string): FactoryRun | null {
  return listFactoryRuns({ taskId, limit: 1 })[0] ?? null;
}

/** Шаблон задаёт вызывающий: автоматического выбора пресета по режиму нет
 *  (встроенные пресеты удалены коммитом d7c3fcb7, решения владельца 20.12.2026). */
function templateForEntry(input: StartTaskFactoryInput): string | null {
  const template = typeof input.template === "string" ? input.template.trim() : "";
  return template || null;
}

/**
 * Запустить фабричный прогон карточки для старого входа. Ничего не бросает:
 * возвращает результат, который вызывающий превращает в HTTP-ответ/лог.
 */
export async function startTaskFactory(input: StartTaskFactoryInput): Promise<StartTaskFactoryOutcome> {
  const taskId = String(input.taskId ?? "").trim();
  if (!taskId) return { ok: false, reason: "failed", code: 400, error: "taskId обязателен" };
  const task = db
    .prepare(
      "SELECT id, title, status, archived_at FROM tasks WHERE id = ?",
    )
    .get(taskId) as
    | {
        id: string;
        title: string;
        status: string;
        archived_at: string | null;
      }
    | undefined;
  if (!task) return { ok: false, reason: "failed", code: 404, error: `задача ${taskId} не найдена` };
  if (task.archived_at) return { ok: false, reason: "skipped", code: 409, error: "задача в архиве" };
  if (task.status !== "active") {
    return { ok: false, reason: "skipped", code: 409, error: `задача не активна (${task.status})` };
  }
  const active = getActiveFactoryRun(taskId);
  if (active) {
    return {
      ok: false,
      reason: "active",
      code: 409,
      error: "карточка уже исполняется фабрикой",
      runId: active.id,
    };
  }
  const template = templateForEntry(input);
  if (!template) {
    return { ok: false, reason: "failed", code: 400, error: "шаблон не выбран: передайте template" };
  }
  const idempotencyKey =
    input.idempotencyKey && input.idempotencyKey.trim()
      ? input.idempotencyKey.trim()
      : `${taskId}:${input.entry}:${crypto.randomUUID()}`;
  const runInput: Record<string, unknown> = {
    entry: input.entry,
    mode: input.entry === "manual-reviewer" ? "reviewer" : "executor",
    manual_start: input.manualStart === true,
    system: input.system === true,
    actor_id: input.actorId,
    ...(input.input ?? {}),
  };
  try {
    const { run, created } = startFactoryRun({
      slug: template,
      input: runInput,
      taskId,
      idempotencyKey,
      createdBy: input.actorId,
    });
    if (created) {
      logEvent({
        taskId,
        actorId: input.actorId,
        kind: "run_requested",
        field: "factory",
        toValue: template,
      });
    }
    return { ok: true, reason: "started", taskId, runId: run.id, template };
  } catch (error) {
    if (error instanceof FactoryStoreError) {
      return {
        ok: false,
        reason: error.statusCode === 404 ? "failed" : "skipped",
        code: error.statusCode,
        error: error.message,
      };
    }
    if (error instanceof FactoryValidationError) {
      return { ok: false, reason: "failed", code: 400, error: error.message };
    }
    return {
      ok: false,
      reason: "failed",
      code: 500,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Последний запуск по карточке + короткий снимок (для совместимого taskExecutionState). */
export function factoryRunSummary(runId: string): FactoryRun | null {
  return getFactoryRun(runId);
}
