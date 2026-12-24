// Системная тревога TaskFlow — запись в БД, а не карточка с ролями.
//
// Решение владельца 19.11.2026: на внутренние поломки TaskFlow (автослияние,
// очередь ролей, выкладка, доставка) сервер карточку больше не заводит. Роль
// под ограниченным `tfrole` (нет main, ключа GitHub, systemctl) такое не
// доведёт: пример 2d86599a — правка готова и застряла в ветке. Тревога живёт
// строкой в `system_alerts`: её видят «Входящие» владельца (kind `alert`) и
// «Состояние системы» (`/api/system-state` читает ту же таблицу).
//
// Одна тревога на причину: пока запись не закрыта, повторное срабатывание
// сторожа только увеличивает счётчик. Закрытие (`resolveAlert`) — когда проба
// сторожа снова проходит; после закрытия новая поломка заводит новую запись
// сразу, без суточного ожидания.
//
// Существующие открытые инцидент-карточки не удаляются: их по-прежнему видно
// по `openIncidentTaskId` (incidents.ts), разбор — вручную.

import * as crypto from "node:crypto";
import db from "../db.js";

/** Unlike general owner access, filing a system incident is a human action. */
export function canFileSystemAlertTask(userId: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM users WHERE id = ? AND role = 'owner' AND type = 'human'").get(userId));
}

export interface AlertInput {
  /** Постоянный ключ поломки: один на причину, не на срабатывание. */
  key: string;
  title: string;
  description: string;
  priority?: number;
  ownerId?: string;
}

export interface AlertResult {
  /** id записи тревоги (не карточки). */
  id: string;
  /** false — эта тревога уже открыта: новой записи нет, счётчик вырос. */
  created: boolean;
}

export interface AlertRow {
  id: string;
  key: string;
  title: string;
  description: string;
  priority: number;
  owner_id: string | null;
  occurrences: number;
  created_at: string;
  last_at: string;
  resolved_at: string | null;
  resolved_note: string | null;
  linked_task_id: string | null;
  dismissed_at: string | null;
}

export function openAlert(key: string): AlertRow | null {
  const row = db
    .prepare(
      `SELECT * FROM system_alerts
        WHERE key = ? AND resolved_at IS NULL
        ORDER BY created_at DESC LIMIT 1`,
    )
    .get(key) as AlertRow | undefined;
  return row ?? null;
}

/** Открытая тревога по ключу либо новая запись. Карточку не заводит. */
export function raiseAlert(input: AlertInput): AlertResult {
  const existing = openAlert(input.key);
  if (existing) {
    db.prepare(
      `UPDATE system_alerts SET occurrences = occurrences + 1, last_at = datetime('now'), description = ?
        WHERE id = ?`,
    ).run(input.description, existing.id);
    return { id: existing.id, created: false };
  }

  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO system_alerts (id, key, title, description, priority, owner_id)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, input.key, input.title.slice(0, 200), input.description, input.priority ?? 2, input.ownerId ?? null);

  // READ-AFTER-WRITE: вставка мимо API. Немая потеря тревоги уже случалась
  // (11.10.2026) — не полагаемся на то, что INSERT «прошёл».
  if (!db.prepare("SELECT 1 FROM system_alerts WHERE id = ?").get(id)) {
    console.error(`[alert] тревога не появилась после INSERT (key=${input.key})`);
  }
  return { id, created: true };
}

/**
 * Поломка ушла: закрыть открытые записи по ключу. Если записи и не было,
 * ничего не происходит — это норма, не ошибка.
 */
export function resolveAlert(key: string, note?: string): number {
  const res = db
    .prepare(
      `UPDATE system_alerts SET resolved_at = datetime('now'), resolved_note = ?
        WHERE key = ? AND resolved_at IS NULL`,
    )
    .run(note ?? null, key);
  return res.changes;
}

/**
 * Была ли тревога этого ключа в окне — для правила «не больше одной тревоги
 * в сутки на сторожа». Считается только НЕЗАКРЫТАЯ запись: если поломку
 * закрыли, новая возникает сразу (это и есть смысл окна).
 */
export function alertRaisedRecently(key: string, windowMs = 24 * 60 * 60 * 1000): boolean {
  const hours = Math.max(1, Math.round(windowMs / (60 * 60 * 1000)));
  const row = db
    .prepare(
      `SELECT 1 AS hit FROM system_alerts
        WHERE key = ? AND resolved_at IS NULL AND created_at >= datetime('now', ?)
        LIMIT 1`,
    )
    .get(key, `-${hours} hours`);
  return Boolean(row);
}

/** Открытые тревоги — «Входящие» и сводка.
 *  `taskID` у тревоги есть, только если поломку разбирает открытая карточка
 *  старого образца: тогда переход по ссылке возможен. */
export function openAlerts(): AlertRow[] {
  return db
    .prepare(`SELECT * FROM system_alerts WHERE resolved_at IS NULL ORDER BY created_at DESC`)
    .all() as AlertRow[];
}

/** Тревоги для «Состояния системы»: открытые и те, что трогали с даты `from`. */
export function alertsForSystemState(from: string): AlertRow[] {
  return db
    .prepare(
      `SELECT * FROM system_alerts
        WHERE dismissed_at IS NULL AND (resolved_at IS NULL
           OR datetime(created_at) >= datetime(?)
           OR datetime(resolved_at) >= datetime(?))
        ORDER BY (resolved_at IS NULL) DESC, created_at DESC`,
    )
    .all(from, from) as AlertRow[];
}

/** Закрытые тревоги — по ним клиент убирает строку из сводки. */
export function closedAlerts(limit = 200): Array<{ id: string; key: string }> {
  return db
    .prepare(
      `SELECT id, key FROM system_alerts WHERE resolved_at IS NOT NULL
        ORDER BY resolved_at DESC LIMIT ?`,
    )
    .all(limit) as Array<{ id: string; key: string }>;
}
