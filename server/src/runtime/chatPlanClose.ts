// Конец хода роли с активным планом: текущий пункт обязан быть сдан или заблокирован.
// Несданный пункт получает отметку unclosed без дополнительного обращения к модели.
import db from "../db.js";
import { getProjectForWrite, getTaskForRead, isOwner } from "../access.js";
import { getOwnerIdsForChat } from "../lib/chatParticipants.js";
import {
  chatPlanViewOf,
  markChatItemUnclosed,
  readChatWorkPlan,
} from "../lib/subtaskWorkPlan.js";
import { broadcastToUsers } from "../ws.js";

export type PlanCloseResult = "none" | "closed" | "unclosed";

export type PlanCloseFence = {
  deliveryId?: string;
  sessionGeneration?: number;
  currentItemId?: string | null;
};

/** Объединение основного ответа с возможным отличным результатом служебного хода. */
export function mergeChatFinalText(before: string, after: string): string {
  const earlier = before.trim();
  const later = after.trim();
  if (!earlier) return later;
  if (!later || later === earlier) return earlier;
  return `${earlier}\n\n${later}`;
}

/**
 * Закрывает только пункт, который был текущим в начале хода. Явную сдачу
 * ролью проверяем первой. Проверка generation и delivery выполняется до
 * unclosed, чтобы поздний ответ не менял новую сессию и не съедал её очередь.
 */
export function ensurePlanItemClosed(
  chatId: string,
  roleId: string,
  fence: PlanCloseFence = {},
): PlanCloseResult {
  const plan = readChatWorkPlan(chatId, roleId);
  if (!plan) return "none";
  const itemId = fence.currentItemId === undefined
    ? chatPlanViewOf(plan).current_item_id
    : fence.currentItemId;
  if (!itemId) return "none";

  // Явная сдача могла открыть следующий пункт. Стартовый пункт всё равно
  // закрыт успешно; не ждём совпадения текущего id и не помечаем следующий.
  const submitted = plan.outcomes[itemId];
  if (submitted && !submitted.stale && (submitted.state === "done" || submitted.state === "blocked"))
    return isCurrentDelivery(chatId, roleId, fence) ? "closed" : "none";

  if (submitted && !submitted.stale && submitted.state === "unclosed") return "none";
  if (chatPlanViewOf(plan).current_item_id !== itemId) return "none";

  if (!isCurrentDelivery(chatId, roleId, fence)) return "none";
  markChatItemUnclosed(chatId, roleId, itemId);
  if (!isCurrentDelivery(chatId, roleId, fence)) return "none";

  const updated = readChatWorkPlan(chatId, roleId);
  if (!updated) return "unclosed";
  broadcastPlan(chatId, updated);
  return "unclosed";
}

function isCurrentDelivery(chatId: string, roleId: string, fence: PlanCloseFence): boolean {
  const generation = fence.sessionGeneration ?? currentGeneration(chatId, roleId);
  if (generation === null || generation !== currentGeneration(chatId, roleId)) return false;
  if (fence.deliveryId) {
    const delivery = db.prepare("SELECT session_generation,status FROM chat_message_queue WHERE delivery_id=? AND chat_id=? AND role_id=?")
      .get(fence.deliveryId, chatId, roleId) as { session_generation: number; status: string } | undefined;
    return delivery?.session_generation === generation && (delivery.status === "pending" || delivery.status === "picked");
  }
  const active = db.prepare("SELECT session_generation FROM chat_message_queue WHERE chat_id=? AND role_id=? AND status='pending' ORDER BY created_at DESC LIMIT 1")
    .get(chatId, roleId) as { session_generation: number } | undefined;
  return active?.session_generation === generation;
}

function currentGeneration(chatId: string, roleId: string): number | null {
  return (db.prepare("SELECT generation FROM chat_session_generation WHERE chat_id=? AND role_id=?")
    .get(chatId, roleId) as { generation: number } | undefined)?.generation ?? null;
}

/** Та же аудитория и payload, что у HTTP-сдачи taskflow_work_item_submit. */
function broadcastPlan(chatId: string, plan: ReturnType<typeof readChatWorkPlan>): void {
  if (!plan) return;
  const recipients = new Set(getOwnerIdsForChat(chatId));
  const chat = db.prepare("SELECT id, project_id, parent_chat_id, call_role_id, task_id FROM chats WHERE id=?")
    .get(chatId) as {
      id: string;
      project_id: string | null;
      parent_chat_id: string | null;
      call_role_id: string | null;
      task_id: string | null;
    } | undefined;
  if (chat) {
    const members = db.prepare("SELECT member_id FROM chat_members WHERE chat_id=?").all(chatId) as Array<{ member_id: string }>;
    for (const { member_id } of members) {
      if (canReadChat(chat, member_id)) recipients.add(member_id);
    }
  }
  broadcastToUsers([...recipients], {
    type: "chat:work_plan",
    chatId,
    plan: chatPlanViewOf(plan),
  });
}

function canReadChat(
  chat: { project_id: string | null; parent_chat_id: string | null; call_role_id: string | null; task_id: string | null },
  userId: string,
): boolean {
  if (chat.project_id && !isOwner(userId)) {
    const project = db.prepare("SELECT is_private, archived_at FROM projects WHERE id=?")
      .get(chat.project_id) as { is_private?: number | null; archived_at: string | null } | undefined;
    if (project?.is_private === 1 || project?.archived_at) return false;
  }
  if (chat.task_id && !getTaskForRead(chat.task_id, userId)) return false;
  // Дочерняя комната вызова роли — не тема проекта (канон 02.12.2026 §3):
  // её читает участник, иначе план не доходит до ролей комнаты.
  if (chat.parent_chat_id && !chat.call_role_id) {
    const task = chat.task_id ? getTaskForRead(chat.task_id, userId) : null;
    if (!task || task.project_id !== chat.project_id) return false;
  }
  if (chat.project_id && !chat.parent_chat_id && !getProjectForWrite(chat.project_id, userId)) {
    const teammate = db.prepare(`SELECT 1 FROM task_collaboration_plan_nodes n
      JOIN task_collaboration_plans p ON p.id=n.plan_id JOIN tasks t ON t.id=p.task_id
      JOIN users u ON u.role_key=n.role_key
      WHERE t.project_id=? AND p.status='approved' AND n.skipped_at IS NULL
        AND u.id=? AND u.type='ai'`).get(chat.project_id, userId);
    if (!teammate) return false;
  }
  return true;
}
