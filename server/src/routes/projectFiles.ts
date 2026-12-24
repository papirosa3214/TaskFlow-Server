// Файлы проекта — только просмотр (20.11.2026). Корень — projects.root_path на машине
// projects.machine_id. Сервер-машина (.110) читается локально, остальные — операциями хоста.
import fs from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { authOrApiToken } from "../auth.js";
import db from "../db.js";
import { getProjectForUser } from "../access.js";
import { LOCAL_MACHINE_ID } from "../host/machines.js";
import { isMachineOnline, resolveMachine, runOperation } from "../host/gateway.js";

const MAX_TEXT_BYTES = 512 * 1024;

export type ProjectFileEntry = { name: string; path: string; type: "dir" | "file" | "other"; size: number; mtime_ms: number };

/** Относительный путь внутри корня проекта или null, если он выходит наружу. */
export function safeRelative(rel: unknown): string | null {
  const text = typeof rel === "string" ? rel.trim() : "";
  if (!text || text === ".") return "";
  if (text.includes("\0") || path.posix.isAbsolute(text)) return null;
  const norm = path.posix.normalize(text);
  if (norm === ".." || norm.startsWith("../")) return null;
  return norm.replace(/\/+$/, "");
}

export function registerProjectFileRoutes(app: FastifyInstance) {
  function binding(req: any, reply: any): { machineId: string; root: string; machineName: string } | null {
    const project = getProjectForUser(req.params.id, req.userId) as any;
    if (!project) { reply.code(404).send({ error: "Проект не найден" }); return null; }
    const row = db.prepare("SELECT machine_id, root_path FROM projects WHERE id=?").get(req.params.id) as { machine_id: string | null; root_path: string | null } | undefined;
    if (!row?.machine_id || !row.root_path) { reply.code(409).send({ error: "У проекта не задана папка на машине" }); return null; }
    const machine = resolveMachine(row.machine_id);
    if (!machine || machine.revoked_at) { reply.code(409).send({ error: "Машина проекта не найдена или отозвана" }); return null; }
    return { machineId: machine.id, root: row.root_path.replace(/\/+$/, ""), machineName: machine.name };
  }

  app.get<{ Params: { id: string }; Querystring: { path?: string } }>("/api/projects/:id/files", { preHandler: authOrApiToken }, async (req: any, reply) => {
    const b = binding(req, reply); if (!b) return;
    const rel = safeRelative(req.query?.path);
    if (rel === null) return reply.code(400).send({ error: "Путь выходит за папку проекта" });
    const abs = rel ? `${b.root}/${rel}` : b.root;
    let entries: ProjectFileEntry[];
    if (b.machineId === LOCAL_MACHINE_ID) {
      try {
        const realDir = await fs.realpath(abs), realRoot0 = await fs.realpath(b.root);
        if (realDir !== realRoot0 && !realDir.startsWith(realRoot0 + "/")) return reply.code(400).send({ error: "Путь выходит за папку проекта" });
        const dirents = await fs.readdir(abs, { withFileTypes: true });
        entries = await Promise.all(dirents.map(async (d) => {
          let size = 0, mtime = 0;
          try { const st = await fs.stat(`${abs}/${d.name}`); size = st.size; mtime = st.mtimeMs; } catch { /* исчез */ }
          return { name: d.name, path: rel ? `${rel}/${d.name}` : d.name, type: d.isDirectory() ? "dir" as const : d.isFile() ? "file" as const : "other" as const, size, mtime_ms: mtime };
        }));
      } catch (e: any) {
        return reply.code(e?.code === "ENOENT" ? 404 : 400).send({ error: "Папка недоступна: " + (e?.code ?? "ошибка") });
      }
    } else {
      if (!isMachineOnline(b.machineId)) return reply.code(503).send({ error: `Машина «${b.machineName}» офлайн`, offline: true });
      const r = await runOperation(b.machineId, "ls", { path: abs }).catch((e: Error) => ({ ok: false, error: e.message }) as any);
      if (!r.ok) return reply.code(502).send({ error: String(r.error ?? "хост не ответил") });
      entries = ((r.data as any)?.entries ?? []).map((e: any) => ({
        name: e.name, path: rel ? `${rel}/${e.name}` : e.name, type: e.type, size: e.size ?? 0, mtime_ms: e.mtimeMs ?? 0,
      }));
    }
    entries.sort((a, b2) => (a.type === "dir" ? 0 : 1) - (b2.type === "dir" ? 0 : 1) || a.name.localeCompare(b2.name, "ru"));
    return { machine: b.machineName, root: b.root, path: rel, entries };
  });

  app.get<{ Params: { id: string }; Querystring: { path?: string } }>("/api/projects/:id/file", { preHandler: authOrApiToken }, async (req: any, reply) => {
    const b = binding(req, reply); if (!b) return;
    const rel = safeRelative(req.query?.path);
    if (rel === null || rel === "") return reply.code(400).send({ error: "Нужен путь к файлу внутри проекта" });
    const abs = `${b.root}/${rel}`;
    let buf: Buffer;
    if (b.machineId === LOCAL_MACHINE_ID) {
      try {
        const real = await fs.realpath(abs);
        const realRoot = await fs.realpath(b.root);
        if (real !== realRoot && !real.startsWith(realRoot + "/")) return reply.code(400).send({ error: "Путь выходит за папку проекта" });
        const st = await fs.stat(real);
        if (!st.isFile()) return reply.code(400).send({ error: "Это не файл" });
        if (st.size > MAX_TEXT_BYTES) return reply.code(413).send({ error: "Файл больше 512 КБ", size: st.size });
        buf = await fs.readFile(real);
      } catch (e: any) {
        return reply.code(e?.code === "ENOENT" ? 404 : 400).send({ error: "Файл недоступен: " + (e?.code ?? "ошибка") });
      }
    } else {
      if (!isMachineOnline(b.machineId)) return reply.code(503).send({ error: `Машина «${b.machineName}» офлайн`, offline: true });
      const r = await runOperation(b.machineId, "read", { path: abs, encoding: "base64" }).catch((e: Error) => ({ ok: false, error: e.message }) as any);
      if (!r.ok) return reply.code(502).send({ error: String(r.error ?? "хост не ответил") });
      buf = Buffer.from(String((r.data as any)?.content ?? ""), "base64");
      if (buf.length > MAX_TEXT_BYTES) return reply.code(413).send({ error: "Файл больше 512 КБ", size: buf.length });
    }
    if (buf.includes(0)) return { path: rel, size: buf.length, binary: true, text: null };
    return { path: rel, size: buf.length, binary: false, text: buf.toString("utf8") };
  });
}
