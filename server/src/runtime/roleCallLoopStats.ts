// Журнал вызовов для сторожа однообразных ходов (roleCallLoopGuard.ts).
// Считаем по role_tool_audit: сколько вызовов, сколько из них разведка и
// сколько настоящих отказов. Окно — от начала хода (attempt_started_at) и не
// больше двух часов: шаг, который висит дольше, всё равно остановит sweeper.

import db from "../db.js";
import { isResearchTool, type CallLoopStats } from "./roleCallLoopGuard.js";

/** Ошибки, которые не вина роли: они не признак топтания. */
const SERVICE_ERROR_CODES = new Set([
  "STEERING_REFUSAL",
  "CHAT_RUN_STALE",
  "CHAT_PLAN_CLOSED",
  "PLANNING_REFUSAL",
  "TOOL_NOT_CONNECTED",
]);

export function readCallLoopStats(itemId: string): Omit<CallLoopStats, "limit"> {
  const rows = db
    .prepare(
      `SELECT tool, outcome, COALESCE(error_code,'') AS code
         FROM role_tool_audit
        WHERE COALESCE(subtask_id, task_id) = ?
          AND created_at >= datetime('now', '-2 hours')`,
    )
    .all(itemId) as { tool: string; outcome: string; code: string }[];

  let research = 0;
  let errors = 0;
  for (const row of rows) {
    if (row.outcome === "error" && !SERVICE_ERROR_CODES.has(row.code)) errors += 1;
    if (isResearchTool(row.tool)) research += 1;
  }
  return { calls: rows.length, research, errors };
}
