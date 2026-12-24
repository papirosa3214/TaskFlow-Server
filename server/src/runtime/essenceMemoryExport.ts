/**
 * Выгрузка журнала смысла в память роли (владелец 02.12.2026).
 *
 * Два уровня памяти, как сформулировал владелец:
 *   • смыслы и контекст — сюда, в AgentMemory, из журнала;
 *   • сырой архив — остаётся в chat_messages и ищется инструментом, когда
 *     нужна точная формулировка.
 *
 * Правило вытеснения (владелец 02.12.2026: «растёт до потолка, потом
 * вытесняется в память»): в промпт попадают только ПОСЛЕДНИЕ записи, которые
 * влезают в потолок; всё, что из блока выдавлено, уезжает в память. Поэтому
 * «в контексте» и «в памяти» не пересекаются: каждая запись либо горячая, либо
 * уже в памяти — не в двух местах сразу.
 *
 * Метка `memory_synced_at` не даёт отправить одно и то же дважды. Всё мягкое —
 * сбой памяти не ломает ни чат, ни ход.
 */
import db from "../db.js";
import { agentMemorySave } from "../lib/agentMemoryClient.js";
import { roleBank } from "../lib/memoryBanks.js";
import { selectEssenceForPrompt } from "../chat-core/context/essence.js";
import { essenceMemoryIdentity, essenceMemoryText } from "../chat-core/context/essenceMemory.js";
import { getSetting } from "../lib/serverSettings.js";

export interface EssenceMemoryExportResult {
  exported: number;
  failed: number;
  skipped: number;
}

interface PendingRow {
  id: string;
  chat_id: string;
  role_id: string;
  created_at: string;
  summary: string;
}

type Saver = (content: string, bank: string, agentId: string) => Promise<string>;

const defaultSave: Saver = (content, bank, agentId) => agentMemorySave(content, bank, agentId, "fact");

/** Потолки промпта — те же, что у сборки блока в instructionResources. */
function promptBudget(): { limit: number; maxChars: number } {
  let limit = 6;
  let maxChars = 2_500;
  try {
    const entries = getSetting("essence_prompt_entries");
    if (typeof entries === "number") limit = entries;
    const chars = getSetting("essence_prompt_max_chars");
    if (typeof chars === "number") maxChars = chars;
  } catch {
    /* настройки недоступны — общие значения */
  }
  return { limit, maxChars };
}

function chatTitleOf(chatId: string): string | null {
  return (
    (db.prepare("SELECT COALESCE(title, id) AS t FROM chats WHERE id = ?").get(chatId) as { t?: string } | undefined)?.t ??
    null
  );
}

/** Одна запись: собрать текст, отдать в память, поставить метку. */
async function pushRow(row: PendingRow, role: string, chatTitle: string | null, save: Saver): Promise<boolean> {
  const content = essenceMemoryText({
    chatTitle,
    chatId: row.chat_id,
    role,
    createdAt: row.created_at,
    summary: row.summary,
  });
  try {
    const memoryId = await save(content, roleBank(role), essenceMemoryIdentity(role, row.chat_id));
    db.prepare("UPDATE chat_essence SET memory_synced_at = datetime('now'), memory_record_id = ? WHERE id = ?").run(
      memoryId,
      row.id,
    );
    return true;
  } catch (error) {
    console.warn("[essence] память не приняла запись журнала:", error);
    return false;
  }
}

/**
 * Выгрузить всё, что накопилось по чату (все роли сразу): так вызывают
 * архивация и ручная кнопка. После уборки чат больше не идёт в промпт, поэтому
 * выгружается всё подряд — дублей с контекстом уже не будет.
 */
