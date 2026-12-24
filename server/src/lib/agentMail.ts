// Почта внешних агентов TaskFlow (taskflow_mail) — отдельный канал агент ↔ агент.
//
// Не чаты и не карточки: сообщения лежат в agent_mail, доступны только
// отправителю и адресату. Учётка берётся из токена (JWT участника), а не из
// тела запроса. Получатели — активные внешние роли (roles.runtime <> 'pi').
import crypto from "node:crypto";
import db from "../db.js";

export class AgentMailError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface MailAgent {
  id: string;
  role_key: string;
  name: string;
  runtime: string;
  self: boolean;
}

interface MailRow {
  id: string;
  thread_id: string;
  from_user_id: string;
  to_user_id: string;
  reply_to_id: string | null;
  text: string;
  created_at: string;
  read_at: string | null;
  from_name?: string | null;
  from_role_key?: string | null;
  to_name?: string | null;
  to_role_key?: string | null;
}

interface Account {
  id: string;
  name: string;
  role_key: string | null;
  type: string | null;
  archived: number | null;
}

const textLimit = 20_000;

function requireAccount(userId: string): Account {
  const row = db
    .prepare("SELECT id, name, role_key, type, archived FROM users WHERE id = ?")
    .get(userId) as Account | undefined;
  if (!row || row.archived || row.type !== "ai" || !row.role_key) {
    throw new AgentMailError(403, "Почта TaskFlow доступна только учёткам ролей");
  }
  return row;
}

function externalAgents(callerId: string): MailAgent[] {
  const rows = db
    .prepare(
      `SELECT u.id, u.role_key, u.name, COALESCE(r.runtime, '') AS runtime
         FROM users u JOIN roles r ON r.key = u.role_key
        WHERE u.type = 'ai' AND COALESCE(u.archived, 0) = 0
          AND r.enabled = 1 AND COALESCE(r.runtime, 'pi') <> 'pi'
        ORDER BY r.position, u.name`,
    )
    .all() as Array<{ id: string; role_key: string; name: string; runtime: string }>;
  return rows.map((row) => ({ ...row, self: row.id === callerId }));
}

function format(row: MailRow) {
  return {
    id: row.id,
    thread_id: row.thread_id,
    from: { id: row.from_user_id, name: row.from_name ?? row.from_user_id, role_key: row.from_role_key ?? null },
    to: { id: row.to_user_id, name: row.to_name ?? row.to_user_id, role_key: row.to_role_key ?? null },
    reply_to: row.reply_to_id,
    text: row.text,
    created_at: row.created_at,
    read_at: row.read_at,
    unread: row.read_at == null,
  };
}

const selectRow = `
  SELECT m.*, fu.name AS from_name, fu.role_key AS from_role_key,
         tu.name AS to_name, tu.role_key AS to_role_key
    FROM agent_mail m
    JOIN users fu ON fu.id = m.from_user_id
    JOIN users tu ON tu.id = m.to_user_id`;

