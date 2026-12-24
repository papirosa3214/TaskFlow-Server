import {remoteWorkspaceOf,isRemoteThreadOwner} from "../runtime/remoteThreadAccess.js";
import type {FileTarget} from "../lib/fileTargetResolve.js";
// Файл по пути из ответа роли (владелец 01.12.2026: «сделаем как положено»).
//
// Путь приходит из текста ответа роли, то есть от модели: здесь он не
// исполняется, а только приводится к файлу внутри известных корней
// (`knownRoots` — папки проектов, `machines.allowed_roots`, репозиторий сервера,
// папка ролей). Вне корней — 404: чужой файл по угаданному пути не читается.
//
//   GET /api/files/resolve?path=…&chat_id=…  — что за файл: проект, машина или
//       сам сервер, плюс абсолютный путь и имя;
//   GET /api/files/text?path=…&chat_id=…     — текст файла для машины сервера
//       (удалённую машину читает её маршрутом через хост, см. hostFile).
import fs from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { authOrApiToken } from "../auth.js";
import db from "../db.js";
import { isOwner } from "../access.js";
import { listMachines } from "../host/machines.js";
import { runOperation } from "../host/gateway.js";
import { knownRoots, relativeInside, resolveFileTarget, type KnownRoot } from "../lib/fileTargetResolve.js";
import { parseFileHref, pathAndLine } from "../lib/filePathLinks.js";

const MAX_TEXT_BYTES = 512 * 1024;

/** Рабочая папка чата — подсказка для относительных путей. */
function chatHint(userId: string, chatId: unknown): string | null {
  if (typeof chatId !== "string" || !chatId.trim()) return null;
  const row = db
    .prepare("SELECT workspace, created_by FROM chats WHERE id = ?")
    .get(chatId.trim()) as { workspace: string | null; created_by: string | null } | undefined;
  if (!row) return null;
  if (!isOwner(userId) && row.created_by !== userId) return null;
  return row.workspace?.trim() || null;
}

function rootsFor(userId: string): KnownRoot[] {
  const projects = (isOwner(userId)
    ? db.prepare("SELECT id, root_path, machine_id FROM projects WHERE root_path IS NOT NULL AND root_path <> ''").all()
    : db
        .prepare(
          "SELECT id, root_path, machine_id FROM projects WHERE root_path IS NOT NULL AND root_path <> '' AND owner_id = ? AND (is_private = 0 OR is_private IS NULL)",
        )
        .all(userId)) as Array<{ id: string; root_path: string | null; machine_id: string | null }>;
  return knownRoots(projects, listMachines().filter((m) => !m.revoked_at));
}

/** Путь из query: принимается и полный href чипа (`filepath:src/a.ts:12`), и
 *  голый путь с номером строки — номер к файлу не относится. */
function requested(raw: unknown): string | null {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return null;
  const parsed = parseFileHref(text);
  if (parsed) return parsed.path || null;
  return pathAndLine(text).path || null;
}

// Remote links resolve exclusively against the thread environment. A
// same-named local project cannot shadow a Mac file.
function threadFileTarget(target:string,userId:string,chatId:unknown):FileTarget|null {
  const remote=typeof chatId==="string"?remoteWorkspaceOf(chatId):null;
  if(!remote)return resolveFileTarget(target,rootsFor(userId),chatHint(userId,chatId));
  if(!isRemoteThreadOwner(String(chatId),userId)||target.split("/").some(part=>part===".."||part.startsWith(".")&&part!=="."))return null;
  const absolute=path.posix.resolve(remote.workspaceRoot,target);
  const relative=relativeInside(remote.workspaceRoot,absolute);
  if(!relative||relative.split("/").some(part=>part.startsWith(".")||part==="node_modules"||/^credentials(?:\.|$)|\.(?:pem|p12|pfx|key|age)$/i.test(part)))return null;
  return {kind:"host",machineId:remote.environmentId,machineName:remote.name,absolute,root:remote.workspaceRoot};
}

