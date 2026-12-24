/**
 * План возобновления оборванного хода роли в чате.
 *
 * Первый модуль нового дерева `src/chat-core/` (владелец 01.12.2026: старое
 * не удалялось, а выключалось, потому что всё связано — развязываем по одному
 * узлу). Здесь только чистая логика: вход — данные, выход — данные. Ни базы,
 * ни файлов, ни часов — поэтому модуль проверяется без подъёма сервера и
 * переносится в отдельный пакет без переписывания.
 *
 * Правила дерева и бюджет — `src/chat-core/README.md`. Границу «наружу нельзя»
 * проверяет `server/scripts/audit/boundary.mjs`.
 *
 * Перенесено без изменения поведения из `runtime/chatTurnResume.ts`
 * (оригинал удалён в том же коммите; тест переехал вместе с кодом).
 */

/** Ход, оборванный прошлым процессом сервера. */
export interface InterruptedTurn {
  turnId: string;
  chatId: string;
  roleId: string;
  triggerMessageId: string | null;
  startedAt: string;
}

/** Одна цель продолжения: кому, по какому сообщению, под каким id доставки. */
export interface ResumeTarget {
  chatId: string;
  roleId: string;
  messageId: string;
  deliveryId: string;
}

/**
 * Чистый отбор: один ход — одна цель продолжения.
 *
 * Повод продолжения — последняя неотвеченная реплика владельца (владелец
 * 15.11.2026: сообщение 18:05:13 пришло в живой ход и после перезапуска не
 * получило ответа вовсе). Если владелец во время хода не писал — продолжаем
 * с повода самого хода. `deliveryId` с префиксом `resume:` — чтобы повторный
 * старт сервера не двоил ответ: доставка с тем же id уже закрыта.
 */
export function planResume(
  turns: InterruptedTurn[],
  unanswered: Record<string, { id: string }[]>,
): ResumeTarget[] {
  const seen = new Set<string>();
  const targets: ResumeTarget[] = [];
  for (const turn of turns) {
    const replies = unanswered[turn.chatId] ?? [];
    const messageId = replies.length ? replies[replies.length - 1].id : turn.triggerMessageId;
    if (!messageId) continue;
    const key = `${turn.chatId}\u0000${turn.roleId}\u0000${messageId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({
      chatId: turn.chatId,
      roleId: turn.roleId,
      messageId,
      deliveryId: `resume:${messageId}`,
    });
  }
  return targets;
}
