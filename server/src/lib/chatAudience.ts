// Кому адресованы события комнаты (владелец 29.11.2026).
//
// Участники `chat_members` — ограничение для ролей. Владелец сервера видит
// всё и получает события любой комнаты, даже если строки участника у него
// нет: иначе вопрос роли, заданный в личной комнате, до него не доходит —
// клиент не получает live-событие, а «Входящие» прятали вопрос по членству.
//
// Отдельный модуль, а не `chatRooms`: тот уже тянет `chatCoordination`,
// и обратный импорт дал бы цикл.
import db from "../db.js";

/** Участники комнаты плюс владелец — получатели её событий. */
export function roomAudience(chatId: string): string[] {
  const ids = (
    db.prepare("SELECT member_id FROM chat_members WHERE chat_id=?").all(chatId) as Array<{ member_id: string }>
  ).map((r) => r.member_id);
  const owners = (
    db.prepare("SELECT id FROM users WHERE role='owner' AND COALESCE(archived,0)=0").all() as Array<{ id: string }>
  ).map((r) => r.id);
  for (const id of owners) if (!ids.includes(id)) ids.push(id);
  return ids;
}
