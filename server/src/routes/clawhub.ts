/**
 * Каталог навыков ClawHub и установка в папку роли (владелец 15.11.2026).
 *
 * Почему так, а не через `agent_skills`: рантайм читает навыки с диска
 * (`~/taskflow/roles/<роль>/skills/<имя>/SKILL.md`, см. `mergeRoleSkills`
 * в `routes/roles.ts`), а таблица `agent_skills` загрузчиком не читается.
 * Значит установка = аккуратная запись папки, ровно как это делает скрипт
 * `roles/secretary/scripts/clawhub_skill.py`.
 *
 * Чтение каталога — всем авторизованным, установка — только владельцу.
 * Кэш ответов ClawHub живёт в `lib/clawhub.ts` (10 минут): лимит там
 * считается по IP сервера, а не владельца.
 */
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import os from "node:os";
import type { FastifyInstance, FastifyReply } from "fastify";
import db from "../db.js";
import { authOrApiToken, ownerOrApiToken } from "../auth.js";
import {
  ClawhubError,
  downloadClawhubZip,
  listClawhub,
  parseSkillRef,
  skillFolderName,
  skillRoot,
  zipEntryNames,
  showClawhub,
  searchClawhub,
} from "../lib/clawhub.js";
import { allRoles } from "../roleRouting.js";

/** Папки навыков роли — то, что видит рантайм в начале хода. */
function rolesRoot(): string {
  return path.resolve(process.env.TASKFLOW_ROLES_DIR || path.join(os.homedir(), "taskflow", "roles"));
}

function requireOwner(reply: FastifyReply, callerId: string): boolean {
  const row = db.prepare("SELECT role FROM users WHERE id = ?").get(callerId) as
    | { role?: string }
    | undefined;
  if (row?.role !== "owner") {
    reply.code(403).send({ error: "навыки устанавливает только владелец" });
    return false;
  }
  return true;
}

/** Ошибка ClawHub → код ответа; прочее — 500. */
function fail(reply: FastifyReply, error: unknown) {
  if (error instanceof ClawhubError) return reply.code(error.status).send({ error: error.message });
  return reply.code(500).send({ error: (error as Error).message });
}

/** Распаковать подмножество архива в целевую папку. Через `unzip` — он есть на .110 и на маке. */
function extractZip(zip: Uint8Array, root: string, target: string): number {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clawhub-"));
  try {
    const archive = path.join(tmp, "skill.zip");
    fs.writeFileSync(archive, zip);
    const out = path.join(tmp, "out");
    fs.mkdirSync(out, { recursive: true });
    execFileSync("unzip", ["-qq", "-o", archive, "-d", out], { stdio: "pipe" });
    const source = root ? path.join(out, root) : out;
    if (!fs.existsSync(path.join(source, "SKILL.md"))) {
      throw new ClawhubError("в архиве нет SKILL.md — это не навык", 422);
    }
    fs.rmSync(target, { recursive: true, force: true });
    fs.cpSync(source, target, { recursive: true });
    return countFiles(target);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function countFiles(dir: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) total += countFiles(path.join(dir, entry.name));
    else total += 1;
  }
  return total;
}

/** Навыки роли из папки — то же, что показывает карточка роли. */
function installedSkills(role: string): Array<{ name: string; description: string | null }> {
  const dir = path.join(rolesRoot(), role, "skills");
  let names: string[] = [];
  try {
    names = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
  return names.map((name) => {
    let description: string | null = null;
    try {
      const text = fs.readFileSync(path.join(dir, name, "SKILL.md"), "utf8");
      const head = text.split(/^---$/m).slice(1, 2)[0] ?? "";
      const match = head.match(/^description:\s*(.*)$/m);
      if (match) {
        const tail = head.slice(match.index! + match[0].length);
        description = [match[1], tail.split(/\n(?=[a-zA-Z_]+:)/)[0]].join("\n").trim() || null;
      }
    } catch {
      // Папка без SKILL.md: рантайм её пропустит, показывать нечего.
    }
    return { name, description };
  });
}

export function registerClawhubRoutes(app: FastifyInstance): void {
  // Поиск по каталогу: ?q=&limit=. Пустой q — витрина по популярности.
  app.get<{ Querystring: { q?: string; limit?: string; sort?: string } }>(
    "/api/skills/clawhub",
    { preHandler: authOrApiToken },
    async (req, reply) => {
      const query = (req.query.q ?? "").trim();
      const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 50);
      const sortRaw = req.query.sort ?? "downloads";
      const sort = (["downloads", "trending", "recommended"] as const).includes(sortRaw as any)
        ? (sortRaw as "downloads" | "trending" | "recommended")
        : "downloads";
      try {
        const items = query
          ? await searchClawhub(query, limit)
          : await listClawhub(sort, limit);
        return { items, query, sort };
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  // Карточка навыка: описание и SKILL.md до установки.
  app.get<{ Querystring: { ref?: string } }>(
    "/api/skills/clawhub/show",
    { preHandler: authOrApiToken },
    async (req, reply) => {
      try {
        return await showClawhub(String(req.query.ref ?? ""));
      } catch (error) {
        return fail(reply, error);
      }
    },
  );

  // Что установлено у роли — читаем папку, база тут не источник.
  app.get<{ Params: { role: string } }>(
    "/api/roles/:role/skills",
    { preHandler: authOrApiToken },
    async (req, reply) => {
      const role = req.params.role;
      if (!allRoles().some((r) => r.key === role)) {
        return reply.code(404).send({ error: "роль не найдена" });
      }
      return { role, items: installedSkills(role) };
    },
  );

  // Установка: скачать ZIP, распаковать в roles/<роль>/skills/<имя>.
  app.post<{ Params: { role: string }; Body: { ref?: unknown; name?: unknown; dryRun?: unknown } }>(
    "/api/roles/:role/skills/install",
    { preHandler: ownerOrApiToken },
    async (req, reply) => {
      if (!requireOwner(reply, (req as any).userId)) return;
      const role = req.params.role;
      if (!allRoles().some((r) => r.key === role)) {
        return reply.code(404).send({ error: "роль не найдена" });
      }
      let ref: { owner: string; slug: string };
      let folder: string;
      try {
        ref = parseSkillRef(req.body?.ref);
        folder = skillFolderName(ref.slug, typeof req.body?.name === "string" ? req.body.name : undefined);
      } catch (error) {
        return fail(reply, error);
      }
      const skillsDir = path.join(rolesRoot(), role, "skills");
      const target = path.join(skillsDir, folder);
      try {
        const zip = await downloadClawhubZip(ref.owner, ref.slug);
        const root = skillRoot(zipEntryNames(zip));
        if (root === null) {
          throw new ClawhubError("в архиве несколько навыков или нет SKILL.md — установка запрещена", 422);
        }
        if (req.body?.dryRun === true) {
          return { ok: true, dryRun: true, role, name: folder, ref: `${ref.owner}/${ref.slug}`, bytes: zip.length };
        }
        fs.mkdirSync(skillsDir, { recursive: true });
        const files = extractZip(zip, root, target);
        return {
          ok: true,
          role,
          name: folder,
          ref: `${ref.owner}/${ref.slug}`,
          path: target,
          files,
          note: "навык читается рантаймом со следующего хода; шапку под SKILL-FORMAT.md при необходимости поправит владелец",
        };
      } catch (error) {
        return fail(reply, error);
      }
    },
  );
}
