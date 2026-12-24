import db from "../db.js";
import type { BackgroundJob, BackgroundJobState } from "./backgroundJobs.js";

export type StoredBackgroundJob = {
  job: BackgroundJob;
  buffer: string;
  lastOutputAt: number | null;
  reportedAt: string | null;
};

type Row = {
  id: string; role: string; task_id: string | null; chat_id: string | null;
  worktree_key: string; machine_id: string; cwd: string; command: string;
  description: string | null; state: string; exit_code: number | null;
  started_at: number; finished_at: number | null; duration_ms: number | null;
  bytes: number; truncated: number; tail: string; buffer: string;
  last_output_at: number | null; reported_at: string | null;
};

export function persistBackgroundJob(job: BackgroundJob, buffer: string): void {
  db.prepare(`INSERT INTO background_jobs
    (id, role, task_id, chat_id, worktree_key, machine_id, cwd, command, description,
     state, exit_code, started_at, finished_at, duration_ms, bytes, truncated, tail, buffer,
     last_output_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
      role=excluded.role, task_id=excluded.task_id, chat_id=excluded.chat_id,
      worktree_key=excluded.worktree_key, machine_id=excluded.machine_id, cwd=excluded.cwd,
      command=excluded.command, description=excluded.description, state=excluded.state,
      exit_code=excluded.exit_code, started_at=excluded.started_at, finished_at=excluded.finished_at,
      duration_ms=excluded.duration_ms, bytes=excluded.bytes, truncated=excluded.truncated,
      tail=excluded.tail, buffer=excluded.buffer, last_output_at=excluded.last_output_at,
      updated_at=datetime('now')`)
    .run(job.id, job.role, job.taskId ?? null, job.chatId ?? null, job.worktreeKey,
      job.machineId, job.cwd, job.command, job.description ?? null, job.state,
      job.exitCode, job.startedAt || 0, job.finishedAt, job.durationMs, job.bytes,
      job.truncated ? 1 : 0, job.tail, buffer, job.lastActivityAt ?? null);
}

export function loadBackgroundJobs(): StoredBackgroundJob[] {
  // Модуль импортируется до runMigrations(): на свежей базе таблицы ещё нет.
  let rows: Row[];
  try { rows = db.prepare("SELECT * FROM background_jobs ORDER BY started_at DESC").all() as Row[]; }
  catch { return []; }
  return rows.map((r) => ({
    job: {
      id: r.id, role: r.role, taskId: r.task_id ?? undefined, chatId: r.chat_id ?? undefined,
      worktreeKey: r.worktree_key, machineId: r.machine_id, cwd: r.cwd, command: r.command,
      ...(r.description ? { description: r.description } : {}),
      state: r.state as BackgroundJobState, stage: "", exitCode: r.exit_code,
      startedAt: r.started_at, finishedAt: r.finished_at, durationMs: r.duration_ms,
      bytes: r.bytes, truncated: !!r.truncated, tail: r.tail, lastLine: null,
      lastActivityAt: r.last_output_at ?? (r.started_at || null), progressPercent: null,
    },
    buffer: r.buffer,
    lastOutputAt: r.last_output_at,
    reportedAt: r.reported_at,
  }));
}

export function backgroundJobReported(id: string): boolean {
  try {
    const row = db.prepare("SELECT reported_at FROM background_jobs WHERE id=?").get(id) as { reported_at: string | null } | undefined;
    return !!row?.reported_at;
  } catch { return false; }
}

export function markBackgroundJobReported(id: string): void {
  try {
    db.prepare("UPDATE background_jobs SET reported_at=datetime('now'), updated_at=datetime('now') WHERE id=?").run(id);
  } catch { /* журнал не должен мешать */ }
}

export function pruneBackgroundJobs(days = 7): void {
  try {
    db.prepare("DELETE FROM background_jobs WHERE updated_at < datetime('now', ?)").run(`-${days} days`);
  } catch { /* лучшая попытка */ }
}
