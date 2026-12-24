/**
 * Модель сессии TaskFlow по спеке v1.2 §8.
 *
 * В спеке `Thread` (поток сообщений интерфейса) и `Session` (контекст,
 * состояние, воркспейс) — разные сущности. В TaskFlow тред — это строка
 * `chats` (к ней привязаны сообщения, участники и воркспейс через sha256),
 * поэтому `Session` заведена отдельной таблицей `sessions`, а `chats`
 * знает свою активную сессию (`chats.active_session_id`).
 *
 * Типы сессии (§2): root — главная сессия постоянной роли, fork — ветка с
 * собственным тредом, background — сессия автоматизации, child — дочерняя
 * дочерняя сессия вызова без пользовательского треда.
 *
 * Источник (§8, origin): user | role | cron | subagent.
 * Режим контекста (§2): fresh | inherited | explicit. Выбирается явно при
 * создании; автоматический режим по умолчанию спекой не утверждён.
 *
 * Правило вывода ниже — единственный источник истины: миграция
 * `233_chat_session_model` заполняет им существующие строки и триггером —
 * новые, поэтому десяти местам создания чата не нужно помнить о полях.
 */

import crypto from "node:crypto";
import db from "../db.js";
import { startRun } from "./runRegistry.js";
import { writeSessionContext } from "../runtime/roleHome.js";

/** Тип сессии (§2). */
export type SessionType = "root" | "fork" | "background" | "child";

/** Кто инициировал сессию (§8, `origin`). */
export type SessionOrigin = "user" | "role" | "cron" | "subagent";

/** Как сессия получает контекст (§2). */
export type ContextMode = "fresh" | "inherited" | "explicit";

/** Состояние сессии (§8, `status`). */
export type SessionStatus = "active" | "archived";

export const SESSION_TYPES: readonly SessionType[] = ["root", "fork", "background", "child"];
export const SESSION_ORIGINS: readonly SessionOrigin[] = ["user", "role", "cron", "subagent"];
export const CONTEXT_MODES: readonly ContextMode[] = ["fresh", "inherited", "explicit"];

/** Строка `chats` в той части, от которой зависит вывод модели. */
export interface ChatSessionSource {
  id: string;
  kind: string;
  created_by: string;
  task_id?: string | null;
  room_kind?: string | null;
  call_role_id?: string | null;
  branch_of_chat_id?: string | null;
  branch_of_message_id?: string | null;
  parent_chat_id?: string | null;
  archived_at?: string | null;
  created_at?: string | null;
  /** Тип создателя: `human` — владелец, `ai` — роль. */
  creator_type?: string | null;
}

/** Поля сессии, которые выводятся из строки чата. */
export interface DerivedSession {
  /** У child пользовательского треда нет (§8): null. */
  thread_id: string | null;
  type: SessionType;
  origin: SessionOrigin;
  context_mode: ContextMode;
  forked_from_session_id: string | null;
  forked_at_message_id: string | null;
  parent_session_id: string | null;
  continued_from_session_id: string | null;
  status: SessionStatus;
}

/** Идентификатор сессии, заведённой под существующий тред. */
export function sessionIdOfChat(chatId: string): string {
  return "sess:" + chatId;
}

/**
 * Тип сессии. Дочерняя — только вызванная роль (`call_role_id`); ветка —
 * любой чат с родителем; фоновая — комната автозапуска (`room_kind='wake'`),
 * которую переиспользует одна регулярная задача; остальное — корень.
 */
export function sessionTypeOf(chat: ChatSessionSource): SessionType {
  if (chat.call_role_id) return "child";
  if (chat.room_kind === "wake") return "background";
  if (chat.branch_of_chat_id || chat.parent_chat_id) return "fork";
  return "root";
}

/**
 * Источник сессии. `child` — всегда вызванная роль, `background` — всегда cron.
 * Комнаты роли (`personal`, `dm`) инициирует роль, остальное — человек.
 */
