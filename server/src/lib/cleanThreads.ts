import crypto from "node:crypto";
import db from "../db.js";
import { historyBlocksV1Cached } from "./chatV1/historyBlocksV1.js";
import { parseRoleContractV1 } from "./roleContractV1.js";
import { resolveChecklistTarget } from "./chatChecklist.js";

/**
 * Чистое хранилище тредов нового чатового слоя.
 *
 * Здесь нет пользователей, владельцев и membership: доступ проверяется на
 * границе HTTP-запроса, а не в предметных таблицах. История старых чатов
 * (chats/chat_messages) сюда не переносится и не читается.
 */
export const CLEAN_THREADS_SCHEMA = `
CREATE TABLE IF NOT EXISTS pure_threads (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pure_thread_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES pure_threads(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('user','assistant','system')),
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  reply_to_message_id TEXT,
  seq INTEGER NOT NULL,
  UNIQUE(thread_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_pure_thread_messages_thread
  ON pure_thread_messages(thread_id, seq);
CREATE TABLE IF NOT EXISTS pure_thread_message_attachments (
  message_id TEXT NOT NULL REFERENCES pure_thread_messages(id) ON DELETE CASCADE,
  attachment_id TEXT NOT NULL,
  PRIMARY KEY(message_id, attachment_id)
);
`;


export const PURE_THREAD_TURNS_SCHEMA = `
CREATE TABLE IF NOT EXISTS pure_thread_turns (
  thread_id TEXT NOT NULL REFERENCES pure_threads(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  role_id TEXT NOT NULL,
  user_message_id TEXT NOT NULL REFERENCES pure_thread_messages(id) ON DELETE CASCADE,
  assistant_message_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('running','completed','failed')),
  http_status INTEGER,
  error_code TEXT,
  error_text TEXT,
  session_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (thread_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_pure_thread_turns_user
  ON pure_thread_turns(user_message_id);
`;

export interface CleanThread {
  id: string;
  title: string;
  created_at: string;
}

export interface CleanThreadAttachment {
  id: string;
  file_name: string;
  mime: string;
  size: number;
}

export interface CleanThreadMessage {
  id: string;
  role: string;
  text: string;
  created_at: string;
  reply_to_message_id: string | null;
  attachments: CleanThreadAttachment[];
  blocks?: ReturnType<typeof historyBlocksV1Cached>;
  checklist_state?: ReturnType<typeof cleanThreadChecklistState>;
}

function cleanThreadMessageBlocks(message: { id: string; role: string; text: string }): Pick<CleanThreadMessage, "blocks" | "checklist_state"> {
  if (message.role !== "assistant") return {};
  const blocks = historyBlocksV1Cached(parseRoleContractV1(message.text).text);
  const checklist_state = blocks.some(block => block.type === "widget") ? cleanThreadChecklistState(message.id) : [];
  return { blocks, ...(checklist_state.length ? { checklist_state } : {}) };
}

export function cleanThreadChecklistState(messageId: string) {
  const rows = db.prepare(`SELECT widget_key,item_key,done FROM pure_thread_checklist_items
    WHERE message_id=? ORDER BY widget_key,item_key`).all(messageId) as {widget_key:string;item_key:string;done:number}[];
  return rows.map(row => ({ ...row, done: Boolean(row.done) }));
}

export function setCleanThreadChecklistItem(message: CleanThreadMessage, widgetKey: string, itemKey: string, done: boolean) {
  const target = resolveChecklistTarget(parseRoleContractV1(message.text).text, widgetKey, itemKey);
  db.prepare(`INSERT INTO pure_thread_checklist_items(message_id,widget_key,item_key,done) VALUES(?,?,?,?)
    ON CONFLICT(message_id,widget_key,item_key) DO UPDATE SET done=excluded.done`)
    .run(message.id, target.widget.widget_key, target.item.key, Number(done));
  return cleanThreadChecklistState(message.id);
}

export function cleanThreadMessageAttachments(messageId: string): CleanThreadAttachment[] {
  return db
    .prepare(
      `SELECT a.id, a.file_name, a.mime, a.size
         FROM pure_thread_message_attachments l
         JOIN attachments a ON a.id = l.attachment_id
        WHERE l.message_id = ?
        ORDER BY a.created_at ASC, a.id ASC`,
    )
    .all(messageId) as CleanThreadAttachment[];
}

export function canLinkCleanThreadAttachments(ownerId: string, ids: string[]): boolean {
  if (ids.length === 0) return true;
  const unique = [...new Set(ids)];
  const check = db.prepare(
    `SELECT 1 FROM attachments
      WHERE id = ? AND user_id = ? AND task_id IS NULL AND comment_id IS NULL AND chat_message_id IS NULL`,
  );
  return unique.every((id) => Boolean(check.get(id, ownerId)));
}

export function linkCleanThreadAttachments(messageId: string, ids: string[]): void {
  const insert = db.prepare(
    "INSERT OR IGNORE INTO pure_thread_message_attachments(message_id, attachment_id) VALUES(?, ?)",
  );
  for (const id of [...new Set(ids)]) insert.run(messageId, id);
}

