import fs from "node:fs";
import path from "node:path";
import db, { DB_PATH } from "../db.js";
import { cancelQuestionsForChat } from "./chatQuestions.js";

/**
 * Уборка лишних чатов (карточка 0b7a8b81…, 21.10.2026).
 *
 * Три правила живут здесь, чтобы маршрут и тесты говорили об одном и том же:
 *
 *  1. ПРАВО УБИРАТЬ. Личные и групповые переписки (room_kind: dm,
 *     personal, handoff, wake) — только тот, кто их завёл; постоянную
 *     общую комнату убрать нельзя. Комнат задач больше нет.
 *
 *  2. УБРАТЬ = АРХИВИРОВАТЬ. Строки не стираются: чат получает closed_at
 *     (уходит из общего списка, новые сообщения не принимаются) и
 *     archived_at (явная отметка уборки — её не снимает возвращение задачи в
 *     работу, в отличие от закрытия темы вместе с задачей). История,
 *     счётчики и статистика по задачам остаются в базе.
 *
 *  3. МАССОВАЯ УБОРКА берёт только пустые темы задач: без сообщений, без
 *     строк в очереди доставки, не тронутые два часа, без живых попыток.
 *     Личные и групповые переписки в кандидаты не попадают никогда.
 */

/** Строка чата в том виде, в каком её видит правило прав. */
export interface ChatRoomRow {
  id: string;
  created_by: string | null;
  task_id: string | null;
  project_id: string | null;
  parent_chat_id: string | null;
  room_kind: string | null;
  closed_at: string | null;
  archived_at?: string | null;
}

export type ArchiveRight =
  | { allowed: true }
  | { allowed: false; reason: string };

/**
 * Кто вправе убрать чат.
 *
 * Проверка членства (участник ли вызывающий этой комнаты) — на маршруте
 * (isMember): сюда приходят с уже проверенным доступом к чату.
 */
export function archiveRight(chat: ChatRoomRow, userId: string, trackerOwner = false): ArchiveRight {
  // Постоянная общая комната — не переписка, её убирать нельзя.
  if (chat.room_kind === "common")
    return { allowed: false, reason: "общую комнату убрать нельзя" };
  // В личной комнате старый создатель может не совпадать с владельцем трекера.
  if (chat.room_kind === "personal" && trackerOwner) return { allowed: true };
  // Личные и групповые переписки — только создатель.
  if (chat.created_by !== userId)
    return { allowed: false, reason: "убрать чат может только его создатель" };
  return { allowed: true };
}

/**
 * Архивировать чат: пометить закрытым и убранным. Строки не трогаем —
 * сообщения, счётчики и статистика остаются в базе.
 */
export function archiveChat(chatId: string): void {
  db.prepare(
    `UPDATE chats
        SET closed_at = COALESCE(closed_at, datetime('now')),
            archived_at = COALESCE(archived_at, datetime('now'))
      WHERE id = ?`,
  ).run(chatId);
  // Убранный чат ответить уже не даст: его открытые вопросы снимаем, иначе
  // они навсегда висят в «Нужен ответ» (31.10.2026).
  cancelQuestionsForChat(chatId);
}

/**
 * Вернуть чат из архива: снимаем и уборку, и отметку закрытия — комната снова
 * обычная и принимает сообщения. Владелец 08.11.2026: «заархивировать, чтобы
 * если что, потом когда-нибудь вернуть».
 */
export function unarchiveChat(chatId: string): void {
  db.prepare(
    `UPDATE chats SET archived_at = NULL, closed_at = NULL WHERE id = ?`,
  ).run(chatId);
}

/** Убран ли чат человеком (в отличие от темы, закрытой вместе с задачей). */
export function isArchived(chat: { archived_at?: string | null }): boolean {
  return Boolean(chat.archived_at);
}

/** Строка чата в том виде, в каком её видит правило прав. */
export function chatRoomRow(chatId: string): ChatRoomRow | undefined {
  return db
    .prepare(
      `SELECT id, created_by, task_id, project_id, parent_chat_id, room_kind,
              closed_at, archived_at
         FROM chats WHERE id = ?`,
    )
    .get(chatId) as ChatRoomRow | undefined;
}

/** Кандидат на уборку — пустая тема задачи. */
export interface CleanupCandidate {
  id: string;
  title: string | null;
  task_id: string | null;
  task_title: string | null;
  project_id: string | null;
  updated_at: string;
  messages: number;
  queue: number;
}

/** Сколько часов тема должна лежать нетронутой, чтобы попасть в уборку. */
export const CLEANUP_MIN_IDLE_HOURS = 2;

