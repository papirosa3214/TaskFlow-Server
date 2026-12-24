/**
 * Запись журнала смысла → память роли (владелец 02.12.2026).
 *
 * Владелец сформулировал два уровня памяти:
 *   • память (AgentMemory) — контекст и СМЫСЛЫ: тезисы, решения, причины;
 *   • архив чата (chat_messages) — СЫРЫЕ сообщения, ищутся инструментом, когда
 *     нужна точная формулировка договорённости.
 *
 * Поэтому в память уходит только запись журнала — уже сжатый смысл — и ссылка
 * на чат, по которому можно найти дословность поиском. Сырые сообщения сюда не
 * попадают никогда: это не наша работа дублировать архив в память.
 *
 * Здесь только текст записи: без сети, без базы.
 */

/** Куда в записи указан путь к сырому тексту — его и ищут инструментом. */
export function essenceMemoryText(input: {
  chatTitle: string | null;
  chatId: string;
  role: string;
  createdAt: string;
  summary: string;
}): string {
  const date = String(input.createdAt ?? "").slice(0, 10);
  const title = input.chatTitle?.trim() || input.chatId;
  const body = String(input.summary ?? "").trim();
  return [
    `Журнал чата «${title}» (роль ${input.role}, ${date}):`,
    body,
    `Точные формулировки — поиском по сообщениям чата ${input.chatId}.`,
  ].join("\n");
}

/** Идентичность записи в памяти: одна группа на чат и роль, чтобы не плодить сущности. */
export function essenceMemoryIdentity(role: string, chatId: string): string {
  return `taskflow:chat-essence:${role}:${chatId}`;
}
