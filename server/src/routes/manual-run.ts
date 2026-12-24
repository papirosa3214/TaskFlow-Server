import { prepareOwnerManualRun } from "../runtime/ownerManualRun.js";
import type { FastifyInstance } from "fastify";
import { authOrApiToken } from "../auth.js";
import { getTaskForRead, isOwner } from "../access.js";
import db from "../db.js";
import { logEvent } from "../agentState.js";
import { startTaskFactory } from "../runtime/factoryEntry.js";
import { taskExecutionState } from "../runtime/taskExecutionState.js";
import { isServiceUser } from "./agent-state.js";

// Ручной разовый запуск агента на карточке — по команде владельца.
//
// Системная автоматика может быть выключена: это ОТДЕЛЬНЫЙ одиночный заход,
// он поднимает одного агента на одной карточке и выходит. Автоматику не
// трогает и ничего не крутит; владелец остаётся единственным инициатором.

export async function registerManualRunRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Params: { id: string } }>("/api/tasks/:id/execution", { preHandler: authOrApiToken }, async (req: any, reply) => {
    if (!getTaskForRead(req.params.id, req.userId)) return reply.code(404).send({error:"Not found"});
    return taskExecutionState(req.params.id);
  });
  app.post<{ Params: { id: string }; Body: { mode?: string; template?: string } }>(
    "/api/tasks/:id/run",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      if (!isOwner(req.userId)) {
        return reply.code(403).send({ error: "ручной запуск — только владелец" });
      }
      const task = getTaskForRead(req.params.id, req.userId);
      if (!task) return reply.code(404).send({ error: "Not found" });
      const mode = req.body?.mode === "reviewer" ? "reviewer" : "executor";
      // Шаблон передаёт владелец явно: автоматического выбора шаблона нет
      // (решение владельца 20.12.2026). Без него startTaskFactory вернёт
      // понятный 400 «шаблон не выбран».
      const template =
        typeof req.body?.template === "string" && req.body.template.trim()
          ? req.body.template.trim()
          : undefined;
      if (mode === "executor") {
        await prepareOwnerManualRun(task.id, req.userId);
        const idempotencyKey =
          typeof req.body?.idempotency_key === "string" && req.body.idempotency_key.trim()
            ? req.body.idempotency_key
            : null;
        const outcome = await startTaskFactory({
          taskId: task.id,
          entry: "manual-executor",
          actorId: req.userId,
          manualStart: true,
          idempotencyKey,
          template,
        });
        if (!outcome.ok) {
          return reply.code(outcome.code ?? 409).send({ error: outcome.error, execution: taskExecutionState(task.id) });
        }
        return { ok: true, mode, run_id: outcome.runId, role: "factory", execution: taskExecutionState(task.id) };
      }
      // Проверка — безличный reviewer-узел фабрики (только чтение).
      await prepareOwnerManualRun(task.id, req.userId);
      const outcome = await startTaskFactory({
        taskId: task.id,
        entry: "manual-reviewer",
        actorId: req.userId,
        manualStart: true,
        template,
      });
      if (!outcome.ok) {
        return reply.code(outcome.code ?? 409).send({ error: outcome.error, execution: taskExecutionState(task.id) });
      }
      logEvent({
        taskId: task.id,
        actorId: req.userId,
        kind: "run_requested",
        field: "reviewer",
        toValue: REVIEWER_NAME,
      });
      return { ok: true, mode, run_id: outcome.runId, execution: taskExecutionState(task.id) };
    },
  );

  // Служебная запись Системы в ленту: она будит агентов в обход сервера,
  // и без этого отправка на проверку не оставляла следа (22.09.2026).
  // Только служебная учётка и только перечисленные события; автор записи
  // — система.
  app.post<{ Params: { id: string }; Body: { kind?: string; to_value?: string } }>(
    "/api/tasks/:id/journal",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      if (!isServiceUser(req.userId)) {
        return reply.code(403).send({ error: "запись в ленту — только служба" });
      }
      const kind = req.body?.kind;
      if (!kind || !SERVICE_JOURNAL_KINDS.has(kind)) {
        return reply.code(400).send({ error: "неизвестное событие ленты" });
      }
      const exists = db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(req.params.id);
      if (!exists) return reply.code(404).send({ error: "Not found" });
      logEvent({
        taskId: req.params.id,
        actorId: null,
        kind,
        toValue:
          typeof req.body?.to_value === "string" ? req.body.to_value.slice(0, 200) : null,
      });
      return { ok: true };
    },
  );
}

const REVIEWER_NAME = "Критик-проверяющий";
const SERVICE_JOURNAL_KINDS = new Set(["reviewer_sent"]);
