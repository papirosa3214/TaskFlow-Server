/**
 * Бюджет обсуждения (спека v1.2 §8, `RoleCall.max_exchanges`).
 *
 * Роли не должны переписываться между собой по кругу: у обсуждения есть
 * лимит обменов, который зависит от режима. Обсуждение открывается на
 * первое действие ролей после сообщения владельца и живёт до его
 * следующего сообщения — оно и начинает новое обсуждение с чистым счётом.
 *
 * Лимит исчерпан — счётчик не обнуляется, а обсуждение закрывается с
 * причиной: новые запуски в этом обсуждении запрещены, пока владелец не
 * напишет снова. Причина хранится в строке (`stop_reason`) и отдаётся
 * владельцу служебным сообщением в ленте — молча обрывать нельзя.
 *
 * Почему таблица, а не поле в `chats`: обсуждений у треда много во
 * времени, а `Run` и `Session` уже отдельные сущности (§8) — счётчик
 * обменов принадлежит обсуждению, не треду.
 */
import crypto from "node:crypto";
import db from "../db.js";

/** Режимы, у которых есть лимит обменов. `question` — обращение роли к роли. */
export type DiscussionMode = "direct" | "broadcast" | "sequential" | "automatic" | "question";

/**
 * Лимиты по спеке: 2 / 3 / 5 / 10 обменов. Чем шире круг участников, тем
 * больше обменов допустимо; обращение роли к роли — самый короткий формат.
 */
export const EXCHANGE_LIMITS: Record<DiscussionMode, number> = {
  question: 2,
  direct: 2,
  broadcast: 3,
  sequential: 5,
  automatic: 10,
};

export const DISCUSSION_MODES = Object.keys(EXCHANGE_LIMITS) as DiscussionMode[];

export function isDiscussionMode(value: unknown): value is DiscussionMode {
  return typeof value === "string" && (DISCUSSION_MODES as string[]).includes(value);
}

export function exchangeLimit(mode: DiscussionMode): number {
  return EXCHANGE_LIMITS[mode] ?? EXCHANGE_LIMITS.direct;
}

export type Discussion = {
  id: string;
  chat_id: string;
  anchor_message_id: string | null;
  mode: DiscussionMode;
  max_exchanges: number;
  exchanges: number;
  status: "open" | "exhausted" | "closed";
  stop_reason: string | null;
};

const COLUMNS = "id, chat_id, anchor_message_id, mode, max_exchanges, exchanges, status, stop_reason";

/** Открытое или исчерпанное обсуждение треда: закрытое не продолжается. */
export function openDiscussionOf(chatId: string): Discussion | null {
  const row = db
    .prepare(`SELECT ${COLUMNS} FROM thread_discussions WHERE chat_id = ? AND status <> 'closed' ORDER BY created_at DESC LIMIT 1`)
    .get(chatId) as Discussion | undefined;
  return row ?? null;
}

/** Последнее обсуждение треда — для отдачи в состоянии треда. */
export function lastDiscussionOf(chatId: string): Discussion | null {
  const row = db
    .prepare(`SELECT ${COLUMNS} FROM thread_discussions WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1`)
    .get(chatId) as Discussion | undefined;
  return row ?? null;
}

function insertDiscussion(chatId: string, mode: DiscussionMode, anchorMessageId: string | null, startedBy: string | null): Discussion {
  const row: Discussion = {
    id: crypto.randomUUID(), chat_id: chatId, anchor_message_id: anchorMessageId,
    mode, max_exchanges: exchangeLimit(mode), exchanges: 0, status: "open", stop_reason: null,
  };
  db.prepare(`INSERT INTO thread_discussions(${COLUMNS}, started_by, created_at, updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))`)
    .run(row.id, row.chat_id, row.anchor_message_id, row.mode, row.max_exchanges,
      row.exchanges, row.status, row.stop_reason, startedBy);
  return row;
}

export type Claim = {
  allowed: boolean;
  discussion_id: string;
  used: number;
  limit: number;
  mode: DiscussionMode;
  /** Причина остановки — то, что видит владелец. */
  stopped?: string;
};

/**
 * Занять один обмен. Без открытого обсуждения оно заводится здесь же —
 * поводом считается сообщение, из-за которого роли проснулись.
 * `allowed:false` означает: лимит исчерпан, запускать нельзя, а причину
 * надо показать владельцу.
 */
export function claimExchange(
  chatId: string,
  mode: DiscussionMode,
  options: { anchorMessageId?: string | null; startedBy?: string | null } = {},
): Claim {
  const existing = openDiscussionOf(chatId);
  const discussion = existing ?? insertDiscussion(chatId, mode, options.anchorMessageId ?? null, options.startedBy ?? null);
  const limit = discussion.max_exchanges;
  const reason = `Лимит обсуждения: ${limit} обменов в режиме «${discussion.mode}». Владелец может продолжить, ответив в треде.`;
  if (discussion.status === "exhausted" || discussion.exchanges >= limit) {
    if (discussion.status !== "exhausted") {
      db.prepare("UPDATE thread_discussions SET status='exhausted', stop_reason=?, updated_at=datetime('now') WHERE id=?")
        .run(reason, discussion.id);
    }
    return { allowed: false, discussion_id: discussion.id, used: discussion.exchanges, limit, mode: discussion.mode, stopped: discussion.stop_reason ?? reason };
  }
  db.prepare("UPDATE thread_discussions SET exchanges=exchanges+1, updated_at=datetime('now') WHERE id=?").run(discussion.id);
  return { allowed: true, discussion_id: discussion.id, used: discussion.exchanges + 1, limit, mode: discussion.mode };
}

/**
 * Служебная строка о том, что обсуждение остановлено лимитом. Пишется один
 * раз на причину: владелец видит в ленте, почему роли замолчали, а не тишину.
 */
export function noticeDiscussionStop(chatId: string, claim: Claim): void {
  const text = claim.stopped ?? "Лимит обсуждения исчерпан";
  const known = db
    .prepare("SELECT 1 FROM chat_messages WHERE chat_id=? AND message_type='system' AND text=? LIMIT 1")
    .get(chatId, text);
  if (known) return;
  db.prepare(
    "INSERT INTO chat_messages(id,from_user_id,text,channel,chat_id,message_type) VALUES(?,?,?,'chat',?,'system')",
  ).run(crypto.randomUUID(), "taskflow_system", text, chatId);
}

/**
 * Владелец написал в тред — обсуждение закрыто, следующий круг начнёт
 * новое с чистым счётом (§8: счётчик принадлежит обсуждению).
 */
export function closeDiscussion(chatId: string, reason = "новое сообщение владельца"): void {
  db.prepare("UPDATE thread_discussions SET status='closed', stop_reason=COALESCE(stop_reason, ?), updated_at=datetime('now') WHERE chat_id=? AND status <> 'closed'")
    .run(reason, chatId);
}
