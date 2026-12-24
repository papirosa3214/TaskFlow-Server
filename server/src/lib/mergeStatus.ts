// Статус слияния карточки — как у pull request на GitHub (владелец 20.11.2026):
// зелёный «сливается», потом фиолетовый «влито в main на GitHub»; красный —
// слияние не прошло. Считается по базе, без git на каждый запрос списка.
import db from "../db.js";
import { liveRepo, gitOrNull, worktreesDisabled } from "./worktree/paths.js";

export type MergeStatus = "merging" | "merged" | "problem" | null;

/** Выражение для SELECT по таблице tasks с алиасом t. */
export const MERGE_STATUS_SQL = `(CASE
  WHEN t.merged_on_github_at IS NOT NULL THEN 'merged'
  WHEN (SELECT state FROM worktree_merge_queue WHERE task_id = t.id) IN ('conflict','test_failed','blocked_dirty_main','dirty_worktree') THEN 'problem'
  WHEN t.merged_at IS NOT NULL OR (SELECT state FROM worktree_merge_queue WHERE task_id = t.id) IN ('queued','running') THEN 'merging'
  ELSE NULL END)`;

export function mergeStatusFor(taskId: string): MergeStatus {
  try { confirmGithubMerges(); } catch { /* без git статус считается по базе */ }
  const row = db.prepare(`SELECT ${MERGE_STATUS_SQL} AS s FROM tasks t WHERE t.id = ?`).get(taskId) as { s: MergeStatus } | undefined;
  return row?.s ?? null;
}

/** Слияние отправлено на GitHub: результат прохода pushMainToHosts. */
export function markMergedOnGithub(taskId: string, results: Array<{ remote: string; state: string }>): void {
  if (!results.some((r) => r.remote === "github" && (r.state === "pushed" || r.state === "in_sync"))) return;
  db.prepare("UPDATE tasks SET merged_on_github_at = datetime('now') WHERE id = ? AND merged_on_github_at IS NULL").run(taskId);
}

let lastConfirm = 0;
/**
 * Дозаполнить отметку для слитых карточек, чей main дошёл до GitHub позже
 * (повторная отправка сторожем). Проверка по локальному github/main, без сети;
 * не чаще раза в 30 секунд.
 */
export function confirmGithubMerges(now = Date.now(), live?: string): number {
  if (now - lastConfirm < 30_000 || worktreesDisabled()) return 0;
  lastConfirm = now;
  const rows = db.prepare(
    "SELECT id, merged_into_commit AS sha FROM tasks WHERE merged_at IS NOT NULL AND merged_on_github_at IS NULL AND merged_into_commit IS NOT NULL LIMIT 50",
  ).all() as Array<{ id: string; sha: string }>;
  if (!rows.length) return 0;
  const repo = live ?? liveRepo();
  let done = 0;
  for (const row of rows) {
    if (gitOrNull(repo, ["merge-base", "--is-ancestor", row.sha, "github/main"], 10_000) === null) continue;
    db.prepare("UPDATE tasks SET merged_on_github_at = datetime('now') WHERE id = ?").run(row.id);
    done++;
  }
  return done;
}

export function resetMergeConfirmThrottleForTests(): void { lastConfirm = 0; }
