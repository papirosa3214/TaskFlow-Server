// Старые карточки починки: чтение, ничего не создаёт.
//
// До 19.11.2026 поломка превращалась в служебную карточку задачи
// (`tasks.service_hidden = 1`, `tasks.incident_key`), которую раздавала роль.
// Решение владельца 19.11.2026: на внутренние поломки TaskFlow карточку не
// заводить — роль под ограниченным `tfrole` такое не доведёт. Тревога теперь
// строка `system_alerts`, её поднимает `raiseAlert` (lib/systemAlerts.ts).
//
// Здесь остаётся чтение уже существующих карточек: их не удаляют, открытые
// видны в «Состоянии системы», а проба сторожа пишет им отметку о починке.
// Раньше поломка — это уведомление в «Обзоре», а карточка починки — механизм
// для роли-исполнителя (12.10.2026); эта часть истории выведена из работы,
// но старые строки читаются по-прежнему.

import db from "../db.js";
import { alertRaisedRecently } from "./systemAlerts.js";

export const INCIDENT_NOTIFICATION_TYPE = "incident";

/** id открытой карточки починки по ключу поломки, если такая есть. */
export function openIncidentTaskId(key: string): string | null {
  const row = db
    .prepare(
      `SELECT id FROM tasks
        WHERE incident_key = ? AND status = 'active' AND archived_at IS NULL
        ORDER BY created_at LIMIT 1`,
    )
    .get(key) as { id: string } | undefined;
  return row?.id ?? null;
}

/**
 * Была ли тревога этого ключа в окне (правило: не больше одной в сутки).
 *
 * Источник правды — БД, а не переменная в памяти процесса: память обнуляется
 * при рестарте (24.10.2026, аудит надёжности). Основной источник — записи
 * `system_alerts` (незакрытая тревога в окне), но открытая карточка старого
 * образца тоже считается: сторожа не должны дублировать уже видимую поломку.
 */
export function incidentRaisedRecently(key: string, windowMs = 24 * 60 * 60 * 1000): boolean {
  if (alertRaisedRecently(key, windowMs)) return true;
  const hours = Math.max(1, Math.round(windowMs / (60 * 60 * 1000)));
  const row = db
    .prepare(
      `SELECT 1 AS hit FROM tasks
        WHERE incident_key = ?
          AND created_at >= datetime('now', ?)
        LIMIT 1`,
    )
    .get(key, `-${hours} hours`);
  return Boolean(row);
}
