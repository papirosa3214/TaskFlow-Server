// Артефакты сессии (§7): роль может прочитать файлы, которые остались в
// рабочей папке архивной сессии, — иначе архив существует только названием.
//
// Что считается артефактом: файлы рабочей папки сессии. У корневой сессии
// треда это историческая папка по chat_id, у ветки/фона/child — своя папка по
// ключу сессии (та же схема, что `prepareChatWorkspace`, §9). Материалы сессии
// из `session_materials` (сообщение/документ/выжимка) отдаются отдельным
// списком: это ссылки, а не файлы, и врать про них «файл не найден» нельзя.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import db from "../db.js";
import { readableSessions, sessionWorkspaceKey } from "./chatSessionModel.js";
import { chatWorkspacePath } from "../runtime/roleHome.js";

export type SessionArtifactEntry = { path: string; bytes: number; modified_at: string };

const MAX_FILES = 200;
/** Сколько символов текста отдаём за один раз: остальное — через offset. */
const MAX_CHARS = 20_000;

function rolesRoot(): string {
  return path.resolve(process.env.TASKFLOW_ROLES_DIR || path.join(os.homedir(), "taskflow", "roles"));
}

/** Папка сессии — единственная раскладка (владелец 04.12.2026):
 *  workspace/threads/<thread-id>/sessions/<id>/files. */
export function sessionWorkspaceDir(role: string, chatId: string, sessionId: string): string {
  const key = sessionWorkspaceKey(chatId, sessionId);
  return chatWorkspacePath(role, chatId, key);
}

function sessionOf(roleId: string, sessionId: string) {
  return readableSessions(roleId).find((s) => s.session_id === sessionId) ?? null;
}

/** Список артефактов сессии. Пусто — папки нет или она пуста. */
export function listSessionArtifacts(
  roleId: string,
  role: string,
  sessionId: string,
): { session: { id: string; chat_id: string; status: string }; files: SessionArtifactEntry[]; materials: Array<{ kind: string; ref: string }> } | { error: string } {
  const access = sessionOf(roleId, sessionId);
  if (!access) return { error: "сессия не найдена или нет доступа" };
  const dir = sessionWorkspaceDir(role, access.chat_id, sessionId);
  const files: SessionArtifactEntry[] = [];
  const walk = (current: string, prefix: string): void => {
    if (files.length >= MAX_FILES) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (files.length >= MAX_FILES) return;
      const full = path.join(current, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      // Служебные папки инструментов и скрытое — не артефакты работы.
      if (entry.isDirectory()) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        walk(full, relative);
      } else if (entry.isFile()) {
        try {
          const stat = fs.statSync(full);
          files.push({ path: relative, bytes: stat.size, modified_at: stat.mtime.toISOString() });
        } catch {
          // файл исчез между readdir и stat — не повод падать
        }
      }
    }
  };
  walk(dir, "");
  const materials = db
    .prepare("SELECT kind, ref FROM session_materials WHERE session_id=? ORDER BY kind, ref")
    .all(sessionId) as Array<{ kind: string; ref: string }>;
  return {
    session: { id: access.session_id, chat_id: access.chat_id, status: access.status },
    files,
    materials,
  };
}

/** Прочитать один артефакт сессии. Путь — относительный, выход наружу запрещён. */
export function readSessionArtifact(
  roleId: string,
  role: string,
  sessionId: string,
  relativePath: string,
  options: { offset?: number } = {},
): { session_id: string; path: string; bytes: number; content: string; truncated: boolean; next_offset: number | null } | { error: string } {
  const access = sessionOf(roleId, sessionId);
  if (!access) return { error: "сессия не найдена или нет доступа" };
  const requested = String(relativePath ?? "").trim();
  if (!requested || requested.includes("\0") || path.isAbsolute(requested)) {
    return { error: "нужен относительный путь внутри папки сессии" };
  }
  const dir = sessionWorkspaceDir(role, access.chat_id, sessionId);
  const resolved = path.resolve(dir, requested);
  // Префикс с разделителем: иначе «…/chatsX» прошёл бы проверку «…/chats».
  if (!resolved.startsWith(path.resolve(dir) + path.sep)) return { error: "выход за папку сессии запрещён" };
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    return { error: "артефакт не найден" };
  }
  if (!stat.isFile()) return { error: "это не файл" };
  // Бинарное не отдаём текстом: роль прочитала бы мусор и решила, что файл битый.
  const buffer = fs.readFileSync(resolved);
  if (buffer.includes(0)) {
    return { session_id: sessionId, path: requested, bytes: stat.size,
      content: "(двоичный файл — содержимое не показано)", truncated: false, next_offset: null };
  }
  const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
  const text = buffer.toString("utf8");
  const slice = text.slice(offset, offset + MAX_CHARS);
  const next = offset + slice.length < text.length ? offset + slice.length : null;
  return {
    session_id: sessionId,
    path: requested,
    bytes: stat.size,
    content: slice,
    truncated: next !== null,
    next_offset: next,
  };
}