export function registerFileRoutes(app: FastifyInstance): void {
  app.get<{ Querystring: { path?: string; chat_id?: string } }>("/api/files/resolve", { preHandler: authOrApiToken }, async (req: any, reply) => {
    const target = requested(req.query?.path);
    if (!target || target.includes("\0")) return reply.code(400).send({ error: "Нужен путь к файлу" });
    const resolved = threadFileTarget(target,req.userId,req.query?.chat_id);
    if (!resolved) return reply.code(404).send({ error: "Файл не найден по известным папкам", path: target });
    if (resolved.kind === "project") {
      const project = db.prepare("SELECT name FROM projects WHERE id = ?").get(resolved.projectId) as { name: string } | undefined;
      return {
        kind: "project",
        project_id: resolved.projectId,
        project_name: project?.name ?? null,
        machine: null,
        path: resolved.relative,
        absolute: `${resolved.root}/${resolved.relative}`,
        name: path.posix.basename(resolved.relative),
      };
    }
    if (resolved.kind === "host") {
      return {
        kind: "host",
        project_id: null,
        project_name: null,
        machine: resolved.machineName,
        path: relativeInside(resolved.root, resolved.absolute) ?? resolved.absolute,
        absolute: resolved.absolute,
        name: path.basename(resolved.absolute),
      };
    }
    return {
      kind: "server",
      project_id: null,
      project_name: null,
      machine: null,
      path: relativeInside(resolved.root, resolved.absolute) ?? resolved.absolute,
      absolute: resolved.absolute,
      name: path.basename(resolved.absolute),
    };
  });

  app.get<{ Querystring: { path?: string; chat_id?: string } }>("/api/files/text", { preHandler: authOrApiToken }, async (req: any, reply) => {
    const target = requested(req.query?.path);
    if (!target || target.includes("\0")) return reply.code(400).send({ error: "Нужен путь к файлу" });
    const resolved = threadFileTarget(target,req.userId,req.query?.chat_id);
    if (!resolved) return reply.code(404).send({ error: "Файл не найден по известным папкам", path: target });
    if (resolved.kind === "project") {
      return reply.code(409).send({ error: "Файл внутри проекта — читайте маршрутом проекта", project_id: resolved.projectId, path: resolved.relative });
    }
    if (resolved.kind === "host") {
      // Удалённую машину читает её хост; чужим роль-пользователям этот путь
      // не открывается — только владельцу, чьи машины в реестре.
      if (!isOwner(req.userId)) return reply.code(403).send({ error: "Файлы на машинах доступны владельцу" });
      const absolute = resolved.absolute;
      let buf: Buffer;
      try {
        const r = await runOperation(resolved.machineId, "read", { path: absolute, encoding: "base64", maxBytes: MAX_TEXT_BYTES });
        if (!r.ok) {
          const err = String(r.error ?? "хост не ответил");
          return reply.code(err.includes("ENOENT") ? 404 : 502).send({ error: err });
        }
        buf = Buffer.from(String((r.data as any)?.content ?? ""), "base64");
      } catch (e: any) {
        return reply.code(503).send({ error: e?.message ?? "машина недоступна" });
      }
      if (buf.length > MAX_TEXT_BYTES) return reply.code(413).send({ error: "Файл больше 512 КБ", size: buf.length });
      const shown = relativeInside(resolved.root, absolute) ?? absolute;
      if (buf.includes(0)) return { path: shown, absolute, machine: resolved.machineName, size: buf.length, binary: true, text: null };
      return { path: shown, absolute, machine: resolved.machineName, size: buf.length, binary: false, text: buf.toString("utf8") };
    }
    const absolute = resolved.absolute;
    let buf: Buffer;
    try {
      // Симлинк наружу за известный корень — отказ, как у файлов проекта.
      const real = await fs.realpath(absolute);
      if (relativeInside(resolved.root, real) === null) return reply.code(400).send({ error: "Путь выходит за известную папку" });
      const st = await fs.stat(real);
      if (!st.isFile()) return reply.code(400).send({ error: "Это не файл" });
      if (st.size > MAX_TEXT_BYTES) return reply.code(413).send({ error: "Файл больше 512 КБ", size: st.size });
      buf = await fs.readFile(real);
    } catch (e: any) {
      return reply.code(e?.code === "ENOENT" ? 404 : 400).send({ error: "Файл недоступен: " + (e?.code ?? "ошибка") });
    }
    const shown = relativeInside(resolved.root, absolute) ?? absolute;
    if (buf.includes(0)) return { path: shown, absolute, size: buf.length, binary: true, text: null };
    return { path: shown, absolute, size: buf.length, binary: false, text: buf.toString("utf8") };
  });
}