export function sessionOriginOf(chat: ChatSessionSource): SessionOrigin {
  const type = sessionTypeOf(chat);
  if (type === "child") return "subagent";
  if (type === "background") return "cron";
  if (chat.room_kind === "personal" || chat.room_kind === "dm") return "role";
  if (chat.creator_type === "ai") return "role";
  return "user";
}

/**
 * Режим контекста. Точка ответвления (`branch_of_message_id`) означает
 * явно выбранный материал — `explicit`; вызванная роль тоже получает только
 * явно переданное (§2). Наследования снимком (`inherited`) пока нет:
 * ветка копирует одно сообщение, поэтому честное значение — `explicit`,
 * корень и фон — `fresh`.
 */
export function contextModeOf(chat: ChatSessionSource): ContextMode {
  const type = sessionTypeOf(chat);
  if (type === "child") return "explicit";
  const parent = chat.branch_of_chat_id ?? chat.parent_chat_id ?? null;
  if (parent && chat.branch_of_message_id) return "explicit";
  return "fresh";
}

/**
 * Происхождение (§8): `forked_from_session_id` — откуда сессия ответвилась,
 * `parent_session_id` — подчинение, только для child,
 * `continued_from_session_id` — преемственность после архивации (пока не
 * заполняется: архив и продолжение — отдельный этап).
 */
export function deriveSession(chat: ChatSessionSource): DerivedSession {
  const type = sessionTypeOf(chat);
  const parentChat = chat.branch_of_chat_id ?? chat.parent_chat_id ?? null;
  return {
    // Child живёт без пользовательского треда (§8).
    thread_id: type === "child" ? null : chat.id,
    type,
    origin: sessionOriginOf(chat),
    context_mode: contextModeOf(chat),
    forked_from_session_id: parentChat ? sessionIdOfChat(parentChat) : null,
    forked_at_message_id: chat.branch_of_message_id ?? null,
    parent_session_id: type === "child" && parentChat ? sessionIdOfChat(parentChat) : null,
      continued_from_session_id: null,
    status: chat.archived_at ? "archived" : "active",
  };
}

/** Материал, на который ссылается explicit-сессия (§8). */
export interface SessionMaterial {
  kind: "message" | "document" | "summary";
  ref: string;
}

/**
 * Материалы, которые сессия получает при создании. Для ветки это сообщение,
 * от которого ответвились (если точка указана); для child — то, что передал
 * родитель (пока заполняется пусто: передача материалов вызванной роли — этап
 * исполнения). Возвращает null, если режим не `explicit`.
 */
export function deriveMaterials(chat: ChatSessionSource): SessionMaterial[] | null {
  if (contextModeOf(chat) !== "explicit") return null;
  const out: SessionMaterial[] = [];
  if (chat.branch_of_message_id) out.push({ kind: "message", ref: chat.branch_of_message_id });
  return out;
}

/** Нарушение инвариантов §8; пустой массив — сессия корректна. */
export function validateSession(session: DerivedSession): string[] {
  const errors: string[] = [];
  if (session.context_mode === "inherited") {
    if (!session.forked_from_session_id) errors.push("inherited без forked_from_session_id");
    if (!session.forked_at_message_id) errors.push("inherited без forked_at_message_id");
  }
  if (session.type === "child" && session.thread_id !== null) {
    errors.push("child не может иметь thread_id");
  }
  if (session.type !== "child" && session.parent_session_id !== null) {
    errors.push("parent_session_id только для child");
  }
  // child одновременно ответвлён от родителя и подчинён ему — это норма.
  return errors;
}

/**
 * Ключ рабочей папки сессии (§9). Корневая сессия треда держит историческую
 * папку по chat_id — иначе существующие рабочие файлы остались бы в стороне.
 * У ветки, фона и child папка своя: иначе две сессии писали бы одноимённые
 * файлы в один каталог, а спека это запрещает.
 */
