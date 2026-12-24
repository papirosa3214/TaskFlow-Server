// Чтение реестра исполнения владельцем (§8, этап 5): что сейчас идёт и чем
// закончилось. Только чтение — запуск и остановка живут в своих маршрутах.
//
// Зачем отдельный маршрут: до него «идёт ли работа» владелец видел только по
// живой ленте, а после перезапуска — вообще никак. Реестр отвечает по базе,
// поэтому ответ не зависит от того, помнит ли процесс свои ходы.
import type { FastifyInstance } from "fastify";
import { authOrApiToken } from "../auth.js";
import { isOwner } from "../access.js";
import { activeRuns, queryRuns, registryReady, runsOfTask, type RunKind } from "../lib/runRegistry.js";

const KINDS: RunKind[] = ["chat", "role_call", "task", "background", "subagent"];

function runView(run: ReturnType<typeof queryRuns>[number]) {
  return {
    id: run.id,
    kind: run.kind,
    status: run.status,
    chat_id: run.chat_id,
    task_id: run.task_id,
    role_id: run.role_id,
    session_id: run.session_id,
    attempt_id: run.attempt_id,
    discussion_id: run.discussion_id,
    trigger_message_id: run.trigger_message_id,
    reply_message_id: run.reply_message_id,
    stop_reason: run.stop_reason,
    attempts: run.attempts,
    started_at: run.started_at,
    finished_at: run.finished_at,
    created_at: run.created_at,
    updated_at: run.updated_at,
  };
}

/** Одна фраза о состоянии: владелец читает её в списке, не разбирая поля. */
function statusLine(run: ReturnType<typeof runView>): string {
  const who = [run.role_id, run.task_id ? `карточка ${run.task_id}` : null, run.chat_id ? `чат ${run.chat_id}` : null]
    .filter(Boolean).join(" · ");
  const where = who ? ` — ${who}` : "";
  switch (run.status) {
    case "pending": return `готовится${where}`;
    case "running": return `работает${where}`;
    case "waiting": return `ждёт ответа${where}${run.stop_reason ? `: ${run.stop_reason}` : ""}`;
    case "completed": return `завершено${where}`;
    case "failed": return `прервано${where}${run.stop_reason ? `: ${run.stop_reason}` : ""}`;
    case "cancelled": return `отменено${where}${run.stop_reason ? `: ${run.stop_reason}` : ""}`;
  }
}

export function registerRunsRoutes(app: FastifyInstance): void {
  app.get<{ Querystring: { state?: string; kind?: string; chat_id?: string; task_id?: string; role_id?: string; limit?: string } }>(
    "/api/runs",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      if (!isOwner(req.userId)) return reply.code(403).send({ error: "реестр исполнения читает только владелец" });
      const state = req.query?.state === "active" || req.query?.state === "finished" ? req.query.state : "all";
      const kind = req.query?.kind && KINDS.includes(req.query.kind as RunKind) ? (req.query.kind as RunKind) : undefined;
      if (req.query?.kind && !kind) return reply.code(400).send({ error: `kind должен быть: ${KINDS.join(", ")}` });
      const runs = queryRuns({
        state,
        kind,
        chatId: req.query?.chat_id || null,
        taskId: req.query?.task_id || null,
        roleId: req.query?.role_id || null,
        limit: Number(req.query?.limit ?? 100),
      }).map(runView);
      return {
        // Реестр есть в базе: если строк нет, это честно «пусто», а не «сломано».
        registry_ready: registryReady(),
        state,
        всего: runs.length,
        runs: runs.map((r) => ({ ...r, кратко: statusLine(r) })),
      };
    },
  );

  app.get("/api/runs/active", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!isOwner(req.userId)) return reply.code(403).send({ error: "реестр исполнения читает только владелец" });
    const runs = activeRuns(200).map(runView);
    return { registry_ready: registryReady(), всего: runs.length, runs: runs.map((r) => ({ ...r, кратко: statusLine(r) })) };
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id/runs", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!isOwner(req.userId)) return reply.code(403).send({ error: "реестр исполнения читает только владелец" });
    const runs = runsOfTask(req.params.id).map(runView);
    return { registry_ready: registryReady(), task_id: req.params.id, всего: runs.length, runs: runs.map((r) => ({ ...r, кратко: statusLine(r) })) };
  });
}
