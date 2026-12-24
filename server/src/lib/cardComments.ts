import db from "../db.js";

/**
 * Адресные комментарии карточки (владелец 19.11.2026: «Чат и карточка
 * раздельны. В карточке роли общаются только комментариями карточки»).
 *
 * Здесь одна правда о том, кого вообще можно адресовать в ленте карточки:
 * адресат — только роль-участник утверждённого плана ЭТОЙ карточки (узел
 * плана или его шаг). Всё остальное — понятный отказ, а не тихая запись
 * комментария «в никуда».
 */
export type CardCommentParticipant = {
  id: string;
  name: string;
  role_key: string;
};

const norm = (value: string) =>
  value.trim().replace(/^@/, "").toLowerCase().replace(/\s+/g, "_");

/** Роли-участники утверждённого плана карточки. */
export function cardPlanParticipants(taskId: string): CardCommentParticipant[] {
  return db
    .prepare(
      `SELECT u.id, u.name, u.role_key
         FROM users u
        WHERE u.type = 'ai'
          AND u.role_key IS NOT NULL
          AND COALESCE(u.archived, 0) = 0
          AND (
            EXISTS (SELECT 1 FROM subtasks s
                      JOIN task_collaboration_plans p ON p.id = s.collaboration_plan_id
                     WHERE s.task_id = ? AND s.agent_id = u.id AND p.status = 'approved')
            OR EXISTS (SELECT 1 FROM task_collaboration_plan_nodes n
                      JOIN task_collaboration_plans p ON p.id = n.plan_id
                     WHERE p.task_id = ? AND p.status = 'approved' AND n.role_key = u.role_key)
          )
        ORDER BY u.role_key`,
    )
    .all(taskId, taskId) as CardCommentParticipant[];
}

/** Упоминания `@role_key` / `@Имя Роли` в тексте комментария. */
export function mentionTokens(text: string): string[] {
  const out: string[] = [];
  const re = /@([\p{L}\p{N}_-]+)/gu;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) out.push(match[1]);
  return out;
}

function findParticipant(
  participants: CardCommentParticipant[],
  raw: string,
): CardCommentParticipant | undefined {
  const key = norm(raw);
  return participants.find(
    (p) =>
      p.id === raw.trim() ||
      norm(p.role_key) === key ||
      norm(p.name) === key,
  );
}

export type AddresseeResolution =
  | { ok: true; addressee: CardCommentParticipant | null }
  | { ok: false; error: string };

/**
 * Разобрать адресата комментария: явное поле `addressee` (role_key, имя или
 * id роли) либо упоминание `@роль` в тексте. Явное поле важнее упоминания.
 * Нет адресата — обычный комментарий в ленту, это не ошибка.
 */
export function resolveCommentAddressee(
  taskId: string,
  input: { addressee?: string | null; text?: string | null },
): AddresseeResolution {
  const participants = cardPlanParticipants(taskId);
  const known = participants.map((p) => p.role_key).join(", ") || "в плане пока нет ролей";
  const teamHint = " Вызови taskflow_team_read, чтобы увидеть команду.";
  const asked = String(input.addressee ?? "").trim();
  if (asked) {
    const hit = findParticipant(participants, asked);
    if (!hit) {
      return {
        ok: false,
        error:
          `Адресат «${asked}» не участвует в плане этой карточки. Адресный комментарий уходит только роли-участнику плана: ${known}.`
          + teamHint
          + " Если вопрос к владельцу — используй taskflow_ask_owner.",
      };
    }
    return { ok: true, addressee: hit };
  }
  for (const token of mentionTokens(String(input.text ?? ""))) {
    const hit = findParticipant(participants, token);
    if (hit) return { ok: true, addressee: hit };
  }
  return { ok: true, addressee: null };
}

/**
 * Проверить, что комментарий-вопрос существует в этой же карточке.
 * Отвечать на чужой комментарий (другая карточка) нельзя: лента одной
 * карточки не должна ссылаться на ленту другой.
 */
export function checkReplyTarget(
  taskId: string,
  replyToId: string | null | undefined,
): { ok: true; replyToId: string | null } | { ok: false; error: string } {
  const raw = String(replyToId ?? "").trim();
  if (!raw) return { ok: true, replyToId: null };
  const row = db
    .prepare("SELECT id, task_id FROM comments WHERE id = ?")
    .get(raw) as { id: string; task_id: string } | undefined;
  if (!row || row.task_id !== taskId) {
    return {
      ok: false,
      error:
        "reply_to_id: такого комментария в этой карточке нет. Отвечать можно только на комментарий этой же карточки — taskflow_comment отдаёт id каждого комментария.",
    };
  }
  return { ok: true, replyToId: raw };
}