export function createCleanThread(input: { title?: string } = {}): CleanThread {
  const thread: CleanThread = {
    id: crypto.randomUUID(),
    title: input.title ?? "",
    created_at: new Date().toISOString(),
  };
  db.prepare("INSERT INTO pure_threads(id,title,created_at) VALUES(?,?,?)").run(
    thread.id,
    thread.title,
    thread.created_at,
  );
  return thread;
}

export function renameCleanThread(id: string, title: string): CleanThread | null {
  const result = db.prepare("UPDATE pure_threads SET title = ? WHERE id = ?").run(title, id);
  if (result.changes === 0) return null;
  return readCleanThread(id) ?? null;
}

export function deleteCleanThread(id: string): boolean {
  return db.prepare("DELETE FROM pure_threads WHERE id = ?").run(id).changes > 0;
}

export function readCleanThread(id: string): CleanThread | undefined {
  return db.prepare("SELECT id, title, created_at FROM pure_threads WHERE id = ?").get(id) as
    | CleanThread
    | undefined;
}

export function cleanThreadHistoryStart(threadId: string): number {
  const thread = db.prepare("SELECT history_start_seq FROM pure_threads WHERE id=?")
    .get(threadId) as { history_start_seq: number } | undefined;
  return thread?.history_start_seq ?? 0;
}

export function advanceCleanThreadHistory(threadId: string): number {
  const row = db.prepare(`UPDATE pure_threads
    SET history_start_seq=MAX(history_start_seq + 1,
      (SELECT COALESCE(MAX(seq),0) + 1 FROM pure_thread_messages WHERE thread_id=?))
    WHERE id=? RETURNING history_start_seq`).get(threadId, threadId) as { history_start_seq: number };
  return row.history_start_seq;
}

export interface CleanThreadListItem {
  thread_id: string;
  title: string;
  created_at: string;
}

export interface CleanThreadMessageWithSequence extends CleanThreadMessage {
  sequence: number;
}

export interface CleanThreadMessagesPage {
  messages: CleanThreadMessageWithSequence[];
  cursor: number;
  has_more: boolean;
}

export function listCleanThreads(): CleanThreadListItem[] {
  return db
    .prepare(
      `SELECT id AS thread_id, title, created_at
         FROM pure_threads
        ORDER BY created_at DESC, rowid DESC`,
    )
    .all() as CleanThreadListItem[];
}

export function readCleanThreadMessagesPage(
  threadId: string,
  query: { after: number | null; before: number | null; limit: number | null },
): CleanThreadMessagesPage {
  const historyStart = cleanThreadHistoryStart(threadId);
  const conditions = ["thread_id = ?", "seq >= ?"];
  const params: Array<string | number> = [threadId, historyStart];
  if (query.after !== null) {
    conditions.push("seq > ?");
    params.push(query.after);
  }
  if (query.before !== null) {
    conditions.push("seq < ?");
    params.push(query.before);
  }
  const select = `SELECT id, role, text, created_at, reply_to_message_id, seq AS sequence
                    FROM pure_thread_messages
                   WHERE ${conditions.join(" AND ")}`;
  let messages: CleanThreadMessageWithSequence[];
  if (query.limit !== null && (query.before !== null || query.after === null)) {
    messages = db
      .prepare(`SELECT * FROM (${select} ORDER BY seq DESC LIMIT ?) ORDER BY sequence ASC`)
      .all(...params, query.limit) as CleanThreadMessageWithSequence[];
  } else {
    messages = db
      .prepare(`${select} ORDER BY seq ASC${query.limit !== null ? " LIMIT ?" : ""}`)
      .all(...(query.limit !== null ? [...params, query.limit] : params)) as CleanThreadMessageWithSequence[];
  }

  messages = messages.map((message) => ({
    ...message,
    attachments: cleanThreadMessageAttachments(message.id),
    ...cleanThreadMessageBlocks(message),
  }));

  let hasMore = false;
  if (messages.length > 0) {
    const firstSequence = Number(messages[0].sequence);
    const lastSequence = Number(messages[messages.length - 1].sequence);
    if (query.before !== null) {
      hasMore = Boolean(
        db
          .prepare("SELECT 1 FROM pure_thread_messages WHERE thread_id = ? AND seq >= ? AND seq < ? LIMIT 1")
          .get(threadId, historyStart, firstSequence),
      );
    } else if (query.after !== null) {
      hasMore = Boolean(
        db
          .prepare("SELECT 1 FROM pure_thread_messages WHERE thread_id = ? AND seq > ? LIMIT 1")
          .get(threadId, lastSequence),
      );
    } else if (query.limit !== null) {
      hasMore = Boolean(
        db
          .prepare("SELECT 1 FROM pure_thread_messages WHERE thread_id = ? AND seq >= ? AND seq < ? LIMIT 1")
          .get(threadId, historyStart, firstSequence),
      );
    }
  }
  const cursor = messages.length
    ? Number(messages[messages.length - 1].sequence) || 0
    : query.after ?? 0;
  return { messages, cursor, has_more: hasMore };
}

