import type { FastifyInstance } from "fastify";
import db from "../db.js";
import { authOrApiToken } from "../auth.js";
import { recallAcrossBanks } from "../lib/memoryBanks.js";
import {
  logMemoryAccess,
  memoryAgentStats,
  memoryBanksInUse,
  roleKeyOfBank,
  type MemoryBrowseItem,
} from "../lib/memoryAccessLog.js";

/**
 * Память TaskFlow глазами владельца (08.11.2026): сколько раз кто обращался,
 * и окно поиска по тому, что лежит в банках AgentMemory.
 *
 * Отдельный экран, потому что «Интеграции» — про подключения, а память — это
 * тот самый реестр, в который роли пишут и из которого читают.
 */
export function registerMemoryWatchRoutes(app: FastifyInstance) {
  app.get("/api/memory/agents", { preHandler: authOrApiToken }, async () => {
    return { agents: memoryAgentStats(), banks: memoryBanksInUse() };
  });

  app.get("/api/memory/browse", { preHandler: authOrApiToken }, async (req) => {
    const query = String((req.query as { q?: string }).q ?? "").trim();
    const limit = Math.min(Math.max(Number((req.query as { limit?: string }).limit ?? 20) || 20, 1), 50);

    // Пустой запрос — «что вообще лежит»: свежее из локальной таблицы, она
    // знает заголовки и автора. Поиск — по банкам.
    if (!query) {
      const rows = db
        .prepare(
          `SELECT m.id, m.text, m.title, m.scope, m.role_key, m.created_at,
                  (SELECT bank FROM agentmemory_memory_links WHERE memory_id = m.id LIMIT 1) AS bank
             FROM memories m
            WHERE m.kind <> 'file' AND EXISTS (SELECT 1 FROM agentmemory_memory_links am WHERE am.memory_id=m.id)
            ORDER BY m.created_at DESC
            LIMIT ?`,
        )
        .all(limit) as Array<{
        id: string;
        text: string;
        title: string | null;
        scope: string;
        role_key: string | null;
        created_at: string;
        bank: string | null;
      }>;
      const items: MemoryBrowseItem[] = rows.map((row) => ({
        id: row.id,
        bank: row.bank ?? (row.scope === "role" ? `tf-role-${row.role_key ?? ""}` : "tf-team"),
        role_key: row.role_key,
        text: row.title ? `${row.title}\n${row.text}` : row.text,
        importance: null,
        score: null,
        at: row.created_at,
      }));
      return { items, banks: memoryBanksInUse() };
    }

    const banks = memoryBanksInUse();
    const hits = await recallAcrossBanks({ banks, query, limit });
    logMemoryAccess({ roleKey: null, query, hits: hits.length, kind: "owner" });
    const items: MemoryBrowseItem[] = hits.map((hit) => ({
      id: hit.id,
      bank: hit.bank,
      role_key: roleKeyOfBank(hit.bank),
      text: hit.content,
      importance: hit.importance ?? null,
      score: hit.score ?? null,
      at: hit.timestamp ?? null,
    }));
    return { items, banks };
  });

  // Журнал смыслов: что собрано по чатам и что ещё не уехало в память
  // (владелец 02.12.2026). Экран памяти показывает это рядом с настройками
  // сборщика: тезисы — память, сырой архив — только поиск.
  app.get("/api/memory/essence", { preHandler: authOrApiToken }, async (req) => {
    const chatId = String((req.query as { chat_id?: string }).chat_id ?? "").trim();
    const limit = Math.min(Math.max(Number((req.query as { limit?: string }).limit ?? 20) || 20, 1), 100);
    const rows = db
      .prepare(
        `SELECT e.chat_id,
                e.role_id,
                COUNT(*) AS entries,
                SUM(CASE WHEN e.memory_synced_at IS NULL THEN 1 ELSE 0 END) AS unsynced,
                MAX(e.created_at) AS last_at,
                (SELECT COALESCE(c.title, c.id) FROM chats c WHERE c.id = e.chat_id) AS chat_title
           FROM chat_essence e
          WHERE (? = '' OR e.chat_id = ?)
          GROUP BY e.chat_id, e.role_id
          ORDER BY last_at DESC
          LIMIT ?`,
      )
      .all(chatId, chatId, limit) as Array<{
      chat_id: string;
      role_id: string;
      entries: number;
      unsynced: number;
      last_at: string;
      chat_title: string | null;
    }>;

    const chats = rows.map((row) => {
      const last = db
        .prepare(
          `SELECT created_at, source, summary, memory_synced_at
             FROM chat_essence
            WHERE chat_id = ? AND role_id = ?
            ORDER BY created_at DESC, rowid DESC
            LIMIT 3`,
        )
        .all(row.chat_id, row.role_id) as Array<{
        created_at: string;
        source: string;
        summary: string;
        memory_synced_at: string | null;
      }>;
      return {
        chat_id: row.chat_id,
        chat_title: row.chat_title,
        role: row.role_id,
        entries: row.entries,
        unsynced: row.unsynced,
        last_at: row.last_at,
        last: last.map((item) => ({
          at: item.created_at,
          source: item.source,
          synced: item.memory_synced_at !== null,
          preview: String(item.summary).slice(0, 240),
        })),
      };
    });
    return { chats };
  });
}