export function activeSessionIdOf(chatId: string): string | null {
  const row = db.prepare("SELECT active_session_id FROM chats WHERE id = ?").get(chatId) as
    | { active_session_id: string | null }
    | undefined;
  return row?.active_session_id ?? null;
}

export function sessionWorkspaceKey(chatId: string, sessionId: string): string {
  return sessionId === sessionIdOfChat(chatId) ? chatId : sessionId;
}

/**
 * Записи о сессии для базы: строка `sessions` целиком, выведенная из чата.
 * Одна функция на все пути создания — миграция, триггер и продолжение
 * используют один и тот же вывод (§8), поэтому список колонок здесь один.
 */
export const SESSION_COLUMNS = [
  "id", "thread_id", "type", "origin", "forked_from_session_id",
  "forked_at_message_id", "parent_session_id", "continued_from_session_id",
  "context_mode", "status", "workspace",
] as const;

/**
 * Новая сессия треда после архивации (§7): старые сообщения остаются в
 * интерфейсе, тред тот же, активная сессия переключается на новую, а
 * преемственность записана в `continued_from_session_id`. Выжимку старой
 * сессии передают материалом — это `explicit` с kind `summary`; без выжимки
 * новая сессия начинается пустой (`fresh`).
 */
export function continueSession(
  chatId: string,
  previousSessionId: string,
  options: { sessionId: string; workspace?: string | null; summaryMaterial?: string | null },
): { sessionId: string; adapted: string[] } {
  const error = validateContinuation(chatId, previousSessionId, options.sessionId);
  if (error) return { sessionId: "", adapted: [error] };
  const txn = db.transaction(() => {
    db.prepare(
      `INSERT INTO sessions(
         id, owner_role_id, agent_id, thread_id, type, origin, continued_from_session_id, context_mode,
         status, workspace, created_at, updated_at)
       SELECT ?, owner_role_id, agent_id, thread_id, type, origin, id, CASE WHEN ? IS NULL THEN 'fresh' ELSE 'explicit' END,
              'active', ?, datetime('now'), datetime('now')
         FROM sessions WHERE id = ?`,
    ).run(options.sessionId, options.summaryMaterial ?? null, options.workspace ?? null, previousSessionId);
    if (options.summaryMaterial) {
      db.prepare(
        "INSERT OR IGNORE INTO session_materials(session_id, kind, ref) VALUES(?, 'summary', ?)",
      ).run(options.sessionId, options.summaryMaterial);
    }
    db.prepare("UPDATE sessions SET status='archived', updated_at=datetime('now') WHERE id = ?").run(previousSessionId);
    db.prepare("UPDATE chats SET active_session_id = ? WHERE id = ?").run(options.sessionId, chatId);
  });
  txn();
  return { sessionId: options.sessionId, adapted: [] };
}

/** Почему продолжение невозможно; null — можно. */
function validateContinuation(chatId: string, previousSessionId: string, nextSessionId: string): string | null {
  if (nextSessionId === previousSessionId) return "новая сессия должна отличаться от предыдущей";
  const previous = db.prepare("SELECT thread_id, type FROM sessions WHERE id = ?").get(previousSessionId) as
    | { thread_id: string | null; type: string }
    | undefined;
  if (!previous) return "предыдущая сессия не найдена";
  if (previous.thread_id !== chatId) return "сессия принадлежит другому треду";
  if (previous.type === "child") return "child не продолжается: у него нет треда";
  if (db.prepare("SELECT 1 FROM sessions WHERE id = ?").get(nextSessionId)) return "такой session_id уже занят";
  return null;
}

/**
 * Фоновая сессия (§2, `type='background'`): автоматизация, у которой нет
 * пользовательского треда, но есть свой контекст и воркспейс. Заводится на
 * каждый фоновый запуск — расписание, повтор блокировки, фоновая команда —
 * и связывается с запуском в реестре исполнения (`runs.kind='background'`).
 *
 * Тред передаём, если он есть (комната автозапуска), иначе `null`: у
 * автоматизации пользовательского потока сообщений нет. Режим контекста по
 * умолчанию `fresh` — расписание не должно тянуть вчерашний разговор.
 */
