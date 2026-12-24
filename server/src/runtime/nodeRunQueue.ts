// Durable-очередь узлов фабрики (MAK-408): атомарный claim с арендой,
// продление аренды, завершение попытки, ретраи с backoff и восстановление
// протухших аренд после рестарта. Только SQL над factory_node_runs и события
// узла; переходы по графу — в factoryRunner.

import crypto from "node:crypto";
import db from "../db.js";
import {
  getFactoryRun,
  getNodeRunRowRaw,
  listRunNodes,
  mapFactoryNodeRun,
  recordFactoryEvent,
} from "../lib/factoryStore.js";
import type { FactoryNodeKind, FactoryNodeRun, FactoryRun, FactoryRunNode } from "../lib/factoryTypes.js";

/** Пауза перед следующей попыткой: 2с, 8с, 30с, дальше 30с. */
export function factoryRetryDelaySeconds(attempt: number): number {
  const steps = [2, 8, 30];
  return steps[Math.min(Math.max(0, attempt - 1), steps.length - 1)];
}

/** Сколько попыток даёт узел (config.max_attempts / config.retry.max_attempts; по умолчанию 3). */
export function nodeMaxAttempts(config: Record<string, unknown>): number {
  const direct = typeof config?.max_attempts === "number" ? config.max_attempts : undefined;
  const nested = config?.retry && typeof config.retry === "object"
    ? (config.retry as Record<string, unknown>).max_attempts
    : undefined;
  const value = direct ?? (typeof nested === "number" ? nested : undefined);
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : 3;
}

export interface ClaimedNode {
  nodeRun: FactoryNodeRun;
  run: FactoryRun;
  node: FactoryRunNode;
}

/**
 * Забрать следующий готовый узел в работу (lease). kinds — какие виды узлов
 * может исполнить этот воркер: без исполнителя узлы skill/worker остаются в
 * очереди до подключения их рантайма (этап 2).
 */
export function claimNextNodeRun(input: {
  workerId: string;
  leaseSeconds?: number;
  kinds?: readonly FactoryNodeKind[];
}): ClaimedNode | null {
  const leaseSeconds = Math.max(2, Math.floor(input.leaseSeconds ?? 120));
  const kinds = input.kinds && input.kinds.length ? input.kinds : null;
  const claim = db.transaction(() => {
    const kindFilter = kinds
      ? `AND n.kind IN (${kinds.map(() => "?").join(",")})`
      : "";
    const params: unknown[] = [...(kinds ?? [])];
    const candidate = db
      .prepare(
        `SELECT nr.id
           FROM factory_node_runs nr
           JOIN factory_runs r ON r.id = nr.run_id
           JOIN factory_nodes n ON n.run_id = nr.run_id AND n.node_key = nr.node_key
          WHERE nr.status = 'queued'
            AND nr.available_at <= datetime('now')
            AND r.status IN ('queued', 'running')
            ${kindFilter}
          ORDER BY nr.available_at ASC, nr.created_at ASC, nr.rowid ASC
          LIMIT 1`,
      )
      .get(...params) as { id: string } | undefined;
    if (!candidate) return null;
    const rowBefore = getNodeRunRowRaw(candidate.id);
    if (!rowBefore) return null;
    const runBefore = getFactoryRun(rowBefore.run_id);
    if (!runBefore) return null;
    const updated = db
      .prepare(
        `UPDATE factory_node_runs
            SET status = 'running',
                worker_id = ?,
                lease_owner = ?,
                lease_expires_at = datetime('now', ?),
                started_at = COALESCE(started_at, datetime('now')),
                finished_at = NULL,
                updated_at = datetime('now')
          WHERE id = ? AND status = 'queued' AND available_at <= datetime('now')`,
      )
      .run(input.workerId, input.workerId, `+${leaseSeconds} seconds`, candidate.id);
    if (updated.changes !== 1) return null;
    const wasQueued = runBefore.status === "queued";
    db.prepare(
      `UPDATE factory_runs
          SET status = CASE WHEN status = 'queued' THEN 'running' ELSE status END,
              started_at = COALESCE(started_at, datetime('now')),
              updated_at = datetime('now')
        WHERE id = ? AND status IN ('queued', 'running')`,
    ).run(rowBefore.run_id);
    if (wasQueued) {
      recordFactoryEvent(runBefore.task_id, null, runBefore.id, "factory.run.started", { status: "running" });
    }
    recordFactoryEvent(runBefore.task_id, null, runBefore.id, "factory.node.started", {
      node_key: rowBefore.node_key,
      attempt: rowBefore.attempt,
      worker_id: input.workerId,
    });
    const nodeRun = mapFactoryNodeRun(getNodeRunRowRaw(candidate.id)!);
    const run = getFactoryRun(rowBefore.run_id)!;
    const node = listRunNodes(rowBefore.run_id).find((n) => n.node_key === rowBefore.node_key);
    if (!node) return null;
    return { nodeRun, run, node };
  });
  return claim();
}

