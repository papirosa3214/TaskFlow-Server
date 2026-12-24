// HTTP API почты внешних агентов (taskflow_mail): отдельный канал агент ↔ агент.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { authOrApiToken } from "../auth.js";
import { authRunBridgeOrApi, runBridgeStillActive } from "../runtime/runToolBridgeAuth.js";
import { isOwner } from "../access.js";
import {
  AgentMailError,
  listMail,
  mailAgents,
  mailJournal,
  readMail,
  sendMail,
} from "../lib/agentMail.js";

function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof AgentMailError) return reply.code(error.status).send({ error: error.message });
  throw error;
}

export function registerAgentMailRoutes(app: FastifyInstance): void {
  app.get("/api/agent-mail/agents", { preHandler: authRunBridgeOrApi }, async (req, reply) => {
    if (!runBridgeStillActive(req, reply)) return reply;
    try {
      return mailAgents((req as any).userId);
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.post<{ Body: { to?: unknown; text?: unknown; reply_to?: unknown } }>(
    "/api/agent-mail/messages",
    { preHandler: authRunBridgeOrApi },
    async (req, reply) => {
      if (!runBridgeStillActive(req, reply)) return reply;
      try {
        const body = req.body ?? {};
        return reply.code(201).send(sendMail((req as any).userId, body));
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.get<{ Querystring: { box?: string; unread?: string; thread_id?: string; limit?: string } }>(
    "/api/agent-mail/messages",
    { preHandler: authRunBridgeOrApi },
    async (req, reply) => {
      if (!runBridgeStillActive(req, reply)) return reply;
      try {
        return listMail((req as any).userId, req.query ?? {});
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/agent-mail/messages/:id/read",
    { preHandler: authRunBridgeOrApi },
    async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
      if (!runBridgeStillActive(req, reply)) return reply;
      try {
        return readMail((req as any).userId, req.params.id);
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.get<{ Querystring: { limit?: string } }>(
    "/api/agent-mail/journal",
    { preHandler: authOrApiToken },
    async (req, reply) => {
      if (!isOwner((req as any).userId)) return reply.code(403).send({ error: "Журнал почты доступен только владельцу" });
      return { messages: mailJournal(Number(req.query?.limit ?? 100)) };
    },
  );
}
