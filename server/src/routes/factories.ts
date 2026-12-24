// HTTP-роуты фабрики (MAK-408, этап 1).
//
// Шаблоны (список/получение/создание версии/публикация), запуски
// (POST /api/factories/:slug/runs → 202, статус/артефакты/события, отмена,
// решение владельца waiting_owner) и список запусков карточки. Все роуты —
// JSON, ошибки { error, errors? }, доступ — владелец (authOrApiToken).

import type { FastifyInstance, FastifyReply } from "fastify";
import { authOrApiToken } from "../auth.js";
import { isOwner } from "../access.js";
import db from "../db.js";
import {
  FactoryStoreError,
} from "../lib/factoryStore.js";
import {
  FactoryValidationError,
} from "../lib/factoryTemplateSchema.js";
import { applyFactoryGraphOps } from "../lib/factoryGraphOps.js";
import { listFactorySkills } from "../runtime/factorySkills.js";
import {
  cancelFactoryRun,
  createFactoryTemplate,
  decideFactoryRun,
  getFactoryRunDetail,
  getFactoryTemplate,
  listFactoryEvents,
  listFactoryRuns,
  listFactoryTemplates,
  publishFactoryTemplate,
  startFactoryRun,
} from "../lib/factoryStore.js";

function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof FactoryValidationError) {
    return reply.code(400).send({ error: error.message, errors: error.errors });
  }
  if (error instanceof FactoryStoreError) {
    return reply.code(error.statusCode).send({ error: error.message });
  }
  console.warn("[factory] необработанная ошибка роута:", error);
  return reply.code(500).send({ error: error instanceof Error ? error.message : String(error) });
}

function requireOwner(req: any, reply: FastifyReply): boolean {
  if (isOwner(req.userId)) return true;
  reply.code(403).send({ error: "фабрика доступна только владельцу" });
  return false;
}

