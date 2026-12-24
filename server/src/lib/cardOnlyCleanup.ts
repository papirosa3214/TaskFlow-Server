import db from "../db.js";

/**
 * Убрать переписку чатов задач (владелец 19.11.2026: «Чат и карточка
 * раздельны… лента карточки — только комментарии»).
 *
 * Удаляются сообщения чатов, у которых есть `chats.task_id`, и сами эти чаты
 * (на момент решения — 87 штук, все уже в архиве) вместе со строками, которые
 * на них ссылаются. Ссылки-аудиты (журналы Telegram, прогресс шагов) не
 * удаляются — в них обнуляется ссылка на сообщение: телеметрия остаётся,
 * переписки в ней нет.
 *
 * Явный обход вместо ON DELETE CASCADE: каскад срабатывает только при
 * включённом PRAGMA foreign_keys, а удаление должно быть ровно тем, что
 * названо, на любом соединении. Идемпотентно: второй вызов ничего не находит.
 *
 * Резервная копия снимается ДО вызова — это делает вызывающая сторона
 * (миграция 227, штатный scripts/backup.sh).
 */
export function removeTaskChats(): { chats: number; messages: number } {
  const marks = (n: number) => Array.from({ length: n }, () => "?").join(",");
  const tables = (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      )
      .all() as Array<{ name: string }>
  )
    .map((r) => r.name)
    // chat_messages разбираем отдельно (шаг 3): сначала надо посчитать и
    // вычистить то, что на них ссылается.
    .filter((name) => name !== "chats" && name !== "chat_messages");
  const fksOf = (t: string) =>
    db.prepare(`PRAGMA foreign_key_list("${t}")`).all() as Array<{
      table: string;
      from: string;
    }>;

  const chatIds = (
    db.prepare("SELECT id FROM chats WHERE task_id IS NOT NULL").all() as Array<{
      id: string;
    }>
  ).map((r) => r.id);
  if (!chatIds.length) return { chats: 0, messages: 0 };

  // 1. Строки, которые ссылаются на сами чаты (участники, сессии, очереди…).
  for (const t of tables) {
    for (const fk of fksOf(t)) {
      if (fk.table !== "chats" || t === "chat_messages") continue;
      db.prepare(
        `DELETE FROM "${t}" WHERE "${fk.from}" IN (${marks(chatIds.length)})`,
      ).run(...chatIds);
    }
  }

  const msgIds = (
    db
      .prepare(
        `SELECT id FROM chat_messages WHERE chat_id IN (${marks(chatIds.length)})`,
      )
      .all(...chatIds) as Array<{ id: string }>
  ).map((r) => r.id);

  if (msgIds.length) {
    // 2. Строки, которые ссылаются на сообщения. Журналы аудита обнуляем,
    //    остальное — дочерние строки сообщений, их удаляем.
    const keepRefs = new Set([
      "telegram_inbound_ledger",
      "telegram_delivery_outbox",
      "step_topic_progress",
    ]);
    for (const t of tables) {
      for (const fk of fksOf(t)) {
        if (fk.table !== "chat_messages") continue;
        if (keepRefs.has(t))
          db.prepare(
            `UPDATE "${t}" SET "${fk.from}"=NULL WHERE "${fk.from}" IN (${marks(msgIds.length)})`,
          ).run(...msgIds);
        else
          db.prepare(
            `DELETE FROM "${t}" WHERE "${fk.from}" IN (${marks(msgIds.length)})`,
          ).run(...msgIds);
      }
    }
    // 3. Внутренние ссылки самих чатов на удаляемые сообщения и чаты.
    db.prepare(
      `UPDATE chats SET pinned_message_id=NULL WHERE pinned_message_id IN (${marks(msgIds.length)})`,
    ).run(...msgIds);
    db.prepare(
      `DELETE FROM chat_messages WHERE id IN (${marks(msgIds.length)})`,
    ).run(...msgIds);
  }

  db.prepare(
    `UPDATE chats SET parent_chat_id=NULL WHERE parent_chat_id IN (${marks(chatIds.length)})`,
  ).run(...chatIds);
  db.prepare(
    `UPDATE chats SET branch_of_chat_id=NULL WHERE branch_of_chat_id IN (${marks(chatIds.length)})`,
  ).run(...chatIds);
  db.prepare(`DELETE FROM chats WHERE id IN (${marks(chatIds.length)})`).run(
    ...chatIds,
  );
  return { chats: chatIds.length, messages: msgIds.length };
}