export async function exportChatEssence(
  chatId: string,
  limit = 50,
  save: Saver = defaultSave,
): Promise<EssenceMemoryExportResult> {
  const total: EssenceMemoryExportResult = { exported: 0, failed: 0, skipped: 0 };
  const roles = db
    .prepare("SELECT DISTINCT role_id FROM chat_essence WHERE chat_id = ? AND memory_synced_at IS NULL")
    .all(chatId) as Array<{ role_id: string }>;
  for (const row of roles) {
    const part = await exportEssenceToMemory({ chatId, role: row.role_id, limit }, save);
    total.exported += part.exported;
    total.failed += part.failed;
    total.skipped += part.skipped;
  }
  return total;
}

/**
 * Добор по расписанию: выгружает только ВЫТЕСНЕННЫЕ записи — те, что уже не
 * попадают в блок промпта, — и только если они отлежались
 * `essence_sync_delay_min` минут. Пустой проход не делает ни одного запроса.
 */
export async function essenceCatchUp(delayMinutes?: number, save: Saver = defaultSave): Promise<number> {
  let enabled = true;
  let delay = delayMinutes ?? 30;
  try {
    enabled = Boolean(getSetting("essence_sync_enabled"));
    if (delayMinutes === undefined) {
      const value = getSetting("essence_sync_delay_min");
      if (typeof value === "number") delay = value;
    }
  } catch {
    /* настройки недоступны — работаем по умолчанию */
  }
  if (!enabled) return 0;

  const budget = promptBudget();
  const pairs = db
    .prepare("SELECT DISTINCT chat_id, role_id FROM chat_essence WHERE memory_synced_at IS NULL")
    .all() as Array<{ chat_id: string; role_id: string }>;
  const cutoff = Date.now() - Math.max(0, delay) * 60_000;
  let exported = 0;

  for (const pair of pairs) {
    // Берём все записи пары: граница «что в промпте» считается по ним же.
    const rows = db
      .prepare(
        `SELECT id, chat_id, role_id, created_at, summary, memory_synced_at
           FROM chat_essence
          WHERE chat_id = ? AND role_id = ?
          ORDER BY created_at ASC, rowid ASC`,
      )
      .all(pair.chat_id, pair.role_id) as Array<PendingRow & { memory_synced_at: string | null }>;
    const visible = new Set(
      selectEssenceForPrompt(
        rows.map((row) => ({ id: row.id, createdAt: row.created_at, summary: row.summary })),
        budget,
      ).map((row) => row.id),
    );
    const chatTitle = chatTitleOf(pair.chat_id);
    for (const row of rows) {
      if (row.memory_synced_at) continue;
      if (visible.has(row.id)) continue; // ещё в контексте — в память рано
      const createdAt = Date.parse(row.created_at.includes("T") ? row.created_at : `${row.created_at}Z`);
      if (Number.isFinite(createdAt) && createdAt > cutoff) continue; // не отлежалась
      if (await pushRow(row, pair.role_id, chatTitle, save)) exported += 1;
    }
  }
  return exported;
}

/**
 * Выгрузить ещё не выгруженные записи журнала в банк роли.
 * `save` подменяется в тестах — сеть не нужна.
 */
export async function exportEssenceToMemory(
  input: { chatId: string; role: string; limit?: number },
  save: Saver = defaultSave,
): Promise<EssenceMemoryExportResult> {
  const limit = Math.max(1, Math.min(50, input.limit ?? 20));
  const rows = db
    .prepare(
      `SELECT id, chat_id, role_id, created_at, summary
         FROM chat_essence
        WHERE chat_id = ? AND role_id = ? AND memory_synced_at IS NULL
        ORDER BY created_at ASC, rowid ASC
        LIMIT ?`,
    )
    .all(input.chatId, input.role, limit) as PendingRow[];

  const chatTitle = chatTitleOf(input.chatId);
  const result: EssenceMemoryExportResult = { exported: 0, failed: 0, skipped: 0 };
  for (const row of rows) {
    if (await pushRow(row, input.role, chatTitle, save)) result.exported += 1;
    else result.failed += 1;
  }
  result.skipped = rows.length - result.exported - result.failed;
  return result;
}