export function registerFactoryRoutes(app: FastifyInstance): void {
  app.get<{ Querystring: { status?: string } }>(
    "/api/factories",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      if (!requireOwner(req, reply)) return;
      try {
        const templates = listFactoryTemplates({ status: req.query?.status?.trim() || null }).map((t) => ({
          id: t.id,
          slug: t.slug,
          version: t.version,
          name: t.name,
          description: t.description,
          status: t.status,
          finish_policy: t.finish_policy,
          created_at: t.created_at,
          updated_at: t.updated_at,
        }));
        return { templates };
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  app.get<{ Params: { slug: string }; Querystring: { version?: string } }>(
    "/api/factories/:slug",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      if (!requireOwner(req, reply)) return;
      try {
        const rawVersion = req.query?.version;
        let version: number | null = null;
        if (rawVersion !== undefined && rawVersion !== "") {
          version = Number(rawVersion);
          if (!Number.isInteger(version) || version < 1) {
            return reply.code(400).send({ error: "version: целое положительное число" });
          }
        }
        const template = getFactoryTemplate(req.params.slug, version);
        if (!template) {
          return reply.code(404).send({ error: `шаблон ${req.params.slug} не найден` });
        }
        return template;
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  app.get(
    "/api/factories/skills",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      if (!requireOwner(req, reply)) return;
      return { skills: listFactorySkills() };
    },
  );

  app.post(
    "/api/factories/templates",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      if (!requireOwner(req, reply)) return;
      try {
        const template = createFactoryTemplate(req.body, req.userId ?? null);
        return reply.code(201).send(template);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  app.post<{ Params: { slug: string } }>(
    "/api/factories/:slug/ops",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      if (!requireOwner(req, reply)) return;
      try {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const baseVersion = typeof body.base_version === "number" && Number.isInteger(body.base_version) && body.base_version >= 1
          ? body.base_version
          : null;
        const base = getFactoryTemplate(req.params.slug, baseVersion);
        if (!base) return reply.code(404).send({ error: `шаблон ${req.params.slug} не найден` });
        const next = applyFactoryGraphOps(base, body.ops);
        const created = createFactoryTemplate(next, req.userId ?? null);
        if (body.publish !== false) publishFactoryTemplate(created.slug, created.version);
        return reply.code(201).send(getFactoryTemplate(created.slug, created.version));
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  app.post<{ Params: { slug: string } }>(
    "/api/factories/:slug/publish",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      if (!requireOwner(req, reply)) return;
      try {
        const version = req.body?.version;
        if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
          return reply.code(400).send({ error: "version: целое положительное число" });
        }
        const template = publishFactoryTemplate(req.params.slug, version);
        return { slug: template.slug, version: template.version, status: "published" };
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  app.get<{ Params: { slug: string } }>(
    "/api/factories/:slug/standalone-runs",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      if (!requireOwner(req, reply)) return;
      return { runs: listFactoryRuns({ templateSlug: req.params.slug, standalone: true, limit: 20 }) };
    },
  );

  app.post<{ Params: { slug: string } }>(
    "/api/factories/:slug/standalone-runs",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      if (!requireOwner(req, reply)) return;
      try {
        const body = req.body ?? {};
        if (typeof body !== "object" || Array.isArray(body)) {
          return reply.code(400).send({ error: "Запуск: ожидается JSON-объект." });
        }

        if (body.task_id != null) return reply.code(400).send({ error: "Запуск не привязывается к задаче." });
        if (body.version != null && (!Number.isInteger(body.version) || body.version < 1)) {
          return reply.code(400).send({ error: "version: целое положительное число" });
        }
        const result = startFactoryRun({
          slug: req.params.slug, standalone: true, input: body.input, version: body.version,
          idempotencyKey: req.headers?.["idempotency-key"], createdBy: req.userId ?? null,
        });
        return reply.code(result.created ? 202 : 200).send({
          task_id: null, run_id: result.run.id, status: result.run.status,
        });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  app.post<{ Params: { slug: string } }>(
    "/api/factories/:slug/runs",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      if (!requireOwner(req, reply)) return;
      try {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const headerKey = req.headers?.["idempotency-key"];
        const idempotencyKey =
          typeof body.idempotency_key === "string" && body.idempotency_key.trim()
            ? body.idempotency_key
            : typeof headerKey === "string" && headerKey.trim()
              ? headerKey
              : null;
        const result = startFactoryRun({
          slug: req.params.slug,
          input: body.input,
          taskId: body.task_id ?? null,
          idempotencyKey,
          createdBy: req.userId ?? null,
          version: typeof body.version === "number" ? body.version : null,
        });
        return reply.code(result.created ? 202 : 200).send({
          task_id: result.run.task_id,
          run_id: result.run.id,
          status: result.run.status,
        });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  app.get<{ Params: { runId: string } }>(
    "/api/factory-runs/:runId",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      if (!requireOwner(req, reply)) return;
      try {
        return getFactoryRunDetail(req.params.runId);
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  app.get<{ Params: { runId: string }; Querystring: { since?: string } }>(
    "/api/factory-runs/:runId/events",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      if (!requireOwner(req, reply)) return;
      try {
        const since = req.query?.since === undefined ? 0 : Number(req.query.since);
        if (!Number.isFinite(since) || since < 0) {
          return reply.code(400).send({ error: "since: неотрицательное число (курсор)" });
        }
        return listFactoryEvents(req.params.runId, Math.floor(since));
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  app.post<{ Params: { runId: string } }>(
    "/api/factory-runs/:runId/cancel",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      if (!requireOwner(req, reply)) return;
      try {
        const run = cancelFactoryRun(req.params.runId, req.userId ?? null);
        return { run_id: run.id, status: run.status };
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  app.post<{ Params: { runId: string } }>(
    "/api/factory-runs/:runId/decision",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      if (!requireOwner(req, reply)) return;
      try {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const decision = body.decision;
        if (decision !== "approve" && decision !== "reject") {
          return reply.code(400).send({ error: 'decision: "approve" | "reject"' });
        }
        const comment =
          typeof body.comment === "string" && body.comment.trim() ? body.comment.trim().slice(0, 1000) : null;
        const run = decideFactoryRun(req.params.runId, decision, comment, req.userId ?? null);
        return { run_id: run.id, status: run.status };
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/tasks/:id/factory-runs",
    { preHandler: authOrApiToken },
    async (req: any, reply) => {
      if (!requireOwner(req, reply)) return;
      try {
        const task = db.prepare("SELECT id FROM tasks WHERE id = ?").get(req.params.id);
        if (!task) return reply.code(404).send({ error: `задача ${req.params.id} не найдена` });
        return { runs: listFactoryRuns({ taskId: req.params.id }) };
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );
}
