/**
 * Кто в чате — строка для промпта роли («кого можно позвать через @имя»).
 *
 * Перенесено из `routes/chats.ts` (владелец 01.12.2026, порт чата): раньше это
 * была одна из 36 функций, прибитых к базе внутри маршрута. Теперь формат
 * чистый — получает строки участников и функцию названия роли, отдаёт текст.
 * Запрос к базе остался в старом дереве (`lib/chatParticipants.ts`), маршрут
 * зовёт его через порт `ports/chatParticipants.ts`.
 *
 * Правила дерева — `src/chat-core/README.md`.
 */

/** Строка участника — ровно те поля, которые нужны формату. */
export interface ParticipantRow {
  id: string;
  name: string;
  role: string | null;
  role_key: string | null;
  type: string | null;
}

/** Название роли по ключу. Передаётся снаружи: роли — знание старого дерева. */
export type RoleTitle = (roleKey: string) => string;

/**
 * Собрать список участников.
 *
 * Формат закреплён прежним поведением `participantsText` байт в байт:
 * роль-агент — `- @имя (Название роли)`, владелец — `- имя (владелец)`,
 * остальные — `- имя`; про себя добавляется ` — это ты`.
 */
export function formatParticipants(
  rows: ParticipantRow[],
  selfId: string,
  roleTitle: RoleTitle,
): string {
  return rows
    .map((u) => {
      const me = u.id === selfId ? " — это ты" : "";
      if (u.type === "ai" && u.role_key) return `- @${u.name} (${roleTitle(u.role_key)})${me}`;
      return `- ${u.name}${u.role === "owner" ? " (владелец)" : ""}${me}`;
    })
    .join("\n");
}
