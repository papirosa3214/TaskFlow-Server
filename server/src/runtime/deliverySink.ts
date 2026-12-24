/**
 * Эффекты доставки поверх базы и живого хода (владелец 01.12.2026).
 *
 * Реализация порта `DeliverySink` из `chat-core`: те же SQL и те же вызовы, что
 * были в `deliverTopicToWork` / `deliverChatToWork` до переноса. Решение сюда не
 * заглядывает — оно приходит готовым планом (`applyDelivery`).
 */

import db from "../db.js";
import { logEvent } from "../agentState.js";
import { roleUserId } from "../roleRouting.js";
import { queueWorkCoordination, traceCoordination } from "./chatCoordination.js";
import type { DeliverySink } from "../chat-core/ports/delivery.js";

/** Что нужно от живого хода: отметки сообщений и передача текста в ход. */
export interface DeliveryRunTarget {
  runId: string;
  messengerMessages: Set<string>;
  unacknowledgedMessengerMessages: Set<string>;
  steer: (text: string) => Promise<void>;
}

export function createDeliverySink(input: {
  roleId: string;
  chatId: string;
  messageId: string;
  /** Ход, если он есть; план просит его только на ветке `working`. */
  run: DeliveryRunTarget | null;
}): DeliverySink {
  const requireRun = (): DeliveryRunTarget => {
    if (!input.run) {
      throw new Error("доставка просит ход роли, но активного хода нет — рассинхрон плана и фактов");
    }
    return input.run;
  };

  return {
    retagQueue(subtaskId) {
      db.prepare(
        "UPDATE chat_message_queue SET payload_json=json_set(payload_json,'$.subtaskId',?) WHERE message_id=? AND role_id=? AND status IN ('pending','picked')"
      ).run(subtaskId, input.messageId, roleUserId(input.roleId));
    },

    insertInbox(subtaskId) {
      db.prepare("INSERT OR IGNORE INTO slot_topic_inbox(message_id,subtask_id) VALUES(?,?)").run(
        input.messageId,
        subtaskId
      );
    },

    ack() {
      const run = requireRun();
      run.messengerMessages.add(input.messageId);
      run.unacknowledgedMessengerMessages.add(input.messageId);
    },

    unack() {
      const run = requireRun();
      run.messengerMessages.delete(input.messageId);
      run.unacknowledgedMessengerMessages.delete(input.messageId);
    },

    queueCoordination(taskId, subtaskId) {
      traceCoordination(() =>
        queueWorkCoordination(input.messageId, roleUserId(input.roleId), taskId, subtaskId)
      );
    },

    steer: (text) => requireRun().steer(text),

    logDelivery(taskId, runId) {
      logEvent({
        taskId,
        actorId: null,
        kind: "topic_message_queued",
        field: input.messageId,
        toValue: JSON.stringify({ role: input.roleId, chatId: input.chatId, runId }),
      });
    },
  };
}