export function renewNodeRunLease(input: {
  nodeRunId: string;
  workerId: string;
  leaseSeconds?: number;
}): boolean {
  const leaseSeconds = Math.max(2, Math.floor(input.leaseSeconds ?? 120));
  return (
    db
      .prepare(
        `UPDATE factory_node_runs
            SET lease_expires_at = datetime('now', ?), updated_at = datetime('now')
          WHERE id = ? AND status = 'running' AND lease_owner = ?`,
      )
      .run(`+${leaseSeconds} seconds`, input.nodeRunId, input.workerId).changes === 1
  );
}

/**
 * Вернуть текущую попытку в очередь с отложенным сроком, не увеличивая номер
 * попытки: так script-v2 переживает wait, не считая его провалом. Следующий
 * claim подхватит её после available_at и продолжит скрипт по журналу шагов.
 */
export function requeueNodeRunAttempt(input: {
  nodeRunId: string;
  workerId: string;
  delaySeconds?: number;
}): boolean {
  const delay = Math.max(0, Math.floor(input.delaySeconds ?? 0));
  return (
    db
      .prepare(
        `UPDATE factory_node_runs
            SET status = 'queued',
                available_at = datetime('now', ?),
                lease_owner = NULL,
                lease_expires_at = NULL,
                worker_id = NULL,
                finished_at = NULL,
                updated_at = datetime('now')
          WHERE id = ? AND status = 'running' AND lease_owner = ?`,
      )
      .run(`+${delay} seconds`, input.nodeRunId, input.workerId).changes === 1
  );
}

export type NodeAttemptOutcome = "succeeded" | "blocked" | "skipped";

/** Завершить попытку терминальным статусом (успех/блокировка/пропуск). */
export function completeNodeRunAttempt(input: {
  nodeRunId: string;
  workerId: string;
  status: NodeAttemptOutcome;
  output: unknown;
  error?: string | null;
}): FactoryNodeRun | null {
  const result = db.transaction(() => {
    const row = getNodeRunRowRaw(input.nodeRunId);
    if (!row || row.status !== "running" || row.lease_owner !== input.workerId) return null;
    const run = getFactoryRun(row.run_id);
    if (!run) return null;
    db.prepare(
      `UPDATE factory_node_runs
          SET status = ?, output_json = ?, error = ?, finished_at = datetime('now'),
              lease_owner = NULL, lease_expires_at = NULL, worker_id = NULL, updated_at = datetime('now')
        WHERE id = ? AND status = 'running' AND lease_owner = ?`,
    ).run(input.status, JSON.stringify(input.output ?? null), input.error ?? null, row.id, input.workerId);
    const detail: Record<string, unknown> = {
      node_key: row.node_key,
      attempt: row.attempt,
      status: input.status,
    };
    const output = (input.output ?? {}) as Record<string, unknown>;
    if (typeof output.summary === "string") detail.summary = output.summary;
    if (input.error) detail.error = input.error;
    const kind =
      input.status === "succeeded"
        ? "factory.node.succeeded"
        : input.status === "blocked"
          ? "factory.node.blocked"
          : "factory.node.skipped";
    recordFactoryEvent(run.task_id, null, run.id, kind, detail);
    return mapFactoryNodeRun(getNodeRunRowRaw(row.id)!);
  })();
  return result;
}