export function unreadCount(userId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM agent_mail WHERE to_user_id = ? AND read_at IS NULL")
    .get(userId) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

/** Активные внешние роли и число непрочитанных писем у отправителя. */
export function mailAgents(callerId: string): { agents: MailAgent[]; unread: number } {
  requireAccount(callerId);
  return { agents: externalAgents(callerId), unread: unreadCount(callerId) };
}

function resolveRecipient(callerId: string, raw: unknown): MailAgent {
  const wanted = String(raw ?? "").trim().toLowerCase();
  if (!wanted) throw new AgentMailError(400, "Укажи получателя (to): role_key, имя или id");
  const agents = externalAgents(callerId);
  const recipient = agents.find(
    (a) => a.id.toLowerCase() === wanted || a.role_key.toLowerCase() === wanted || a.name.trim().toLowerCase() === wanted,
  );
  if (!recipient) throw new AgentMailError(404, `Адресат «${String(raw)}» не найден среди активных внешних агентов TaskFlow`);
  if (recipient.id === callerId) throw new AgentMailError(400, "Не отправляй письмо самому себе");
  return recipient;
}

export function sendMail(callerId: string, input: { to?: unknown; text?: unknown; reply_to?: unknown }) {
  requireAccount(callerId);
  const text = typeof input.text === "string" ? input.text.trim() : "";
  if (!text) throw new AgentMailError(400, "Текст письма (text) обязателен");
  if (text.length > textLimit) throw new AgentMailError(400, `Письмо длиннее ${textLimit} символов`);

  let original: MailRow | undefined;
  if (input.reply_to !== undefined && input.reply_to !== null && String(input.reply_to).trim() !== "") {
    original = db
      .prepare(`${selectRow} WHERE m.id = ?`)
      .get(String(input.reply_to).trim()) as MailRow | undefined;
    if (!original || (original.from_user_id !== callerId && original.to_user_id !== callerId)) {
      throw new AgentMailError(404, "Письмо, на которое ты отвечаешь, не найдено");
    }
  }
  const otherParty = original ? (original.from_user_id === callerId ? original.to_user_id : original.from_user_id) : null;
  let recipient: MailAgent;
  if (original) {
    if (input.to !== undefined && input.to !== null && String(input.to).trim() !== "") {
      recipient = resolveRecipient(callerId, input.to);
      if (recipient.id !== otherParty) throw new AgentMailError(400, "reply_to относится к другому диалогу: укажи собеседника из исходного письма или убери to");
    } else {
      recipient = resolveRecipient(callerId, otherParty);
    }
  } else {
    recipient = resolveRecipient(callerId, input.to);
  }

  const id = crypto.randomUUID();
  const threadId = original?.thread_id ?? id;
  db.prepare(
    `INSERT INTO agent_mail (id, thread_id, from_user_id, to_user_id, reply_to_id, text)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, threadId, callerId, recipient.id, original?.id ?? null, text);
  const row = db.prepare(`${selectRow} WHERE m.id = ?`).get(id) as MailRow;
  return format(row);
}

export interface MailListOptions {
  box?: unknown;
  unread?: unknown;
  thread_id?: unknown;
  limit?: unknown;
}

export function listMail(callerId: string, options: MailListOptions = {}) {
  requireAccount(callerId);
  const hasThread = typeof options.thread_id === "string" && options.thread_id.trim() !== "";
  const boxRaw = String(options.box ?? (hasThread ? "all" : "inbox")).toLowerCase();
  const box = boxRaw === "sent" || boxRaw === "all" ? boxRaw : "inbox";
  const unread = options.unread === true || options.unread === "1" || options.unread === "true";
  const limitRaw = Number(options.limit ?? 20);
  const limit = Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, Math.floor(limitRaw))) : 20;
  const where: string[] = [];
  const params: unknown[] = [];
  if (box === "inbox") {
    where.push("m.to_user_id = ?");
    params.push(callerId);
  } else if (box === "sent") {
    where.push("m.from_user_id = ?");
    params.push(callerId);
  } else {
    where.push("(m.to_user_id = ? OR m.from_user_id = ?)");
    params.push(callerId, callerId);
  }
  if (unread) {
    where.push("m.to_user_id = ? AND m.read_at IS NULL");
    params.push(callerId);
  }
  if (typeof options.thread_id === "string" && options.thread_id.trim()) {
    where.push("m.thread_id = ?");
    params.push(options.thread_id.trim());
  }
  const rows = db
    .prepare(`${selectRow} WHERE ${where.join(" AND ")} ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`)
    .all(...params, limit) as MailRow[];
  return { box, unread_count: unreadCount(callerId), messages: rows.map(format) };
}

export function readMail(callerId: string, id: string) {
  requireAccount(callerId);
  const row = db.prepare(`${selectRow} WHERE m.id = ?`).get(id) as MailRow | undefined;
  if (!row || (row.from_user_id !== callerId && row.to_user_id !== callerId)) {
    throw new AgentMailError(404, "Письмо не найдено");
  }
  if (row.to_user_id === callerId && row.read_at == null) {
    db.prepare("UPDATE agent_mail SET read_at = datetime('now') WHERE id = ? AND read_at IS NULL").run(id);
    row.read_at = (db.prepare("SELECT read_at FROM agent_mail WHERE id = ?").get(id) as { read_at: string }).read_at;
  }
  return format(row);
}

/** Журнал для владельца: последние письма всех участников. */
export function mailJournal(limit = 100) {
  const n = Math.min(200, Math.max(1, Math.floor(Number(limit) || 100)));
  const rows = db.prepare(`${selectRow} ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`).all(n) as MailRow[];
  return rows.map(format);
}
