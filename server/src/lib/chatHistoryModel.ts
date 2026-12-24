import db from "../db.js";

/**
 * История чата для модели (владелец 08.11.2026; спецификация
 * `docs/2026-11-08-role-slot-chat-branches-spec.md` §5 «Изоляция личного
 * контекста»).
 *
 * В историю входа модели НЕ попадают:
 *  • карточки обращения (`steps.coordination`) — переговоры другой сессии или
 *    дочернего слота, это отображение, а не разговор этой комнаты;
 *  • служебные метки сессии (`is_session_marker`).
 *
 * До этого фильтра у обеих выборок истории карточка обращения попадала в
 * промпт строкой «Разработчик → Критик: вопрос в очереди» и личная сессия
 * роли начинала «помнить» чужие переговоры.
 */
export const HISTORY_SELECT = `SELECT m.task_id, m.id, m.from_user_id, m.text, m.created_at, m.recipient_subtask_id, m.subtask_id, f.name as from_name,
        (SELECT group_concat(a.file_name, ', ') FROM attachments a
          WHERE a.chat_message_id = m.id) as attachments
   FROM chat_messages m
   LEFT JOIN users f ON f.id = m.from_user_id`;

/**
 * Условие «это строка для модели, а не отображаемая карточка».
 *
 * Служебные сообщения (`message_type='system'`) — это карточки и уведомления
 * интерфейса: обращение роли к коллеге, чип «Память обновлена», «срок истёк».
 * Выжимка (`chatCheckpoint`) такие строки не берёт с самого начала; история
 * теперь по тому же правилу. Проверка координации по `steps` оставлена как
 * страховка на случай карточки, записанной без служебного типа.
 */
export function modelHistorySql(alias = "m"): string {
  const p = alias ? `${alias}.` : "";
  const coordination = `(CASE WHEN json_valid(${p}steps) THEN COALESCE(json_type(${p}steps, '$.coordination'), '') ELSE '' END)`;
  return `COALESCE(${p}is_session_marker, 0) = 0 AND COALESCE(${p}message_type, '') != 'system' AND ${coordination} <> 'object'`;
}

/**
 * Граница «Новая сессия» (владелец 20.11.2026): метка кладётся от имени роли,
 * которой сбросили сессию. Всё, что в чате было до последней такой метки,
 * в историю модели не попадает — роль начинает с нуля и дальше копит
 * сообщения после метки. Нужное из прошлого она достаёт поиском по перепискам.
 */
export const AFTER_SESSION_MARKER_SQL = `AND m.rowid > COALESCE(
  (SELECT MAX(rowid) FROM chat_messages WHERE chat_id = m.chat_id AND from_user_id = ? AND is_session_marker = 1), 0)`;

/** Что нового после последнего хода роли — продолжение сессии. */
export function historySince(chatId: string, triggerId: string, selfId: string, limit: number): unknown[] {
  return db
    .prepare(
      `${HISTORY_SELECT}
        WHERE m.chat_id = ? AND m.id != ? AND ${modelHistorySql("m")}
          AND m.rowid > COALESCE(
            (SELECT MAX(rowid) FROM chat_messages WHERE chat_id = ? AND from_user_id = ?), 0)
          AND m.rowid < (SELECT rowid FROM chat_messages WHERE id = ?)
          ${AFTER_SESSION_MARKER_SQL}
        ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`,
    )
    .all(chatId, triggerId, chatId, selfId, triggerId, selfId, limit);
}

/** После «Новая сессия» в ленте есть маркер — память/БЗ/проекты в ход не кладём. Свод правил роли остаётся в системном промпте. */
export function skipChatProjectKnowledge(chatId: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM chat_messages WHERE chat_id = ? AND COALESCE(is_session_marker, 0) = 1 LIMIT 1").get(chatId),
  );
}

/** Первый ход сессии — история до сообщения-триггера. */
export function historyBefore(chatId: string, triggerId: string, limit: number, selfId?: string): unknown[] {
  return db
    .prepare(
      `${HISTORY_SELECT}
        WHERE m.chat_id = ? AND m.id != ? AND ${modelHistorySql("m")}
          AND m.rowid < (SELECT rowid FROM chat_messages WHERE id = ?)
          ${selfId ? AFTER_SESSION_MARKER_SQL : ""}
        ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`,
    )
    .all(...(selfId ? [chatId, triggerId, triggerId, selfId, limit] : [chatId, triggerId, triggerId, limit]));
}

/**
 * История первого хода с учётом наследования снимком (§2).
 *
 * Ветка с `inherited` получила копию одного сообщения, но контекст родителя
 * до точки ответвления ей нужен целиком — иначе «наследование» оставалось бы
 * словом. Отдаём историю родительского треда до точки снимка, затем историю
 * самой ветки. `fresh` и `explicit` ведут себя как раньше: только свой тред.
 */
export function historyForSessionStart(
  chatId: string,
  triggerId: string,
  limit: number,
  selfId: string | undefined,
  inherited: { sessionId: string; atMessageId: string } | null,
): unknown[] {
  const own = historyBefore(chatId, triggerId, limit, selfId) as Array<Record<string, unknown>>;
  if (!inherited) return own;
  const row = db.prepare("SELECT thread_id FROM sessions WHERE id = ?").get(inherited.sessionId) as
    | { thread_id: string | null }
    | undefined;
  const parentChatId = row?.thread_id;
  if (!parentChatId || parentChatId === chatId) return own;
  const parentRows = db
    .prepare(
      `${HISTORY_SELECT}
        WHERE m.chat_id = ? AND m.id != ? AND ${modelHistorySql("m")}
          AND m.rowid <= (SELECT rowid FROM chat_messages WHERE id = ?)
        ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`,
    )
    .all(parentChatId, inherited.atMessageId, inherited.atMessageId, limit) as Array<Record<string, unknown>>;
  const seen = new Set(own.map((m) => String(m.id ?? "")));
  return [...parentRows.filter((m) => !seen.has(String(m.id ?? ""))), ...own];
}
