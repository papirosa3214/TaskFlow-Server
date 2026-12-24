// События карточек без id (владелец 20.11.2026): у 128 старых строк task_events
// id = NULL — вставка давно исправлена, строки остались. Телефон такие события
// переживает, но дельта-синхронизация и ссылки по id их не видят.
import type { Database } from "better-sqlite3";

/** Проставить случайный id всем строкам task_events без него. Возвращает число строк. */
export function fillTaskEventIds(db: Database): number {
  return db.prepare("UPDATE task_events SET id = lower(hex(randomblob(16))) WHERE id IS NULL").run().changes;
}
