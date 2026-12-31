import db from "../db.js";
import { isRoleOnlyThread } from "./chatRooms.js";
import type { ChatParticipantsReader } from "../chat-core/ports/chatParticipants.js";
import type { ParticipantRow } from "../chat-core/context/participants.js";

export function getOwnerIdsForChat(chatId: string): string[] {
  if (!isRoleOnlyThread(chatId)) return [];
  return (db.prepare("SELECT id FROM users WHERE role='owner'").all() as Array<{ id: string }>).map((r) => r.id);
}

/**
 * Порт «кто в чате»: запрос к базе остался здесь, формат ушёл в новое дерево
 * (`chat-core/context/participants.ts`, владелец 01.12.2026).
 *
 * Почему так: `routes/chats.ts` был самым прибитым файлом сервера — 36 функций
 * внутри маршрута ходили в базу напрямую, из-за чего маршрут тянут 9 модулей, а
 * он тянет 36 chat-модулей. Каждый перенос убирает по одной такой сварке.
 */
export const chatParticipantsReader: ChatParticipantsReader = {
  membersOf(chatId: string): ParticipantRow[] {
    return db
      .prepare(
        `SELECT u.id, u.name, u.role, u.role_key, u.type
           FROM chat_members cm JOIN users u ON u.id = cm.member_id
          WHERE cm.chat_id = ? ORDER BY cm.added_at`,
      )
      .all(chatId) as ParticipantRow[];
  },
};
