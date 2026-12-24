// Журнал Visor для владельца: все проверки, их поводы и решения.
// Ответ — только владельцу; агенты и роли сюда не допускаются.
import type { FastifyInstance } from "fastify";
import { authOrApiToken } from "../auth.js";
import { isOwner } from "../access.js";
import { listVisorJournal } from "../runtime/visorStore.js";
import type { Review } from "../lib/visorReview.js";

const day = (value: unknown): string | undefined =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}(?:[T ].*)?$/.test(value)
    ? value
    : undefined;

export function registerVisorRoutes(app: FastifyInstance): void {
  app.get("/api/visor/journal", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!isOwner(req.userId)) {
      return reply.code(403).send({ error: "журнал Visor доступен только владельцу" });
    }
    const from = day(req.query?.from);
    const to = day(req.query?.to);
    const rawLimit = Number(req.query?.limit ?? 500);
    const limit = Number.isFinite(rawLimit) ? Math.min(5000, Math.max(1, Math.floor(rawLimit))) : 500;
    const all = listVisorJournal(from, to);
    const byRole: Record<string, number> = {};
    const byDecision: Record<string, number> = {};
    let warnings = 0;
    let critical = 0;
    let atRunEnd = 0;
    const entries = all.slice(-limit).map((row) => {
      let review: Review = { summary: "", findings: [], rejected: [] };
      try { review = JSON.parse(row.review_json) as Review; } catch { /* повреждённая строка видна как пустая */ }
      byRole[row.role_id] = (byRole[row.role_id] ?? 0) + 1;
      const decision = row.decision ?? "без решения";
      byDecision[decision] = (byDecision[decision] ?? 0) + 1;
      warnings += review.findings?.filter((f) => f.severity === "warning").length ?? 0;
      critical += review.findings?.filter((f) => f.severity === "critical").length ?? 0;
      if (row.at_run_end) atRunEnd++;
      return {
        id: row.id,
        created_at: row.created_at,
        run_id: row.run_id,
        chat_id: row.chat_id,
        role_id: row.role_id,
        task_id: row.task_id,
        subtask_id: row.subtask_id,
        reason: row.reason,
        at_run_end: Boolean(row.at_run_end),
        sequence: row.sequence,
        decision: row.decision,
        question_id: row.question_id,
        review,
      };
    });
    return {
      total: all.length,
      returned: entries.length,
      stats: { by_role: byRole, by_decision: byDecision, warnings, critical, at_run_end: atRunEnd },
      entries,
    };
  });
}
