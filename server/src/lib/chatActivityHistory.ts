import type Database from 'better-sqlite3';

export interface ChatActivityDay { day: string; requests: number; replies: number; chats: number }
interface SavedMessage { id: string; created_at: string; chat_id: string | null; to_user_id: string | null; canonical_id: string }

/** Read existing history without backfill writes, including archived/closed conversations. */
export function readChatActivityHistory(source: Database.Database, owner: string, timeZone: string, now = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const dayKey = (date: Date) => {
    const parts = formatter.formatToParts(date);
    const value = (type: string) => parts.find(part => part.type === type)!.value;
    return `${value('year')}-${value('month')}-${value('day')}`;
  };
  const timestamp = (value: string) => {
    // SQLite datetime('now') is UTC; ISO values already carry their offset.
    const normalized = value.replace(' ', 'T');
    return new Date(/(?:Z|[+-]\d{2}:\d{2})$/i.test(normalized) ? normalized : normalized + 'Z');
  };
  const today = dayKey(now);
  const anchor = new Date(today + 'T00:00:00Z');
  anchor.setUTCDate(anchor.getUTCDate() - ((anchor.getUTCDay() + 6) % 7) - 175);
  const days: ChatActivityDay[] = Array.from({ length: 182 }, (_, index) => {
    const date = new Date(anchor); date.setUTCDate(date.getUTCDate() + index);
    return { day: date.toISOString().slice(0, 10), requests: 0, replies: 0, chats: 0 };
  });
  const byDay = new Map(days.map(day => [day.day, day]));
  const chatsByDay = new Map<string, Set<string>>();
  // EXISTS avoids multiplying one request by the number of AI participants/attachments.
  const eligible = `SELECT m.id,
      COALESCE(parent.id, branch.id, m.id) AS canonical_id,
      COALESCE(parent.created_at, branch.created_at, m.created_at) AS created_at,
      CASE WHEN parent.id IS NOT NULL THEN parent.chat_id WHEN branch.id IS NOT NULL THEN branch.chat_id ELSE m.chat_id END AS chat_id,
      CASE WHEN parent.id IS NOT NULL THEN parent.to_user_id WHEN branch.id IS NOT NULL THEN branch.to_user_id ELSE m.to_user_id END AS to_user_id
    FROM chat_messages m
    LEFT JOIN chat_messages parent ON parent.id=m.reply_to_message_id
      AND parent.from_user_id=m.from_user_id AND parent.chat_id IS NOT m.chat_id AND parent.text=m.text
    LEFT JOIN chats c ON c.id=m.chat_id
    LEFT JOIN chat_messages branch ON branch.id=c.branch_of_message_id
      AND branch.from_user_id=m.from_user_id AND branch.chat_id=c.branch_of_chat_id AND branch.text=m.text
      AND m.id=(SELECT first.id FROM chat_messages first WHERE first.chat_id=m.chat_id
        AND first.from_user_id=m.from_user_id ORDER BY first.created_at,first.rowid LIMIT 1)
    WHERE m.from_user_id = ? AND COALESCE(m.is_session_marker,0)=0
      AND m.message_type IS NULL AND m.kind IS NULL AND m.service_turn IS NULL
      AND (length(trim(m.text)) > 0 OR EXISTS (SELECT 1 FROM attachments a WHERE a.chat_message_id=m.id))
      AND ((m.channel='chat' AND EXISTS (SELECT 1 FROM chat_members cm JOIN users u ON u.id=cm.member_id
             WHERE cm.chat_id=m.chat_id AND u.type='ai'))
           OR (m.chat_id IS NULL AND EXISTS (SELECT 1 FROM users u WHERE u.id=m.to_user_id AND u.type='ai')))`;
  const requests = source.prepare(eligible).all(owner) as SavedMessage[];
  const validRequestIDs = new Set<string>();
  const countedRequests = new Set<string>();
  let historyStart: string | null = null;
  for (const message of requests) {
    const date = timestamp(message.created_at);
    if (!Number.isFinite(date.getTime()) || date > now) continue;
    const key = dayKey(date);
    // Keep copy IDs eligible for reply linkage, but count the original owner input once.
    validRequestIDs.add(message.id);
    validRequestIDs.add(message.canonical_id);
    if (countedRequests.has(message.canonical_id)) continue;
    countedRequests.add(message.canonical_id);
    if (historyStart === null || key < historyStart) historyStart = key;
    const day = byDay.get(key);
    if (!day) continue;
    day.requests++;
    const chats = chatsByDay.get(key) ?? new Set<string>();
    chats.add(message.chat_id ?? `legacy:${message.to_user_id}`);
    chatsByDay.set(key, chats); day.chats = chats.size;
  }
  const replies = source.prepare(`SELECT r.id,r.created_at,r.reply_to_message_id FROM chat_messages r
    JOIN users u ON u.id=r.from_user_id AND u.type='ai'
    JOIN chat_messages request ON request.id=r.reply_to_message_id AND request.from_user_id=?
    WHERE r.chat_id IS request.chat_id
      AND (r.chat_id IS NOT NULL OR r.from_user_id=request.to_user_id)
      AND COALESCE(r.is_session_marker,0)=0 AND COALESCE(r.partial,0)=0
      AND r.message_type IS NULL AND r.kind IS NULL AND r.service_turn IS NULL
      AND length(trim(r.text)) > 0`).all(owner) as {created_at:string;reply_to_message_id:string}[];
  for (const reply of replies) {
    if (!validRequestIDs.has(reply.reply_to_message_id)) continue;
    const date = timestamp(reply.created_at);
    if (!Number.isFinite(date.getTime()) || date > now) continue;
    const day = byDay.get(dayKey(date));
    if (day) day.replies++;
  }
  return { time_zone: timeZone, history_start: historyStart, days };
}