/**
 * Кандидаты на массовую уборку — пустые темы задач.
 *
 * Условия (все должны выполняться):
 *   • это комната задачи (room_kind='task'), не личная переписка;
 *   • ни одного сообщения и ни одной строки в очереди доставки;
 *   • тема не тронута последние CLEANUP_MIN_IDLE_HOURS часов;
 *   • у задачи нет живой попытки (ended_at IS NULL) — ход не идёт;
 *   • карточка не в работе (taskIsInWork): свой agent_state или
 *     незакрытый шаг роли — убирать рабочее место роли нельзя;
 *   • тема ещё не убрана и не закрыта.
 *
 * Порядок — от самой старой: так уборка съедает именно залежавшееся.
 */
export function cleanupCandidates(_limit = 500): CleanupCandidate[] {
  // Комнат задач нет: у карточки только комментарии в её ленте.
  return [];
}

/**
 * Убрать кандидатов: архивировать каждого. Возвращает id убранных чатов.
 * Отбор кандидатов делается ЗДЕСЬ, в момент уборки, а не берётся из тела
 * запроса: список мог устареть между предпросмотром и подтверждением, а
 * правило «не трогать живое» должно соблюдаться на самом моменте архивирования.
 */
export function runCleanup(_limit = 500): string[] {
  return [];
}

/** Владелец может явно удалить любой чат без архива. Для остальных права прежние. */
export function purgeRight(
  chat: ChatRoomRow,
  userId: string,
  trackerOwner: boolean,
): ArchiveRight {
  if (trackerOwner) return { allowed: true };
  if (chat.room_kind === "common")
    return { allowed: false, reason: "общую комнату удалить нельзя" };
  if (chat.room_kind === "personal")
    return { allowed: false, reason: "личная комната роли не удаляется" };
  if (chat.created_by === userId) return { allowed: true };
  return { allowed: false, reason: "удалить чат может только его создатель" };
}

/** Каталог вложений — тот же, что у routes/attachments.ts, без лишней связи. */
function uploadsDir(): string {
  return process.env.UPLOAD_DIR || path.join(path.dirname(DB_PATH), "uploads");
}

export interface PurgeCounts {
  messages: number;
  attachments: number;
  queue: number;
  questions: number;
}

/**
 * Окончательное удаление: сообщения, вложения (и их файлы), участники, сессии,
 * очередь доставки, открытые вопросы и сам чат. Откат невозможен — в этом и
 * смысл действия; перед вызовом ходы чата должны быть остановлены.
 */
export function purgeChat(chatId: string): PurgeCounts {
  const count = (sql: string) => (db.prepare(sql).get(chatId) as { n: number }).n;
  const counts: PurgeCounts = {
    messages: count("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_id = ?"),
    attachments: count(
      `SELECT COUNT(*) AS n FROM attachments a JOIN chat_messages m ON m.id = a.chat_message_id
        WHERE m.chat_id = ?`,
    ),
    queue: count("SELECT COUNT(*) AS n FROM chat_message_queue WHERE chat_id = ?"),
    questions: count("SELECT COUNT(*) AS n FROM chat_questions WHERE chat_id = ?"),
  };
  const files = db
    .prepare(
      `SELECT a.stored_name FROM attachments a JOIN chat_messages m ON m.id = a.chat_message_id
        WHERE m.chat_id = ?`,
    )
    .all(chatId) as Array<{ stored_name: string }>;
  const dir = uploadsDir();
  const txn = db.transaction(() => {
    // Старое parent_chat_id каскадирует удаление чатов. Отвязываем потомков
    // до удаления выбранной комнаты; у новой ветки также убираем ссылку
    // на исходное сообщение. Вложенные связи потомков при этом сохраняются.
    db.prepare(`UPDATE chats SET parent_chat_id=NULL, project_id=NULL WHERE parent_chat_id=?`).run(chatId);
    db.prepare(`UPDATE chats SET branch_of_chat_id=NULL, branch_of_message_id=NULL WHERE branch_of_chat_id=?`).run(chatId);
    // Вопросы роли держат chat_id без FK — снимаем сами.
    db.prepare("DELETE FROM chat_questions WHERE chat_id = ?").run(chatId);
    // Закреплённое сообщение — ссылка на сообщение, мешает каскаду.
    db.prepare("UPDATE chats SET pinned_message_id = NULL WHERE id = ?").run(chatId);
    // Остальное (сообщения, вложения, участники, сессии, очередь, топики,
    // обсуждения, выжимки, настройки) уходит каскадом по FK.
    db.prepare("DELETE FROM chats WHERE id = ?").run(chatId);
  });
  txn();
  for (const file of files) {
    try {
      fs.rmSync(path.join(dir, file.stored_name), { force: true });
    } catch {
      /* файл уже удалён или недоступен — строка из базы уже ушла */
    }
  }
  return counts;
}
