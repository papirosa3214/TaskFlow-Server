// Полный вывод инструмента для владельца (MAK-160, 30.11.2026).
//
// Зачем: когда включат предел вывода, лента и журнал покажут сводку со ссылкой
// на артефакт — а не полный текст. Без этого маршрута владелец потерял бы то,
// что раньше видел глазами: роль получает сводку, и он тоже. Это регресс
// наблюдаемости против его же правила «видно, что выполняется».
//
// Доступ только владельцу, и он проверяется здесь, а не «где-то раньше»:
// в выводах инструментов бывают токены и приватные данные. Дополнительно
// проверяется, что чат из области артефакта существует: запись из удалённого
// чата не отдаётся.
//
// Отдаём кусками: вывод бывает на сотни килобайт, и телефон не должен
// получить его целиком в одном ответе.
import type { FastifyInstance } from "fastify";
import { authOrApiToken } from "../auth.js";
import { isOwner } from "../access.js";
import db from "../db.js";
import { artifactMeta, readArtifactForOwner, TOOL_RESULT_READ_MAX } from "../runtime/toolResultArtifact.js";

export function registerToolResultRoutes(app: FastifyInstance) {
  const ownerOnly = async (req: any, reply: any) => {
    await authOrApiToken(req, reply);
    if (!reply.sent && !isOwner(req.userId)) reply.code(403).send({ error: "Полный вывод инструмента доступен владельцу" });
  };

  app.get("/api/tool-results/:id", { preHandler: ownerOnly }, async (req: any, reply) => {
    const id = String(req.params?.id ?? "");
    const meta = artifactMeta(id);
    if (!meta) return reply.code(404).send({ error: "артефакт не найден или срок хранения истёк" });
    const chatId = meta.scope?.chatId;
    if (chatId) {
      const chat = db.prepare("SELECT id FROM chats WHERE id = ?").get(chatId);
      if (!chat) return reply.code(404).send({ error: "чат артефакта удалён" });
    }
    const offset = Math.max(0, Number(req.query?.offset ?? 0) || 0);
    const limit = Math.min(TOOL_RESULT_READ_MAX, Math.max(1, Number(req.query?.limit ?? 20_000) || 20_000));
    try {
      const part = readArtifactForOwner({ id, offset, limit });
      return {
        id,
        tool: meta.tool ?? null,
        operation: meta.operation ?? null,
        chars: part.chars,
        saved_at: meta.saved_at ?? null,
        offset: part.offset,
        text: part.text,
        next_offset: part.nextOffset,
      };
    } catch (error) {
      return reply.code(410).send({ error: error instanceof Error ? error.message : "артефакт недоступен" });
    }
  });
}
