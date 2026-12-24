/**
 * Возобновление оборванных ходов роли в чате после перезапуска сервера.
 *
 * Владелец 15.11.2026: «Нужно, чтобы после перезапуска роль самостоятельно
 * стартовала». До этого восстановление кончалось маркером «_Ход прерван
 * перезапуском сервера._» (recoverLiveDrafts) — и всё: роль молчала, а
 * реплика владельца, пришедшая в живой ход, не получала ответа никогда
 * (чат 337a6217: сообщение 18:05:13 осталось без ответа, ход 074e6591).
 *
 * Теперь на старте:
 *   1. `findInterruptedTurns()` собирает ходы, оборванные прошлым процессом
 *      (`chat_live_drafts.status='running'` — живых ходов в памяти после
 *      старта нет, все строки заведомо осиротели);
 *   2. `planResume()` выбирает повод продолжения: последняя неотвеченная
 *      реплика владельца (если он писал во время хода), иначе повод хода;
 *   3. `resumeInterruptedChatTurns()` кладёт durable-доставку в
 *      `chat_message_queue` и запускает тот же путь, что у очереди
 *      (`recoverAgentDelivery`), — ответ ложится в `chat_messages`.
 *
 * Доставка идёт под тем же `resume:<messageId>`, поэтому повторный старт
 * сервера не двоит ответ: `created=false` и строка очереди уже закрыта.
 */
import db from "../db.js";
import { enqueueMessageDelivery, type EnqueueResult } from "./chatQueue.js";
// Чистая часть переехала в новое дерево (владелец 01.12.2026): план продолжения
// не знает о базе и проверяется без сервера. Здесь осталось только то, что
// действительно требует `db` и запуска доставки.
import { planResume } from "../chat-core/context/planResume.js";
import type { InterruptedTurn, ResumeTarget } from "../chat-core/context/planResume.js";

export type { InterruptedTurn, ResumeTarget };

/** Ходы, оборванные прошлым процессом. Читать ДО `recoverLiveDrafts()`:
 *  тот переводит строки в `recovered`. */
export function findInterruptedTurns(): InterruptedTurn[] {
  return db
    .prepare(
      `SELECT turn_id AS turnId, chat_id AS chatId, role_id AS roleId,
              trigger_message_id AS triggerMessageId, started_at AS startedAt
         FROM chat_live_drafts
        WHERE status = 'running'
        ORDER BY started_at`,
    )
    .all() as InterruptedTurn[];
}

/**
 * Реплики владельца (не роли), после которых в чате не было ответа роли.
 * Ограничение по времени (по умолчанию 3 дня) нужно, чтобы старт сервера
 * не поднимал вечную тишину недельной давности.
 */
export function unansweredOwnerMessages(chatId: string, days = 3): { id: string }[] {
  return db
    .prepare(
      `SELECT m.id AS id
         FROM chat_messages m
        WHERE m.chat_id = ?
          AND m.from_user_id NOT LIKE 'role_%'
          AND COALESCE(m.message_type, '') != 'system'
          AND julianday(m.created_at) > julianday('now', ?)
          AND NOT EXISTS (
                SELECT 1 FROM chat_messages r
                 WHERE r.chat_id = m.chat_id
                   AND r.from_user_id LIKE 'role_%'
                   AND (r.reply_to_message_id = m.id OR julianday(r.created_at) > julianday(m.created_at))
              )
        ORDER BY m.created_at`,
    )
    .all(chatId, `-${days} days`) as { id: string }[];
}

export type ResumeStarter = (input: {
  chatId: string;
  roleId: string;
  queueRowId: string;
}) => Promise<unknown>;

/** Запустить продолжение. `start` подставляет вызывающий (index.ts) —
 *  так этот модуль не тянет за собой routes/chats. */
export async function resumeInterruptedChatTurns(input: {
  turns: InterruptedTurn[];
  start: ResumeStarter;
  enqueue?: (input: {
    chatId: string;
    roleId: string;
    deliveryId: string;
    messageId: string;
    payload?: unknown;
  }) => EnqueueResult;
  log?: (line: string) => void;
}): Promise<{ planned: number; started: number; failed: number }> {
  const log = input.log ?? ((line: string) => console.log(line));
  const enqueue = input.enqueue ?? enqueueMessageDelivery;
  const unanswered: Record<string, { id: string }[]> = {};
  for (const turn of input.turns) {
    if (!unanswered[turn.chatId]) unanswered[turn.chatId] = unansweredOwnerMessages(turn.chatId);
  }
  const targets = planResume(input.turns, unanswered);
  let started = 0;
  let failed = 0;
  for (const target of targets) {
    try {
      const queued = enqueue({
        chatId: target.chatId,
        roleId: target.roleId,
        deliveryId: target.deliveryId,
        messageId: target.messageId,
        payload: { hop: 0, mode: "work" },
      });
      if (!queued.created) {
        // Ход уже возобновляли (или сообщение уже отвечено) — второй раз не гоним.
        log(`[chatTurnResume] ${target.chatId}/${target.roleId}: доставка ${target.deliveryId} уже есть — пропускаю`);
        continue;
      }
      await input.start({
        chatId: target.chatId,
        roleId: target.roleId,
        queueRowId: queued.id,
      });
      started += 1;
      log(`[chatTurnResume] ${target.chatId}/${target.roleId}: продолжил с сообщения ${target.messageId}`);
    } catch (error) {
      failed += 1;
      console.warn(
        `[chatTurnResume] ${target.chatId}/${target.roleId}: продолжить не удалось:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  return { planned: targets.length, started, failed };
}

/** Сколько ходов ролям сейчас идёт по черновикам (обновляются раз в секунду).
 *  Нужно остановке сервера: пока ход жив, выходить нельзя — иначе роль
 *  умрёт молча (владелец 15.11.2026, чат 337a6217). */
export function liveTurnCount(freshMinutes = 2): number {
  const row = db
    .prepare(
      `SELECT count(*) AS n FROM chat_live_drafts
        WHERE status = 'running'
          AND julianday(updated_at) > julianday('now', ?)`,
    )
    .get(`-${freshMinutes} minutes`) as { n: number } | undefined;
  return row?.n ?? 0;
}