export function registerBackgroundSession(input: {
  roleId: string;
  taskId?: string | null;
  threadId?: string | null;
  reason?: string;
  contextMode?: ContextMode;
}): { sessionId: string; runId: string } {
  const sessionId = `sess:bg:${crypto.randomUUID()}`;
  const contextMode = input.contextMode ?? "fresh";
  db.prepare(
    `INSERT INTO sessions(id, owner_role_id, thread_id, type, origin, context_mode, status, workspace, created_at, updated_at)
     VALUES(?,?,?,'background','cron',?,'active',?,datetime('now'),datetime('now'))`,
  ).run(sessionId, input.roleId, input.threadId ?? null, contextMode,
    input.threadId ? sessionWorkspaceKey(input.threadId, sessionId) : null);
  const role = db.prepare("SELECT role_key FROM users WHERE id=?").get(input.roleId) as {role_key:string|null}|undefined;
  const roleKey = role?.role_key ?? (input.roleId === "u-secretary" ? "secretary" : null);
  if (roleKey) {
    try {
      writeSessionContext(roleKey,sessionId,{kind:"background",context_mode:contextMode},input.threadId);
    } catch (error) {
      console.warn("[background] папка сессии не создана:",error instanceof Error?error.message:String(error));
    }
  }
  const run = startRun({
    kind: "background",
    chatId: input.threadId ?? null,
    sessionId,
    roleId: input.roleId,
    taskId: input.taskId ?? null,
  });
  return { sessionId, runId: run.run.id };
}

/**
 * Сессии, доступные роли для чтения (§7). Правило одно на все типы (канон §4):
 * читает участник треда, владелец сессии (`owner_role_id`) или родитель
 * дочерней. Архивные сессии живут дальше — история не пропадает, писать в них
 * нельзя. Child своего треда не имеет (`thread_id IS NULL`), поэтому его чат —
 * это `sess:<chatId>`: раньше `WHERE s.thread_id IS NOT NULL` выкидывал дочек
 * целиком, включая родителя (аудит 02.12.2026, п. 4).
 */
export function readableSessions(roleId: string): Array<{
  session_id: string; chat_id: string; title: string | null; type: string;
  context_mode: string; status: string; when: string; messages: number;
}> {
  return db
    .prepare(
      `SELECT s.id AS session_id,
              COALESCE(s.thread_id, substr(s.id, 6)) AS chat_id,
              c.title AS title,
              s.type, s.context_mode, s.status, s.updated_at AS "when",
              (SELECT COUNT(*) FROM chat_messages m
                WHERE m.chat_id = COALESCE(s.thread_id, substr(s.id, 6))) AS messages
         FROM sessions s
         LEFT JOIN chats c ON c.id = COALESCE(s.thread_id, substr(s.id, 6))
         LEFT JOIN chat_members cm ON cm.chat_id = s.thread_id AND cm.member_id = ?
         LEFT JOIN sessions p ON p.id = s.parent_session_id
         LEFT JOIN chat_members pcm ON pcm.chat_id = p.thread_id AND pcm.member_id = ?
         LEFT JOIN chat_members ccm ON ccm.chat_id = substr(s.id, 6) AND ccm.member_id = ?
        WHERE (s.type <> 'background' OR s.thread_id IS NOT NULL)
          AND (
            (s.thread_id IS NOT NULL AND cm.member_id IS NOT NULL)
            OR s.owner_role_id = ?
            OR (s.parent_session_id IS NOT NULL
                AND (pcm.member_id IS NOT NULL OR ccm.member_id IS NOT NULL))
          )
        ORDER BY s.updated_at DESC`,
    )
    .all(roleId, roleId, roleId, roleId) as Array<{ session_id: string; chat_id: string; title: string | null; type: string;
      context_mode: string; status: string; when: string; messages: number }>;
}

