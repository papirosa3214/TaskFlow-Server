/**
 * Хранение журнала смысла чата (владелец 02.12.2026).
 *
 * Таблица `chat_essence` append-only: запись не переписывается и не удаляется
 * сжатием. Журнал не должен ломать ход — все операции мягкие.
 *
 * Записи делает точка успешного сжатия (там уже есть сводка, которую модель
 * написала по истории), читает — сборка системного промпта чата.
 */

import crypto from "node:crypto";
import db from "../db.js";
import { normalizeEssence } from "../chat-core/context/essence.js";

export interface EssenceAppendInput {
  chatId: string;
  roleId: string;
  sessionId?: string | null;
  /** Откуда запись: `compaction` (сводка сжатия), позже — `turn`, `owner`. */
  source: "compaction" | "turn" | "owner";
  /** Причина сжатия: `high_threshold`, `message_limit`, `emergency_budget`. */
  reason: string;
  summary: string;
  messagesCovered?: number | null;
  /** rowid последнего покрытого сообщения — водяной знак для следующей сборки. */
  coveredThroughRowid?: number | null;
  tokensBefore?: number | null;
  tokensAfter?: number | null;
}

export interface EssenceRow {
  id: string;
  createdAt: string;
  summary: string;
}

export interface EssenceJournal {
  append(input: EssenceAppendInput): string | null;
  recent(chatId: string, roleId: string, limit?: number): EssenceRow[];
}

type Handle = { prepare: typeof db.prepare };

export function createEssenceJournal(handle: Handle = db): EssenceJournal {
  return {
    append(input) {
      try {
        const summary = normalizeEssence(input.summary);
        if (!summary) return null;
        const id = crypto.randomUUID();
        handle
          .prepare(
            `INSERT INTO chat_essence(
               id, chat_id, role_id, session_id, source, reason, summary,
               messages_covered, covered_through_rowid, tokens_before, tokens_after
             ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            id,
            input.chatId,
            input.roleId,
            input.sessionId ?? null,
            input.source,
            String(input.reason ?? "").slice(0, 120) || null,
            summary,
            input.messagesCovered ?? null,
            input.coveredThroughRowid ?? null,
            input.tokensBefore ?? null,
            input.tokensAfter ?? null,
          );
        return id;
      } catch (error) {
        console.warn("[essence] запись журнала не удалась:", error);
        return null;
      }
    },

    recent(chatId, roleId, limit = 5) {
      try {
        const rows = handle
          .prepare(
            `SELECT id, created_at, summary FROM chat_essence
              WHERE chat_id = ? AND role_id = ?
              ORDER BY created_at DESC, rowid DESC
              LIMIT ?`,
          )
          .all(chatId, roleId, Math.max(1, Math.min(50, limit))) as Array<{
          id: string;
          created_at: string;
          summary: string;
        }>;
        return rows
          .slice()
          .reverse()
          .map((row) => ({ id: row.id, createdAt: row.created_at, summary: row.summary }));
      } catch (error) {
        console.warn("[essence] чтение журнала не удалось:", error);
        return [];
      }
    },
  };
}

const journal = createEssenceJournal();

export function appendEssence(input: EssenceAppendInput): string | null {
  return journal.append(input);
}

export function recentEssence(chatId: string, roleId: string, limit?: number): EssenceRow[] {
  return journal.recent(chatId, roleId, limit);
}
