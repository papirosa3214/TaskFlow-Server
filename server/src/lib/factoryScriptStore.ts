// Транзакционный доступ к журналу шагов скрипта фабрики (этап 1).
//
// Журнал append-only: строки добавляются по ключу (run_id, step_id), после
// вставки step_id и input_hash неизменяемы, output_json успешного шага тоже.
// Меняются только статус, аренда шага и диагностические поля. Уникальный
// индекс (run_id, step_id) в миграции 284 и есть ключ идемпотентности:
// повторная вставка того же шага ничего не делает.

import crypto from "node:crypto";
import db from "../db.js";
import type {
  FactoryScriptStep,
  FactoryScriptStepKind,
  FactoryScriptStepStatus,
} from "./factoryScriptTypes.js";

const uid = (prefix: string) => `${prefix}_${crypto.randomUUID()}`;

type ScriptStepRow = {
  id: string;
  run_id: string;
  node_run_id: string | null;
  seq: number;
  step_id: string;
  kind: string;
  status: string;
  attempt: number;
  input_json: string;
  input_hash: string;
  output_json: string | null;
  error: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  available_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
};

function parseJson<T>(text: string | null, fallback: T): T {
  if (typeof text !== "string" || !text.trim()) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export function mapScriptStep(row: ScriptStepRow): FactoryScriptStep {
  return {
    id: row.id,
    run_id: row.run_id,
    node_run_id: row.node_run_id ?? null,
    seq: Number(row.seq),
    step_id: row.step_id,
    kind: row.kind as FactoryScriptStepKind,
    status: row.status as FactoryScriptStepStatus,
    attempt: Number(row.attempt),
    input: parseJson<Record<string, unknown>>(row.input_json, {}),
    input_hash: row.input_hash,
    output: row.output_json === null ? null : parseJson<unknown>(row.output_json, null),
    error: row.error ?? null,
    lease_owner: row.lease_owner ?? null,
    lease_expires_at: row.lease_expires_at ?? null,
    available_at: row.available_at ?? null,
    started_at: row.started_at ?? null,
    finished_at: row.finished_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function rowById(id: string): ScriptStepRow | null {
  return (db.prepare("SELECT * FROM factory_script_steps WHERE id = ?").get(id) as ScriptStepRow | undefined) ?? null;
}

export function getScriptStepById(id: string): FactoryScriptStep | null {
  const row = rowById(id);
  return row ? mapScriptStep(row) : null;
}

export function getScriptStep(runId: string, stepId: string): FactoryScriptStep | null {
  const row = db
    .prepare("SELECT * FROM factory_script_steps WHERE run_id = ? AND step_id = ?")
    .get(runId, stepId) as ScriptStepRow | undefined;
  return row ? mapScriptStep(row) : null;
}

export function listScriptSteps(runId: string): FactoryScriptStep[] {
  return (
    db
      .prepare("SELECT * FROM factory_script_steps WHERE run_id = ? ORDER BY seq ASC, rowid ASC")
      .all(runId) as ScriptStepRow[]
  ).map(mapScriptStep);
}

export function listOpenScriptSteps(runId: string): FactoryScriptStep[] {
  return (
    db
      .prepare(
        "SELECT * FROM factory_script_steps WHERE run_id = ? AND status IN ('pending','running','waiting') ORDER BY seq ASC, rowid ASC",
      )
      .all(runId) as ScriptStepRow[]
  ).map(mapScriptStep);
}

export interface InsertScriptStepInput {
  runId: string;
  nodeRunId?: string | null;
  seq: number;
  stepId: string;
  kind: FactoryScriptStepKind;
  input: Record<string, unknown>;
  inputHash: string;
  status?: Extract<FactoryScriptStepStatus, "pending" | "waiting">;
  output?: unknown;
  availableAt?: string | null;
}

/**
 * Вставить шаг журнала. Идемпотентно по (run_id, step_id): при повторе
 * возвращается уже существующая строка с inserted=false.
 */
export function insertScriptStep(input: InsertScriptStepInput): { step: FactoryScriptStep; inserted: boolean } {
  const id = uid("fss");
  const info = db
    .prepare(
      `INSERT INTO factory_script_steps
         (id, run_id, node_run_id, seq, step_id, kind, status, input_json, input_hash, output_json, available_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id, step_id) DO NOTHING`,
    )
    .run(
      id,
      input.runId,
      input.nodeRunId ?? null,
      Math.max(1, Math.floor(input.seq)),
      input.stepId,
      input.kind,
      input.status ?? "pending",
      JSON.stringify(input.input ?? {}),
      input.inputHash,
      input.output === undefined ? null : JSON.stringify(input.output),
      input.availableAt ?? null,
    );
  const step = getScriptStep(input.runId, input.stepId);
  if (!step) throw new Error(`шаг журнала ${input.stepId} не сохранился`);
  return { step, inserted: info.changes === 1 };
}

/**
 * Захватить шаг в аренду: pending или running с протухшей арендой →
 * running. Возвращает false, если шаг держит живая чужая аренда.
 */
export function claimScriptStep(input: { id: string; owner: string; leaseSeconds: number }): boolean {
  const leaseSeconds = Math.max(2, Math.floor(input.leaseSeconds));
  return (
    db
      .prepare(
        `UPDATE factory_script_steps
            SET status = 'running',
                lease_owner = ?,
                lease_expires_at = datetime('now', ?),
                attempt = attempt + CASE WHEN status = 'running' THEN 1 ELSE 0 END,
                started_at = COALESCE(started_at, datetime('now')),
                updated_at = datetime('now')
          WHERE id = ?
            AND (status = 'pending'
                 OR (status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at <= datetime('now'))))`,
      )
      .run(input.owner, `+${leaseSeconds} seconds`, input.id).changes === 1
  );
}

export function renewScriptStepLease(input: { id: string; owner: string; leaseSeconds: number }): boolean {
  const leaseSeconds = Math.max(2, Math.floor(input.leaseSeconds));
  return (
    db
      .prepare(
        `UPDATE factory_script_steps
            SET lease_expires_at = datetime('now', ?), updated_at = datetime('now')
          WHERE id = ? AND status = 'running' AND lease_owner = ?`,
      )
      .run(`+${leaseSeconds} seconds`, input.id, input.owner).changes === 1
  );
}

/** Успех шага: output фиксируется один раз и дальше не переписывается. */
export function completeScriptStep(input: { id: string; output: unknown }): FactoryScriptStep | null {
  const info = db
    .prepare(
      `UPDATE factory_script_steps
          SET status = 'succeeded',
              output_json = ?,
              error = NULL,
              lease_owner = NULL,
              lease_expires_at = NULL,
              finished_at = datetime('now'),
              updated_at = datetime('now')
        WHERE id = ? AND status IN ('running','waiting')`,
    )
    .run(JSON.stringify(input.output ?? null), input.id);
  if (info.changes !== 1) return null;
  const row = rowById(input.id);
  return row ? mapScriptStep(row) : null;
}

export function failScriptStep(input: { id: string; error: string }): FactoryScriptStep | null {
  const info = db
    .prepare(
      `UPDATE factory_script_steps
          SET status = 'failed',
              error = ?,
              lease_owner = NULL,
              lease_expires_at = NULL,
              finished_at = datetime('now'),
              updated_at = datetime('now')
        WHERE id = ? AND status = 'running'`,
    )
    .run(input.error.slice(0, 4000), input.id);
  if (info.changes !== 1) return null;
  const row = rowById(input.id);
  return row ? mapScriptStep(row) : null;
}

/** Вернуть шаг в очередь без потери журнала: аренда снимается, шаг снова
 *  доступен следующей попытке (пауза wait, чужой воркер, отмена прогона). */
export function releaseScriptStep(input: { id: string; owner: string }): boolean {
  const info = db
    .prepare(
      `UPDATE factory_script_steps
          SET status = 'pending',
              lease_owner = NULL,
              lease_expires_at = NULL,
              updated_at = datetime('now')
        WHERE id = ? AND status = 'running' AND lease_owner = ?`,
    )
    .run(input.id, input.owner);
  return info.changes === 1;
}

/** Шаг ждёт внешнего события (ответ владельца) или срока wait. */
export function markScriptStepWaiting(input: {
  id: string;
  output?: unknown;
  availableAt?: string | null;
}): FactoryScriptStep | null {
  const info = db
    .prepare(
      `UPDATE factory_script_steps
          SET status = 'waiting',
              output_json = COALESCE(?, output_json),
              available_at = COALESCE(?, available_at),
              lease_owner = NULL,
              lease_expires_at = NULL,
              updated_at = datetime('now')
        WHERE id = ? AND status = 'running'`,
    )
    .run(
      input.output === undefined ? null : JSON.stringify(input.output),
      input.availableAt ?? null,
      input.id,
    );
  if (info.changes !== 1) return null;
  const row = rowById(input.id);
  return row ? mapScriptStep(row) : null;
}

/**
 * Ответить на шаг ask: waiting → succeeded с ответом в output_json. Вызывается
 * из ветки ответа владельца (сейчас — тестами и будущей обвязкой вопросов).
 */
export function resolveScriptAskStep(input: {
  runId: string;
  stepId: string;
  answer: unknown;
}): FactoryScriptStep | null {
  const info = db
    .prepare(
      `UPDATE factory_script_steps
          SET status = 'succeeded',
              output_json = ?,
              error = NULL,
              finished_at = datetime('now'),
              updated_at = datetime('now')
        WHERE run_id = ? AND step_id = ? AND status = 'waiting'`,
    )
    .run(JSON.stringify(input.answer ?? null), input.runId, input.stepId);
  if (info.changes !== 1) return null;
  return getScriptStep(input.runId, input.stepId);
}

/** Отмена запуска: незавершённые шаги закрываются cancelled. */
export function cancelOpenScriptSteps(runId: string): number {
  return db
    .prepare(
      `UPDATE factory_script_steps
          SET status = 'cancelled',
              lease_owner = NULL,
              lease_expires_at = NULL,
              finished_at = datetime('now'),
              updated_at = datetime('now')
        WHERE run_id = ? AND status IN ('pending','running','waiting')`,
    )
    .run(runId).changes;
}

/** Диагностическое состояние скрипта (источник истины — журнал шагов). */
export function setScriptRunState(runId: string, state: Record<string, unknown> | null): void {
  db.prepare("UPDATE factory_runs SET script_state_json = ?, updated_at = datetime('now') WHERE id = ?").run(
    state === null ? null : JSON.stringify(state),
    runId,
  );
}

export function getScriptRunState(runId: string): Record<string, unknown> | null {
  const row = db.prepare("SELECT script_state_json FROM factory_runs WHERE id = ?").get(runId) as
    | { script_state_json: string | null }
    | undefined;
  return parseJson<Record<string, unknown> | null>(row?.script_state_json ?? null, null);
}
