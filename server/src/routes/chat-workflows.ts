import type { FastifyInstance } from "fastify";
import db from "../db.js";
import { authOrApiToken } from "../auth.js";
import { isOwner } from "../access.js";
import { listChatWorkflows, setChatWorkflowEnabled } from "../lib/chatWorkflows.js";

export function registerChatWorkflowRoutes(app: FastifyInstance) {
  const access = (req: any, reply: any) => {
    if (!isOwner(req.userId)) { reply.code(403).send({ error: "только владелец" }); return null; }
    const chat = db.prepare(`SELECT c.id, c.closed_at FROM chats c JOIN chat_members m ON m.chat_id=c.id AND m.member_id=? WHERE c.id=?`).get(req.userId, req.params.id) as any;
    if (!chat) { reply.code(404).send({ error: "Чат не найден" }); return null; }
    return chat;
  };

  app.get("/api/threads/:id/workflows", { preHandler: authOrApiToken }, async (req: any, reply) => {
    const chat = access(req, reply); if (!chat) return;
    return { workflows: listChatWorkflows(req.params.id) };
  });

  app.put("/api/threads/:id/workflows/:workflowId", { preHandler: authOrApiToken }, async (req: any, reply) => {
    const chat = access(req, reply); if (!chat) return;
    const enabled = req.body?.enabled;
    if (typeof enabled !== "boolean") return reply.code(400).send({ error: "enabled должен быть boolean" });
    try {
      return setChatWorkflowEnabled(req.params.id, req.params.workflowId, enabled);
    } catch (e: any) {
      return reply.code(400).send({ error: e?.message || "Не удалось обновить воркфлоу" });
    }
  });
}