/**
 * Сообщения конкретной сессии — только чтение (§7). Границы держат доступ:
 * сессия должна принадлежать треду, где роль участник.
 */
export function sessionMessages(roleId: string, sessionId: string, options: { limit?: number; before?: number | null } = {}) {
  const access = readableSessions(roleId).find((s) => s.session_id === sessionId);
  if (!access) return { error: "сессия не найдена или нет доступа" as const };
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const rows = db
    .prepare(
      `SELECT m.id, m.from_user_id, u.name AS author, m.text, m.created_at, m.rowid AS rid
         FROM chat_messages m LEFT JOIN users u ON u.id = m.from_user_id
        WHERE m.chat_id = ? AND COALESCE(m.message_type, '') != 'system'
          AND (? IS NULL OR m.rowid < ?)
          AND m.rowid <= COALESCE((SELECT MAX(m2.rowid) FROM chat_messages m2
                WHERE m2.chat_id = m.chat_id), 0)
        ORDER BY m.rowid DESC LIMIT ?`,
    )
    .all(access.chat_id, options.before ?? null, options.before ?? null, limit) as Array<any>;
  return {
    session: { id: access.session_id, chat_id: access.chat_id, title: access.title, status: access.status,
      context_mode: access.context_mode, архив: access.status === "archived" },
    сообщений: rows.length,
    // Архив читается, но не пишется: режим явный, чтобы роль не пыталась продолжить.
    read_only: true,
    дальше: rows.length === limit ? rows[rows.length - 1].rid : null,
    сообщения: rows.reverse().map((r) => ({ id: r.id, кто: r.author ?? r.from_user_id, когда: r.created_at + " UTC", текст: r.text })),
  };
}

/**
 * Сменить режим контекста у сессии, заведённой триггером (§2).
 *
 * Триггер знает только строку чата, поэтому ветка с точкой ответвления
 * получает `explicit`. Но если владелец выбрал «наследовать контекст» —
 * режим `inherited`: контекст родительской сессии до точки снимка. Такой
 * режим §8 проверяет CHECK-ем, поэтому источник и точка обязательны.
 *
 * `fresh` стирает материалы: сессия начинает с чистого листа.
 */
export function setSessionContextMode(
  chatId: string,
  sessionId: string,
  mode: ContextMode,
  options: { forkedFromSessionId?: string | null; forkedAtMessageId?: string | null } = {},
): { ok: boolean; error?: string } {
  const session = db.prepare("SELECT thread_id FROM sessions WHERE id = ?").get(sessionId) as
    | { thread_id: string | null }
    | undefined;
  if (!session) return { ok: false, error: "сессия не найдена" };
  if (session.thread_id !== chatId) return { ok: false, error: "сессия принадлежит другому треду" };
  if (mode === "inherited") {
    if (!options.forkedFromSessionId || !options.forkedAtMessageId)
      return { ok: false, error: "inherited требует источник и точку снимка" };
  }
  db.transaction(() => {
    db.prepare(
      `UPDATE sessions SET context_mode = ?, forked_from_session_id = ?, forked_at_message_id = ?,
         updated_at = datetime('now') WHERE id = ?`,
    ).run(mode, mode === "inherited" ? options.forkedFromSessionId! : null,
      mode === "inherited" ? options.forkedAtMessageId! : null, sessionId);
    if (mode !== "explicit") db.prepare("DELETE FROM session_materials WHERE session_id = ?").run(sessionId);
  })();
  return { ok: true };
}

/**
 * Контекст родителя до точки снимка для `inherited`-сессии (§2): что
 * унаследовать — решает вызывающий, здесь только запись о решении.
 */
