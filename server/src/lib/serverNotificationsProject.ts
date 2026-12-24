// Проект «Серверные уведомления» — куда попадают ВСЕ задачи, которые сервер
// заводит по серверным уведомлениям: карточки на диагностику
// (inboxTriageWatcher) и на устранение (inboxResultsWriter).
//
// Решение владельца 27.09.2026: «создай проект "Серверные уведомления", и чтобы
// они всегда все туда попадали». До этого карточки создавались без проекта и
// падали во «Входящие» вперемешку с его задачами.
//
// Идентификатор постоянный: переименует Владелец проект — задачи всё равно
// пойдут в него, а не в новый с тем же названием.
//
// Восстановлено 13.10.2026 при слиянии карточки 71c1cd6e в main: коммит
// 9bd979f7 «Поломка — уведомление и скрытая карточка починки» удалил
// этот файл, но не убрал импорт из autoPreparation.ts, и main перестал
// компилироваться. Минимальный stub восстанавливает только константу,
// чтобы пропустить процесс-починку серверных карточек (autoPreparation
// использует её, чтобы понять, что задача — служебная, и не вести её
// через подготовку плана).

import db from "../db.js";

export const SERVER_NOTIFICATIONS_PROJECT_ID = "server-notifications";
export const SERVER_NOTIFICATIONS_PROJECT_NAME = "Серверные уведомления";

/** id проекта; создаёт его у владельца, если проекта ещё нет. */
export function serverNotificationsProjectId(ownerId: string): string {
  const row = db
    .prepare(`SELECT id FROM projects WHERE id = ?`)
    .get(SERVER_NOTIFICATIONS_PROJECT_ID) as { id: string } | undefined;
  if (row) return row.id;
  const pos = db
    .prepare(`SELECT COALESCE(MAX(position), 0) + 1 AS p FROM projects WHERE owner_id = ?`)
    .get(ownerId) as { p: number };
  db.prepare(
    `INSERT OR IGNORE INTO projects (id, name, color, owner_id, position)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(SERVER_NOTIFICATIONS_PROJECT_ID, SERVER_NOTIFICATIONS_PROJECT_NAME, "#E4575A", ownerId, pos.p);
  return SERVER_NOTIFICATIONS_PROJECT_ID;
}
