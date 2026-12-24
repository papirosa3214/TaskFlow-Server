import type { FastifyInstance } from "fastify";
import type Database from "better-sqlite3";

// 23.12.2026: TaskFlow conversations and factories no longer create cards.
// A restart with this explicit flag is a compatibility rollback only. Old
// rows are retained; do not silently turn the old system back on at runtime.
export function legacyTaskWorkEnabled(): boolean {
  return process.env.TASKFLOW_LEGACY_TASKS_ENABLED === "1";
}
export const legacyTaskCode = "legacy_task_work_retired";
export const legacyTaskMessage = "Карточки задач и планы совместной работы отключены. Используйте обычный тред, вызовы субагентов или самостоятельный запуск фабрики; расписания — через рутины Hermes.";

const retiredPaths = [
  /^\/api\/(?:tasks|subtasks|schedules|task-intake|collaboration-plans|dispatch)(?:\/|$)/,
  /^\/api\/(?:ai\/structure-draft|seed)(?:\/|$)/,
  /^\/api\/integrations\/linear\/(?:preview|import|autoimport|sync)(?:\/|$)/,
  /^\/api\/factories\/[^/]+\/runs\/?$/,
];
export function isLegacyTaskMutation(method: string, route: string): boolean {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method.toUpperCase())) return false;
  return retiredPaths.some(pattern => pattern.test(route.split("?")[0]));
}

/** Backstop for direct INSERTs, including paths not going through HTTP.
 * TEMP triggers are connection-local: no data migration or permanent schema
 * change, no impact on historical reads, and no removal of existing rows. */
export function installLegacyTaskGuard(db: Pick<Database.Database, "exec">) {
  for (const table of ["tasks", "task_collaboration_plans", "task_collaboration_plan_ops", "role_run_jobs"]) {
    const trigger = `retired_${table}_insert`;
    db.exec(`DROP TRIGGER IF EXISTS temp.${trigger}`);
    if (!legacyTaskWorkEnabled()) {
      db.exec(`CREATE TEMP TRIGGER ${trigger} BEFORE INSERT ON main.${table}
        BEGIN SELECT RAISE(ABORT, '${legacyTaskCode}'); END`);
    }
  }
}

export function registerLegacyTaskGuard(app: FastifyInstance) {
  app.addHook("onRequest", async (req, reply) => {
    if (!legacyTaskWorkEnabled() && isLegacyTaskMutation(req.method, req.routeOptions.url ?? req.url)) {
      return reply.code(410).send({ error: legacyTaskMessage, code: legacyTaskCode });
    }
  });
}

const retiredTools = new Set([
  "taskflow_create_task", "taskflow_project_tasks", "taskflow_set_task_labels", "taskflow_suggest_subtasks",
  "taskflow_structure_dictation", "taskflow_task_summary", "taskflow_work_start", "taskflow_review_result", "taskflow_review_code",
]);
export function legacyTaskToolVisible(name: string): boolean {
  return legacyTaskWorkEnabled() || !retiredTools.has(name);
}
