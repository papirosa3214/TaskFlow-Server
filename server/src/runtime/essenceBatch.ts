/**
 * Сборка журнала смысла из живой переписки (владелец 02.12.2026).
 *
 * Идея владельца: «тезисы не по каждому ходу, а где-то ходов 3-5 — один вызов
 * модели; перепрофилировать локальную модель под этот маршрут». Поэтому:
 *   • считаем новые сообщения после последней записи журнала (водяной знак —
 *     `chat_essence.covered_through_rowid`), а не «каждый ход»;
 *   • пока новых меньше порога или не прошёл холод — не зовём модель вовсе;
 *   • зовём ЛОКАЛЬНУЮ модель (Ollama) прямым запросом: она не тратит лимиты
 *     облачного провайдера и не занимает ход роли;
 *   • запись идёт в `chat_essence` с `source='turn'` — рядом со сводками
 *     сжатия, в том же журнале, который попадает в системный промпт.
 *
 * Всё мягкое: любой сбой — предупреждение в лог, ход роли не страдает.
 */
import db from "../db.js";
import { getSetting } from "../lib/serverSettings.js";
import { appendEssence } from "./essenceJournal.js";
import { askFreeEssenceModel } from "./essenceFreeModel.js";
import {
  buildEssenceUserPrompt,
  essenceBatchDue,
  parseEssenceAnswer,
  ESSENCE_SYSTEM_PROMPT,
  type TranscriptTurn,
} from "../chat-core/context/essencePrompt.js";

/** Локальная Ollama. Порт 11434 — тот, где она реально отвечает (02.12.2026). */
const OLLAMA_URL = (process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");
const ESSENCE_MODEL = process.env.OLLAMA_ESSENCE_MODEL || "qwen3.5:9b";
const ESSENCE_MODEL_REF = (process.env.TASKFLOW_ESSENCE_MODEL_REF || "").trim();
const TAKE_MESSAGES = 60; // ограничение чтения; модель получает только начала порций, до 8 000 символов

/**
 * Порог и пауза — обычные настройки сервера (группа «память»), чтобы владелец
 * игрался значениями в окне памяти, а не через перезапуск с переменными
 * окружения. Переменные окружения остаются запасным путём.
 */
const batchEnabled = (): boolean => {
  try { return Boolean(getSetting("essence_batch_enabled")); } catch { return true; }
};
const minMessages = (): number => {
  try { const v = getSetting("essence_min_messages"); return typeof v === "number" ? v : Number(process.env.ESSENCE_MIN_MESSAGES ?? 6); }
  catch { return Number(process.env.ESSENCE_MIN_MESSAGES ?? 6); }
};
const cooldownMs = (): number => {
  try { const v = getSetting("essence_cooldown_min"); return typeof v === "number" ? v * 60_000 : Number(process.env.ESSENCE_COOLDOWN_MS ?? 10 * 60_000); }
  catch { return Number(process.env.ESSENCE_COOLDOWN_MS ?? 10 * 60_000); }
};

const inFlight = new Set<string>();
const lastRunAt = new Map<string, number>();

interface MessageRow {
  rowid: number;
  text: string;
  role: string | null;
}

/** До какого сообщения журнал уже собран. `0` — ещё ни разу. */
export function essenceWatermark(chatId: string, role: string): number {
  const row = db
    .prepare(
      `SELECT COALESCE(MAX(covered_through_rowid), 0) AS mark
         FROM chat_essence WHERE chat_id = ? AND role_id = ?`,
    )
    .get(chatId, role) as { mark: number } | undefined;
  return Number(row?.mark ?? 0);
}

async function askLocalModel(system: string, user: string): Promise<string> {
  const response = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: ESSENCE_MODEL,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      stream: false,
      think: false,
      options: { temperature: 0.2, num_ctx: 16_384, num_predict: 600 },
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) {
    throw new Error(`локальная модель ${ESSENCE_MODEL}: HTTP ${response.status}`);
  }
  const data = (await response.json()) as { message?: { content?: string } };
  return String(data?.message?.content ?? "");
}

/**
 * Один вызов: собрать тезисы из новых сообщений чата, если накопилось.
 * Возвращает число записанных сообщений или 0, если вызов не состоялся.
 */
export async function maybeDistillEssence(input: { chatId: string; role: string }): Promise<number> {
  const key = `${input.chatId}|${input.role}`;
  if (!batchEnabled()) return 0;
  if (inFlight.has(key)) return 0;
  inFlight.add(key);
  try {
    const mark = essenceWatermark(input.chatId, input.role);
    const rows = db
      .prepare(
        `SELECT cm.rowid AS rowid, cm.text AS text, u.role AS role
           FROM chat_messages cm
           LEFT JOIN users u ON u.id = cm.from_user_id
          WHERE cm.chat_id = ? AND cm.rowid > ?
            AND cm.is_session_marker = 0
            AND COALESCE(cm.message_type, '') <> 'system'
          ORDER BY cm.rowid ASC
          LIMIT ?`,
      )
      .all(input.chatId, mark, TAKE_MESSAGES) as MessageRow[];

    const due = essenceBatchDue({
      newMessages: rows.length,
      lastRunAt: lastRunAt.get(key) ?? null,
      now: Date.now(),
      minMessages: minMessages(),
      cooldownMs: cooldownMs(),
    });
    if (!due) return 0;

    const turns: TranscriptTurn[] = rows.map((row) => ({
      author: row.role === "owner" ? "owner" : "role",
      text: row.text,
    }));

    const batch = buildEssenceUserPrompt(turns);
    if (!batch.coveredMessages) return 0;
    // Холод начинается ДО вызова: даже при 429/404 следующий ход не долбит провайдера.
    lastRunAt.set(key, Date.now());
    const answer = ESSENCE_MODEL_REF
      ? await askFreeEssenceModel(ESSENCE_MODEL_REF, ESSENCE_SYSTEM_PROMPT, batch.prompt)
      : await askLocalModel(ESSENCE_SYSTEM_PROMPT, batch.prompt);
    const summary = parseEssenceAnswer(answer);
    if (!summary) {
      console.warn("[essence] модель не дала ни одной строки журнала; водяной знак не изменён");
      return 0;
    }
    const covered = rows[batch.coveredMessages - 1].rowid;
    const result = appendEssence({
      chatId: input.chatId,
      roleId: input.role,
      source: "turn",
      reason: "batch",
      summary,
      messagesCovered: batch.coveredMessages,
      coveredThroughRowid: covered,
    });
    return result ? batch.coveredMessages : 0;
  } catch (error) {
    console.warn("[essence] сборка журнала не прошла:", error);
    return 0;
  } finally {
    inFlight.delete(key);
  }
}
