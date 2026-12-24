// Поиск роли по своим прошлым перепискам (владелец 20.11.2026).
//
// Роль видит сессию, где сжатие вырезает старое, и память через taskflow_recall.
// До самих сообщений она не дотягивалась. Здесь — поиск по chat_messages во всех
// чатах, где роль участник: слова дают кандидатов, bge-m3 проверяет, подходят ли
// они по смыслу. Сообщения читаются, не меняются.
import db from "../db.js";
import { getEmbeddings } from "./embeddingClient.js";
import { roleUserId } from "../roleRouting.js";

export const SNIPPET_CHARS = 400;
export const PAGE_CHARS = 2000;
const KEYWORD_POOL = 40;
const RERANK_CHARS = 600;
const TOP = 8;

type Row = {
  id: string; chat_id: string; from_user_id: string; text: string;
  created_at: string; title: string | null; rid: number;
  /** Чат убран в архив: по спеке §7 его история остаётся доступной для поиска. */
  archived_at?: string | null;
};

export type HistoryHit = {
  id: string; чат: string | null; chat_id: string; когда: string; давность: string; кто: string;
  сниппет: string; source_length: number; next_offset: number | null;
  по_словам: number; по_смыслу: number | null;
  /** Архивная сессия: только чтение (§7). */
  архив: boolean;
};

/** Слова запроса, сведённые к основе в 5 знаков — как в темах памяти. */
export function stems(query: string): string[] {
  const words = (query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).map((w) => w.slice(0, 5));
  return [...new Set(words)];
}