export function readCleanThreadMessages(threadId: string): CleanThreadMessageWithSequence[] {
  return readCleanThreadMessagesPage(threadId, { after: null, before: null, limit: null }).messages;
}


export interface CleanThreadTurn {
  thread_id: string;
  idempotency_key: string;
  role_id: string;
  user_message_id: string;
  assistant_message_id: string;
  run_id: string;
  status: "running" | "completed" | "failed";
  http_status: number | null;
  error_code: string | null;
  error_text: string | null;
  session_id: string | null;
  created_at: string;
  updated_at: string;
}

export function createCleanThreadMessage(input: {
  id?: string;
  threadId: string;
  role: "user" | "assistant" | "system";
  text: string;
  replyToMessageId?: string | null;
  createdAt?: string;
}): CleanThreadMessage {
  const id = input.id ?? crypto.randomUUID();
  const createdAt = input.createdAt ?? new Date().toISOString();
  const seq = Math.max(cleanThreadHistoryStart(input.threadId), Number(
    (
      db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM pure_thread_messages WHERE thread_id = ?").get(
        input.threadId,
      ) as { next: number }
    ).next,
  ));
  db.prepare(
    "INSERT INTO pure_thread_messages(id,thread_id,role,text,created_at,reply_to_message_id,seq) VALUES(?,?,?,?,?,?,?)",
  ).run(id, input.threadId, input.role, input.text, createdAt, input.replyToMessageId ?? null, seq);
  return {
    id,
    role: input.role,
    text: input.text,
    created_at: createdAt,
    reply_to_message_id: input.replyToMessageId ?? null,
    attachments: [],
    ...cleanThreadMessageBlocks({ ...input, id }),
  };
}

export function readCleanThreadMessage(id: string, threadId?: string): CleanThreadMessage | undefined {
  const row = db
    .prepare(
      `SELECT m.id,m.role,m.text,m.created_at,m.reply_to_message_id FROM pure_thread_messages m
       JOIN pure_threads t ON t.id=m.thread_id WHERE m.id=? AND m.seq>=t.history_start_seq
         AND (? IS NULL OR m.thread_id=?)`,
    )
    .get(id, threadId ?? null, threadId ?? null) as Omit<CleanThreadMessage, "attachments"> | undefined;
  if (!row) return undefined;
  return { ...row, attachments: cleanThreadMessageAttachments(row.id), ...cleanThreadMessageBlocks(row) };
}

export function readCleanThreadTurn(threadId: string, idempotencyKey: string): CleanThreadTurn | undefined {
  return db
    .prepare("SELECT * FROM pure_thread_turns WHERE thread_id = ? AND idempotency_key = ?")
    .get(threadId, idempotencyKey) as CleanThreadTurn | undefined;
}

export function createCleanThreadTurn(input: {
  threadId: string;
  idempotencyKey: string;
  roleId: string;
  userMessageId: string;
  assistantMessageId: string;
  runId: string;
}): CleanThreadTurn {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO pure_thread_turns(
       thread_id, idempotency_key, role_id, user_message_id, assistant_message_id,
       run_id, status, created_at, updated_at
     ) VALUES(?,?,?,?,?,?,'running',?,?)`,
  ).run(
    input.threadId,
    input.idempotencyKey,
    input.roleId,
    input.userMessageId,
    input.assistantMessageId,
    input.runId,
    now,
    now,
  );
  return readCleanThreadTurn(input.threadId, input.idempotencyKey)!;
}

export function completeCleanThreadTurn(input: {
  threadId: string;
  idempotencyKey: string;
  assistantMessageId: string;
  replyToMessageId: string;
  text: string;
  runId: string;
  sessionId: string | null;
}): CleanThreadMessage {
  return db.transaction(() => {
    const reply = createCleanThreadMessage({
      id: input.assistantMessageId,
      threadId: input.threadId,
      role: "assistant",
      text: input.text,
      replyToMessageId: input.replyToMessageId,
    });
    const result = db
      .prepare(
        `UPDATE pure_thread_turns
            SET status='completed', http_status=200, run_id=?, session_id=?, updated_at=?
          WHERE thread_id=? AND idempotency_key=? AND status='running'`,
      )
      .run(input.runId, input.sessionId, new Date().toISOString(), input.threadId, input.idempotencyKey);
    if (result.changes !== 1) throw new Error("Чистый ход уже завершён или не найден");
    return reply;
  })();
}

export function failCleanThreadTurn(input: {
  threadId: string;
  idempotencyKey: string;
  httpStatus: number;
  code: string;
  error: string;
}): void {
  db.prepare(
    `UPDATE pure_thread_turns
        SET status='failed', http_status=?, error_code=?, error_text=?, updated_at=?
      WHERE thread_id=? AND idempotency_key=? AND status='running'`,
  ).run(
    input.httpStatus,
    input.code,
    input.error,
    new Date().toISOString(),
    input.threadId,
    input.idempotencyKey,
  );
}
