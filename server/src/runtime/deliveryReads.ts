/**
 * Чтения для доставки сообщений (владелец 01.12.2026).
 *
 * Здесь живут только SQL-запросы и разбор их результата — ровно те же запросы,
 * что были в `deliverTopicToWork` / `deliverChatToWork` до переноса. Никаких
 * решений и никаких записей: правило — в `chat-core/context/deliveryDecision.ts`,
 * эффекты — в `runtime/deliverySink.ts`.
 *
 * Зачем отдельный файл: `chat-core` внутрь себя базу не пускает (правило 1 в
 * `chat-core/README.md`), а знать «есть ли слот в старте» без базы нельзя.
 */

import db from "../db.js";
import { roleUserId } from "../roleRouting.js";
import { resolveTopicSlot } from "./slotSession.js";
import { saturated } from "../chat-core/context/deliveryDecision.js";
import type { DeliveryReads, DeliveryRunRef, DeliverySlotRef } from "../chat-core/ports/delivery.js";

/** Ход роли в том виде, в котором его видит доставка. */
export interface DeliveryRunSource {
  runId: string;
  taskId: string;
  subtaskId?: string;
}

export function toRunRef(run: DeliveryRunSource): DeliveryRunRef {
  return { runId: run.runId, taskId: run.taskId, subtaskId: run.subtaskId };
}

/** Слоты роли, которые ждут старта: тот же запрос, что был в `deliverChatToWork`. */
const STARTING_SLOTS_SQL = `SELECT s.id,s.task_id FROM subtasks s JOIN tasks t ON t.id=s.task_id WHERE s.agent_id=? AND s.done=0 AND s.agent_state='in_progress' AND EXISTS(SELECT 1 FROM role_run_jobs j WHERE j.task_id=s.task_id AND j.status IN ('queued','running')) AND t.status='active' AND t.archived_at IS NULL AND (? IS NULL OR s.id=?)`;

/** Старт слота внутри темы: тот же запрос, что был в `deliverTopicToWork`. */
const TOPIC_STARTING_SQL = "SELECT 1 FROM subtasks WHERE task_id=? AND agent_id=? AND agent_state='in_progress' AND done=0 AND (? IS NULL OR plan_node_key=?)";

export function createDeliveryReads(handle: Pick<typeof db, "prepare"> = db): DeliveryReads {
  return {
    startingSlots({ roleId, recipientSubtaskId, runsActive }) {
      if (runsActive) return { count: 0, slot: null };
      const rows = handle
        .prepare(STARTING_SLOTS_SQL)
        .all(roleUserId(roleId), recipientSubtaskId ?? null, recipientSubtaskId ?? null) as {
        id: string;
        task_id: string;
      }[];
      const slot: DeliverySlotRef | null =
        rows.length === 1 ? { subtaskId: rows[0].id, taskId: rows[0].task_id } : null;
      return { count: saturated(rows.length), slot };
    },

    topicStart({ taskId, roleId, slotKey, runsActive }) {
      if (runsActive) return { starting: false, slot: null };
      const starting = !!handle
        .prepare(TOPIC_STARTING_SQL)
        .get(taskId, roleUserId(roleId), slotKey ?? null, slotKey ?? null);
      if (!starting) return { starting: false, slot: null };
      const target = resolveTopicSlot(taskId, roleId, slotKey);
      return { starting: true, slot: target ? { subtaskId: target.id, taskId } : null };
    },

    messageChatId(messageId, fallbackChatId) {
      const row = handle
        .prepare("SELECT chat_id FROM chat_messages WHERE id=?")
        .get(messageId) as { chat_id: string | null } | undefined;
      return row?.chat_id ?? fallbackChatId;
    },
  };
}