function cosine(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

const MEMBER_FROM = `FROM chat_messages m
  LEFT JOIN chat_members cm ON cm.chat_id = m.chat_id AND cm.member_id = ?
  LEFT JOIN chats c ON c.id = m.chat_id`;
const MEMBER_WHERE = `cm.member_id IS NOT NULL`;

/** created_at хранится как UTC «YYYY-MM-DD HH:MM:SS»; роли нужно видеть и дату, и давность. */
export function ageLabel(createdAt: string, now = Date.now()): string {
  const t = Date.parse(createdAt.replace(" ", "T") + "Z");
  if (!Number.isFinite(t)) return "";
  const min = Math.max(0, Math.round((now - t) / 60000));
  if (min < 60) return min + " мин назад";
  if (min < 1440) return Math.round(min / 60) + " ч назад";
  return Math.round(min / 1440) + " дн назад";
}

function authorName(userId: string, selfId: string): string {
  return userId === selfId ? "ты" : userId.startsWith("role_") ? userId.replace(/^role_/, "") : "владелец/другой";
}

export async function searchRoleChatHistory(roleKey: string, query: string, opts: { chatId?: string } = {}) {
  const selfId = roleUserId(roleKey);
  const wanted = stems(query);
  if (!wanted.length) return { найдено: 0, подсказка: "в запросе нет слов длиннее двух букв" };

  // 1. Кандидаты по словам: Cyrillic в SQLite LIKE регистр не сводит, поэтому сверяем в коде.
  const scan = db.prepare(
    `SELECT m.id, m.chat_id, m.from_user_id, m.text, m.created_at, m.rowid AS rid, c.title AS title,
            c.archived_at
       ${MEMBER_FROM}
      WHERE ${MEMBER_WHERE} AND COALESCE(m.is_session_marker, 0) = 0 AND m.text <> ''
        ${opts.chatId ? "AND m.chat_id = ?" : ""}
      ORDER BY m.rowid DESC`,
  );
  const args: unknown[] = opts.chatId ? [selfId, opts.chatId] : [selfId];
  const pool: Array<{ row: Row; hits: number }> = [];
  let scanned = 0, through = 0;
  for (const row of scan.iterate(...args) as Iterable<Row>) {
    scanned++;
    if (row.rid > through) through = row.rid;
    const low = row.text.toLowerCase();
    let hits = 0;
    for (const s of wanted) if (low.includes(s)) hits++;
    if (hits) pool.push({ row, hits });
  }
  pool.sort((a, b) => b.hits - a.hits || b.row.rid - a.row.rid);
  const cands = pool.slice(0, KEYWORD_POOL);

  // 2. Проверка по смыслу: bge-m3 сравнивает запрос с началом каждого кандидата.
  let semantic: Map<string, number> | null = null;
  let semanticNote: string | null = null;
  if (cands.length) {
    try {
      const texts = [query, ...cands.map((c) => c.row.text.slice(0, RERANK_CHARS))];
      const vectors: number[][] = [];
      for (let i = 0; i < texts.length; i += 16) {
        const r = await getEmbeddings(texts.slice(i, i + 16), { purpose: "role_chat_history" });
        vectors.push(...(r.embeddings as number[][]));
      }
      semantic = new Map(cands.map((c, i) => [c.row.id, cosine(vectors[0], vectors[i + 1])]));
    } catch (error) {
      semanticNote = "смысловая проверка недоступна, порядок только по словам: " + (error instanceof Error ? error.message : String(error));
    }
  }

  const maxHits = wanted.length;
  // Свежесть (владелец 20.11.2026): при двух решениях по одному вопросу более
  // позднее актуальнее. Новейший кандидат получает 1, самый старый 0.
  const rids = cands.map((c) => c.row.rid);
  const newest = Math.max(...rids), oldest = Math.min(...rids);
  const scored = cands.map((c) => {
    const kw = c.hits / maxHits;
    const sem = semantic?.get(c.row.id) ?? null;
    const fresh = newest === oldest ? 1 : (c.row.rid - oldest) / (newest - oldest);
    return { c, kw, sem, score: sem === null ? 0.9 * kw + 0.1 * fresh : 0.35 * kw + 0.55 * sem + 0.1 * fresh };
  }).sort((a, b) => b.score - a.score || b.c.row.rid - a.c.row.rid).slice(0, TOP);

  const hits: HistoryHit[] = scored.map(({ c, sem }) => ({
    id: c.row.id, chat_id: c.row.chat_id, чат: c.row.title, когда: c.row.created_at + " UTC", давность: ageLabel(c.row.created_at),
    кто: authorName(c.row.from_user_id, selfId),
    сниппет: c.row.text.slice(0, SNIPPET_CHARS), source_length: c.row.text.length,
    next_offset: c.row.text.length > SNIPPET_CHARS ? SNIPPET_CHARS : null,
    по_словам: c.hits, по_смыслу: sem === null ? null : Math.round(sem * 1000) / 1000,
    архив: Boolean(c.row.archived_at),
  }));
  return {
    найдено: hits.length,
    совпадения: hits,
    ...(semanticNote ? { смысл: semanticNote } : {}),
    покрытие: { проверено_сообщений: scanned, through_rowid: through, complete: true, по_словам_кандидатов: pool.length, проверено_по_смыслу: semantic ? cands.length : 0 },
    подсказка: hits.length
      ? "Нужное открой целиком: mode=open, message_id (и offset для длинных). Архивные сессии (архив=true) доступны только для чтения."
      : "По этим словам ничего нет — попробуй другие слова или синоним.",
  };
}

export function openRoleChatMessage(roleKey: string, messageId: string, offset = 0) {
  const selfId = roleUserId(roleKey);
  const row = db.prepare(
    `SELECT m.id, m.chat_id, m.from_user_id, m.text, m.created_at, m.rowid AS rid, c.title AS title ${MEMBER_FROM} WHERE ${MEMBER_WHERE} AND m.id = ?`,
  ).get(selfId, messageId) as Row | undefined;
  if (!row) return null; // нет такого или чат не этой роли
  const start = Math.max(0, Math.floor(offset) || 0);
  const end = start + PAGE_CHARS;
  const around = db.prepare(
    `SELECT id, from_user_id, substr(text, 1, 300) AS text, created_at, rowid AS rid FROM chat_messages
      WHERE chat_id = ? AND COALESCE(is_session_marker, 0) = 0 AND rowid BETWEEN ? AND ? AND id <> ?
      ORDER BY rowid`,
  ).all(row.chat_id, row.rid - 3, row.rid + 3, row.id) as Array<{ id: string; from_user_id: string; text: string; created_at: string }>;
  return {
    id: row.id, chat_id: row.chat_id, чат: row.title, когда: row.created_at + " UTC", давность: ageLabel(row.created_at), кто: authorName(row.from_user_id, selfId),
    текст: row.text.slice(start, end), source_length: row.text.length, offset: start,
    next_offset: end < row.text.length ? end : null,
    рядом: around.map((r) => ({ id: r.id, кто: authorName(r.from_user_id, selfId), когда: r.created_at + " UTC", текст: r.text })),
  };
}
