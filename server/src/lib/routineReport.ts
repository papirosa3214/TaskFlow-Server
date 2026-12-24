// Отчёт владельцу о срабатывании рутины (владелец 08.12.2026).
//
// «Выполнится — ушла в архив, а мне сообщение во входящие со статусом этой
// рутины». До этого рутина закрывала вхождение статусом completed, но
// карточка оставалась в живом списке, а о результате владелец не узнавал.
//
// Модуль делает две вещи:
//   1) закрытое одобренное вхождение отправляет в архив (lib/taskArchive.ts);
//   2) о состоявшемся запуске (создано / ошибка) пишет системное сообщение
//      в личный чат Помощника — это и есть «Входящие» владельца.
//
// Сообщение — chat_messages с message_type = 'system', как у сторожа базы
// знаний (lib/kbTriageWatcher.ts): владелец получает карточку в ленте без
// отдельного экрана.

import crypto from "node:crypto";
import db from "../db.js";
import { broadcastToUsers } from "../ws.js";
import { roomAudience } from "./chatAudience.js";
import { loadChatMessage } from "./chatMessages.js";
import { SECRETARY_CHAT_ID } from "./secretaryReply.js";
import { archiveTask } from "./taskArchive.js";

const SYSTEM_USER_ID = "taskflow_system";

/** Отправить владельцу сообщение о запуске рутины. */
export function reportRoutineRun(input: {
  routineTitle: string;
  runAt: string;
  status: string;
  detail?: string | null;
  taskId?: string | null;
}): boolean {
  const chat = db.prepare("SELECT id FROM chats WHERE id = ?").get(SECRETARY_CHAT_ID) as
    | { id: string }
    | undefined;
  if (!chat) return false;

  const head =
    input.status === "created"
      ? `Рутина «${input.routineTitle}»: карточка создана`
      : input.status === "completed"
        ? `Рутина «${input.routineTitle}»: выполнена`
        : input.status === "error" || input.status === "failed"
          ? `Рутина «${input.routineTitle}»: запуск не удался`
          : `Рутина «${input.routineTitle}»: слот пропущен`;
  const lines = [
    `**${head}**`,
    `Слот: ${input.runAt}`,
    input.detail ? `Подробности: ${input.detail}` : null,
    input.taskId ? `Карточка: ${input.taskId}` : null,
  ].filter(Boolean) as string[];

  const id = crypto.randomUUID();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO chat_messages (id, from_user_id, text, channel, chat_id, task_id, message_type)
       VALUES (?, ?, ?, 'chat', ?, ?, 'system')`,
    ).run(id, SYSTEM_USER_ID, lines.join("\n"), SECRETARY_CHAT_ID, input.taskId ?? null);
    db.prepare("UPDATE chats SET updated_at = datetime('now') WHERE id = ?").run(
      SECRETARY_CHAT_ID,
    );
  })();
  broadcastToUsers(roomAudience(SECRETARY_CHAT_ID), {
    type: "chat:new",
    message: loadChatMessage(id),
  });
  return true;
}

/**
 * Закрытое вхождение — в архив и владельцу сообщение о статусе.
 * Вызывается из тика после closeApprovedInstances: тот только ставит
 * status = 'completed'.
 */
export function archiveAndReportFinished(actorId: string): number {
  const rows = db
    .prepare(
      `SELECT t.id AS task_id, s.id AS routine_id, s.title AS routine_title,
              t.completed_at AS completed_at
         FROM tasks t
         JOIN tasks s ON s.id = COALESCE(t.routine_origin_task_id,
                                          (SELECT p.id FROM tasks p
                                            WHERE p.routine_current_task_id = t.id LIMIT 1))
        WHERE t.routine_origin_task_id IS NOT NULL
          AND t.status = 'completed'
          AND t.archived_at IS NULL`,
    )
    .all() as {
    task_id: string;
    routine_id: string | null;
    routine_title: string | null;
    completed_at: string | null;
  }[];

  let done = 0;
  for (const row of rows) {
    try {
      archiveTask(row.task_id, actorId);
    } catch {
      continue;
    }
    done += 1;
    if (row.routine_title) {
      reportRoutineRun({
        routineTitle: row.routine_title,
        runAt: row.completed_at ?? "",
        status: "completed",
        detail: "выполнена, карточка в архиве",
        taskId: row.task_id,
      });
    }
  }
  return done;
}
