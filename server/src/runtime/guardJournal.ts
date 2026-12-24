import crypto from "crypto";
import db from "../db.js";

/** Срабатывания сторожей хода — в журнал (владелец 21.11.2026).
 *  До этого подсказки уходили в сессию и исчезали: посчитать, сколько их
 *  было и сколько оказались мимо, можно было только глазами по транскрипту.
 *  Пишем только состоявшееся срабатывание (подсказка реально вернулась),
 *  текст — целиком: по нему видно, какой формулировкой сторож промахнулся. */

export type GuardName =
  | "serverGuidanceQueued"
  | "serverGuidanceFailed"
  | "memoryConsultation"
  | "statusRhythm"
  | "thrash"
  | "thinking"
  | "planHint"
  | "factClaim"
  | "secretarySelfCheck"
  | "scriptSubstitution"
  | "chainedShell"
  | "readBatch"
  | "callLoop";

export interface GuardHit {
  guard: GuardName;
  text: string;
  /** Чем вызвано: имя инструмента или короткий признак («повтор вызова»). */
  trigger?: string;
  role?: string | null;
  taskId?: string | null;
  chatId?: string | null;
}

const COLUMNS = "id, guard, role_key, task_id, chat_id, trigger, hint_text, hint_hash, created_at";

/** Запись срабатывания. Ошибка журнала не должна ломать ход роли. */
export function logGuardHit(hit: GuardHit): void {
  try {
    db.prepare(
      `INSERT INTO runtime_guard_events (${COLUMNS}) VALUES (?,?,?,?,?,?,?,?,datetime('now'))`,
    ).run(
      crypto.randomUUID(),
      hit.guard,
      hit.role ?? null,
      hit.taskId ?? null,
      hit.chatId ?? null,
      (hit.trigger ?? "").slice(0, 200) || null,
      hit.guard.startsWith("serverGuidance") ? hit.text : hit.text.slice(0, 4000),
      crypto.createHash("sha1").update(hit.text).digest("hex").slice(0, 12),
    );
  } catch (error) {
    console.warn("[guard] запись срабатывания не удалась:", error instanceof Error ? error.message : String(error));
  }
}

/** Подсказки сервера в конкретном чате за период — для строки под ответом. */
export function chatGuidanceHits(chatId: string, sinceIso: string): { count: number; triggers: string[] } {
  try {
    const rows = db
      .prepare(
        "SELECT trigger FROM runtime_guard_events WHERE chat_id = ? AND guard = serverGuidanceQueued " +
          "AND created_at >= ? ORDER BY created_at",
      )
      .all(chatId, sinceIso) as { trigger: string | null }[];
    const triggers: string[] = [];
    for (const row of rows) {
      const trigger = (row.trigger ?? "").trim();
      if (trigger && !triggers.includes(trigger)) triggers.push(trigger);
    }
    return { count: rows.length, triggers };
  } catch {
    return { count: 0, triggers: [] };
  }
}

/** Сколько раз каждый сторож срабатывал за период — сырьё для разбора. */
export function guardHitSummary(sinceIso: string): { guard: string; hits: number; roles: string; last_at: string }[] {
  return db
    .prepare(
      "SELECT guard, COUNT(*) AS hits, GROUP_CONCAT(DISTINCT COALESCE(role_key,'—')) AS roles, MAX(created_at) AS last_at " +
        "FROM runtime_guard_events WHERE created_at >= ? GROUP BY guard ORDER BY hits DESC",
    )
    .all(sinceIso) as { guard: string; hits: number; roles: string; last_at: string }[];
}