export interface FailAttemptResult {
  outcome: "retry" | "failed";
  runId: string;
  nodeKey: string;
  attempt: number;
  nextAttempt?: number;
  retryDelaySeconds?: number;
}

function failAttemptRow(row: {
  id: string;
  run_id: string;
  node_key: string;
  task_id: string | null;
  attempt: number;
  input_json: string | null;
}, errorMessage: string, actorId: string | null, retryDelaySeconds?: number): FailAttemptResult {
  const run = getFactoryRun(row.run_id);
  const node = listRunNodes(row.run_id).find((n) => n.node_key === row.node_key);
  const maxAttempts = nodeMaxAttempts(node?.config ?? {});
  const message = errorMessage.slice(0, 1000);
  const delay = Math.max(0, Math.floor(retryDelaySeconds ?? factoryRetryDelaySeconds(row.attempt)));
  db.prepare(
    `UPDATE factory_node_runs
        SET status = 'failed', error = ?, output_json = NULL, finished_at = datetime('now'),
            lease_owner = NULL, lease_expires_at = NULL, worker_id = NULL, updated_at = datetime('now')
      WHERE id = ?`,
  ).run(message, row.id);
  if (row.attempt < maxAttempts) {
    const nextAttempt = row.attempt + 1;
    const nextId = `fnr_${crypto.randomUUID()}`;
    const available = `+${delay} seconds`;
    db.prepare(
      `INSERT INTO factory_node_runs
         (id, run_id, node_key, task_id, attempt, status, input_json, available_at)
       VALUES (?, ?, ?, ?, ?, 'queued', ?, datetime('now', ?))`,
    ).run(nextId, row.run_id, row.node_key, row.task_id, nextAttempt, row.input_json ?? "{}", available);
    if (run) {
      recordFactoryEvent(run.task_id, actorId, run.id, "factory.node.failed", {
        node_key: row.node_key,
        attempt: row.attempt,
        error: message,
        retrying: true,
        next_attempt: nextAttempt,
        retry_in_sec: delay,
      });
    }
    return {
      outcome: "retry",
      runId: row.run_id,
      nodeKey: row.node_key,
      attempt: row.attempt,
      nextAttempt,
      retryDelaySeconds: delay,
    };
  }
  if (run) {
    recordFactoryEvent(run.task_id, actorId, run.id, "factory.node.failed", {
      node_key: row.node_key,
      attempt: row.attempt,
      error: message,
      retrying: false,
    });
  }
  return { outcome: "failed", runId: row.run_id, nodeKey: row.node_key, attempt: row.attempt };
}

/**
 * Отметить провал попытки: если попытки не исчерпаны — создать следующую
 * попытку в очереди с backoff; иначе оставить failed. Вызывающий после
 * outcome='failed' двигает граф (advanceRun).
 */
export function failNodeRunAttempt(input: {
  nodeRunId: string;
  workerId: string;
  error: unknown;
  retryDelaySeconds?: number;
}): FailAttemptResult | null {
  const message = input.error instanceof Error ? input.error.message : String(input.error);
  return db.transaction(() => {
    const row = getNodeRunRowRaw(input.nodeRunId);
    if (!row || row.status !== "running" || row.lease_owner !== input.workerId) return null;
    return failAttemptRow(row, message, null, input.retryDelaySeconds);
  })();
}

/**
 * Протухшие аренды: попытка считается проваленной («аренда истекла»), дальше
 * по общим правилам — ретрай или final failed. Возвращает runId, которые
 * нужно продвинуть (advanceRun), чтобы skipped/failed разошлись по графу.
 */
export function expireNodeRunLeases(): string[] {
  const runIds = new Set<string>();
  db.transaction(() => {
    const expired = db
      .prepare(
        `SELECT id FROM factory_node_runs
          WHERE status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= datetime('now')`,
      )
      .all() as Array<{ id: string }>;
    for (const item of expired) {
      const row = getNodeRunRowRaw(item.id);
      if (!row || row.status !== "running") continue;
      const result = failAttemptRow(row, "аренда истекла: воркер не завершил узел вовремя", null);
      runIds.add(result.runId);
    }
  })();
  return [...runIds];
}
