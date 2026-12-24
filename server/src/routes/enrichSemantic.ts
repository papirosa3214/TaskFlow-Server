// POST /api/tasks/:id/enrich-semantic — двухступенчатый семантический
// матчинг задачи на роль (спек 1.2, 1.2.6).
//
// Ступени:
//   1. Грубый фильтр (опционально, через body.tags): роли, у которых
//      есть хотя бы один общий тег с задачей. Если body.tags не задан —
//      пропускаем все 8 ролей.
//   2. Тонкий фильтр: cosine similarity между Query-эмбеддингом задачи
//      (title + description через bge-m3) и Key-эмбеддингом каждой
//      роли. Возвращаем top-K с самым высоким score.
//
// Контракт endpoint'а:
//   body: { tags?: string[], top_k?: number }
//   ответ: { matched: [{ role, score, tags }], top_k, duration_ms, dim }
//
// Гейт активации (включать ли этот шаг вообще в pipeline обогащения)
// вычисляется на стороне /api/tasks/:id/enrich (см. routes/enrichment.ts
// — там условие «доля эскалаций > порога»). Этот endpoint просто
// отдаёт результат матчинга, его можно вызвать напрямую для проверки.
//
// Сама логика матчинга живёт в `lib/semanticEnrich.ts` (`matchRoleForText`):
// до 06.12.2026 здесь лежала её дословная копия, и правки приходилось
// повторять в двух местах.
import type { FastifyInstance } from "fastify";
import { authOrApiToken } from "../auth.js";
import { getTaskForRead } from "../access.js";
import { matchRoleForText, type RoleTextMatchResult } from "../lib/semanticEnrich.js";
import {
  logServerEvent,
  normalizeServerError,
  recordServerOperation,
} from "../lib/serverEvents.js";

const DEFAULT_TOP_K = 3;

export function registerEnrichSemanticRoutes(app: FastifyInstance) {
  const authPre = authOrApiToken;

  app.post<{
    Params: { id: string };
    Body: { tags?: string[]; top_k?: number };
  }>("/api/tasks/:id/enrich-semantic", {
    preHandler: authPre,
    handler: async (req: any, reply) => {
      const task = getTaskForRead(req.params.id, req.userId);
      if (!task) return reply.code(404).send({ error: "Not found" });

      const body = req.body ?? {};
      const taskTags: string[] = Array.isArray(body.tags)
        ? body.tags.filter((t: unknown) => typeof t === "string")
        : [];
      const topK = Math.max(
        1,
        Math.min(
          8,
          typeof body.top_k === "number" && Number.isFinite(body.top_k)
            ? Math.floor(body.top_k)
            : DEFAULT_TOP_K,
        ),
      );

      const startedAt = Date.now();
      const text = `${task.title ?? ""}\n${task.description ?? ""}`.trim();
      // Обвязка серверного журнала (карточка e87cd93f). Сама операция
      // ходит к embedding-сервису и к SQLite: нас интересует один
      // сквозной operation_id, чтобы можно было связать «медленный
      // матчинг → 502 от эмбеддинга» по одной строке.
      const op = recordServerOperation({
        scope: "enricher",
        kind: "enricher_call",
        subtype: "semantic_match",
        actorId: req.userId,
        taskId: task.id,
        message: `семантический обогатитель для задачи ${task.id}`,
        data: { top_k: 0, with_tags: taskTags.length > 0 ? 1 : 0 },
      });
      if (!text) {
        op.cancel({ message: "пустые title/description, обогащение пропущено" });
        return reply.code(400).send({
          error: "у задачи пустые title и description — нечего векторизовать",
        });
      }

      let match: RoleTextMatchResult;
      try {
        match = await matchRoleForText(text, {
          topK,
          tags: taskTags,
          measureDimWithoutRoles: true,
        });
      } catch (err) {
        const norm = normalizeServerError(err, "embedding_call_err");
        op.err({
          message: `embedding-сервис недоступен: ${norm.message || norm.code}`,
          errorCode: norm.code,
          errorMessage: norm.message,
        });
        throw err;
      }

      // Сервис не вернул массив — тот же 502, что и раньше.
      if (match.query_dim < 0) {
        op.err({
          message: "embedding-сервис вернул пустой результат",
          errorCode: "embedding_empty",
        });
        return reply
          .code(502)
          .send({ error: "embedding service returned empty result" });
      }
      if (match.dim === 0) {
        if (taskTags.length > 0 && match.candidates === 0) {
          // Ничего не прошло грубый фильтр — возвращаем пустой результат
          // без вызова модели (дешевле, и на таком входе матчинг всё равно
          // не поможет).
          op.ok({
            message: "грубый фильтр оставил 0 кандидатов",
            data: { stage: "tag_filter", kept: 0 },
          });
          return {
            matched: [],
            top_k: topK,
            duration_ms: Date.now() - startedAt,
            dim: 0,
            filter: { tags: taskTags, kept: 0 },
          };
        }
        op.err({
          message: "embedding-сервис вернул пустой результат",
          errorCode: "embedding_empty",
        });
        return reply
          .code(502)
          .send({ error: "embedding service returned empty result" });
      }
      if (match.query_dim !== match.dim) {
        return reply.code(502).send({
          error: `embedding dim mismatch: query=${match.query_dim}, expected=${match.dim}`,
        });
      }

      op.ok({
        message: `семантический матчинг готов: ${match.candidates} кандидатов`,
        data: {
          top_k: topK,
          candidates: match.candidates,
          dim: match.dim,
          stages: ["tag_filter", "cosine"],
        },
      });
      return {
        matched: match.matched,
        top_k: topK,
        duration_ms: Date.now() - startedAt,
        dim: match.dim,
        filter: { tags: taskTags, kept: match.candidates },
      };
    },
  });
}
