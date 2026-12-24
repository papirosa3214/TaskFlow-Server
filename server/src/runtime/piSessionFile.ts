// Файл сессии внешнего Pi-участника — по схеме владельца 04.12.2026:
// <роль>/workspace/threads/<thread-id>/sessions/<session-id>/messages.jsonl.
//
// Pi не спрашивает, куда класть историю: он пишет в
// <agent-dir>/sessions/<папка проекта>/<время>_<id>.jsonl, а путь хранит
// pi-acp в ~/.pi/pi-acp/session-map.json. Поэтому по концу хода файл
// переносится в папку сессии и путь в карте переписывается: следующий ход
// Pi продолжает уже messages.jsonl (restoreSession передаёт --session <файл>).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sessionHistoryFile, touchSessionContext } from "./roleHome.js";

type SessionMap = { version: number; sessions: Record<string, { sessionId: string; cwd: string; sessionFile: string; updatedAt?: string }> };

export function piAcpSessionMapPath(home: string = os.homedir()): string {
  return path.join(home, ".pi", "pi-acp", "session-map.json");
}

function readMap(file: string): SessionMap {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as SessionMap;
    if (parsed && typeof parsed === "object" && parsed.sessions && typeof parsed.sessions === "object") {
      return parsed;
    }
  } catch {
    /* карты нет — создадим */
  }
  return { version: 1, sessions: {} };
}

function writeMap(file: string, map: SessionMap): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + ".tmp";
  fs.writeFileSync(temporary, JSON.stringify(map, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(temporary, file);
}

/** Перенести файл в target. Разные файловые системы (/tmp и домашняя) —
 *  копия с удалением. */
function moveFile(source: string, target: string): void {
  try {
    fs.renameSync(source, target);
  } catch {
    fs.copyFileSync(source, target);
    fs.unlinkSync(source);
  }
}

/**
 * Привести файл сессии Pi к папке роли. Возвращает путь messages.jsonl или null,
 * если переносить нечего (карта не знает сессию, файла нет).
 * Ошибок не бросает: схема папок не должна ронять ответ в чате.
 */
export function adoptPiSessionFile(
  role: string,
  sessionKey: string,
  sessionId: string | null,
  options: { mapPath?: string; chatId?: string } = {},
): string | null {
  if (!sessionId) return null;
  const file = options.mapPath ?? piAcpSessionMapPath();
  try {
    const map = readMap(file);
    const entry = map.sessions[sessionId];
    const target = sessionHistoryFile(role, sessionKey, options.chatId);
    const source = entry?.sessionFile;
    if (source && path.resolve(source) !== path.resolve(target) && fs.existsSync(source)) {
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      // Целевой файл уже полнее — источник устарел (сессия продолжалась с
      // нового пути), тогда переносить нечего.
      const sourceSize = fs.statSync(source).size;
      const targetSize = fs.existsSync(target) ? fs.statSync(target).size : -1;
      if (targetSize >= sourceSize) fs.unlinkSync(source);
      else moveFile(source, target);
    }
    if (!fs.existsSync(target)) return null;
    if (!entry || path.resolve(entry.sessionFile) !== path.resolve(target)) {
      const cwd = entry?.cwd ?? process.cwd();
      map.sessions[sessionId] = { sessionId, cwd, sessionFile: target, updatedAt: new Date().toISOString() };
      writeMap(file, map);
    }
    touchSessionContext(role, sessionKey, {
      role,
      ...(options.chatId ? { chat_id: options.chatId } : {}),
      session_id: sessionKey,
      layout: "workspace/threads/<thread-id>/sessions/<session-id>",
      history: path.basename(target),
    }, options.chatId);
    return target;
  } catch (error) {
    console.warn("[chats] файл сессии Pi не перенесён:", error instanceof Error ? error.message : error);
    return null;
  }
}