export function inheritedFrom(sessionId: string): { sessionId: string; atMessageId: string } | null {
  const row = db
    .prepare("SELECT forked_from_session_id, forked_at_message_id, context_mode FROM sessions WHERE id = ?")
    .get(sessionId) as { forked_from_session_id: string | null; forked_at_message_id: string | null; context_mode: string } | undefined;
  if (!row || row.context_mode !== "inherited") return null;
  if (!row.forked_from_session_id || !row.forked_at_message_id) return null;
  return { sessionId: row.forked_from_session_id, atMessageId: row.forked_at_message_id };
}

/**
 * SQL-выражения того же правила — для миграции (старые строки) и триггера
 * (новые строки). Сверяются с функциями выше в test/chatSessionModel.test.ts,
 * чтобы правило не разъехалось.
 */
const typeSql = (p: string) =>
  `CASE WHEN ${p}call_role_id IS NOT NULL THEN 'child'
        WHEN ${p}room_kind = 'wake' THEN 'background'
        WHEN ${p}branch_of_chat_id IS NOT NULL OR ${p}parent_chat_id IS NOT NULL THEN 'fork'
        ELSE 'root' END`;

const originSql = (p: string, creatorType: string) =>
  `CASE WHEN ${p}call_role_id IS NOT NULL THEN 'subagent'
        WHEN ${p}room_kind = 'wake' THEN 'cron'
        WHEN ${p}room_kind IN ('personal','dm') THEN 'role'
        WHEN ${creatorType} = 'ai' THEN 'role'
        ELSE 'user' END`;

const contextSql = (p: string) =>
  `CASE WHEN ${p}call_role_id IS NOT NULL THEN 'explicit'
        WHEN (${p}branch_of_chat_id IS NOT NULL OR ${p}parent_chat_id IS NOT NULL)
             AND ${p}branch_of_message_id IS NOT NULL THEN 'explicit'
        ELSE 'fresh' END`;

const parentChatSql = (p: string) => `COALESCE(${p}branch_of_chat_id, ${p}parent_chat_id)`;

/** Заполнение существующих строк: `c` — псевдоним `chats`, тип создателя подзапросом. */
export const CHAT_SESSION_BACKFILL_SQL = {
  type: typeSql("c."),
  origin: originSql("c.", "(SELECT u.type FROM users u WHERE u.id = c.created_by)"),
  context: contextSql("c."),
  forkedFrom:
    `CASE WHEN ${parentChatSql("c.")} IS NULL THEN NULL ELSE 'sess:' || ${parentChatSql("c.")} END`,
  parentSession:
    `CASE WHEN c.call_role_id IS NOT NULL AND ${parentChatSql("c.")} IS NOT NULL THEN 'sess:' || ${parentChatSql("c.")} ELSE NULL END`,
  status: `CASE WHEN c.archived_at IS NOT NULL THEN 'archived' ELSE 'active' END`,
  threadId: `CASE WHEN c.call_role_id IS NOT NULL THEN NULL ELSE c.id END`,
};

/** Триггер для новой строки: `NEW.*`, тип создателя подзапросом. */
export const CHAT_SESSION_TRIGGER_SQL = {
  type: typeSql("NEW."),
  origin: originSql("NEW.", "(SELECT u.type FROM users u WHERE u.id = NEW.created_by)"),
  context: contextSql("NEW."),
  forkedFrom:
    `CASE WHEN ${parentChatSql("NEW.")} IS NULL THEN NULL ELSE 'sess:' || ${parentChatSql("NEW.")} END`,
  threadId: `CASE WHEN NEW.call_role_id IS NOT NULL THEN NULL ELSE NEW.id END`,
  materials:
    `CASE WHEN ${contextSql("NEW.")} = 'explicit' AND NEW.branch_of_message_id IS NOT NULL THEN NEW.branch_of_message_id ELSE NULL END`,
  parentSession:
    `CASE WHEN NEW.call_role_id IS NOT NULL AND ${parentChatSql("NEW.")} IS NOT NULL THEN 'sess:' || ${parentChatSql("NEW.")} ELSE NULL END`,
};
