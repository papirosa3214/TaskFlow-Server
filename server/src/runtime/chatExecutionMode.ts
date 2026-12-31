import db from "../db.js";

export type ChatExecutionMode = "chat" | "card";
export function parseChatExecutionMode(value: unknown): ChatExecutionMode {
  if (value === "chat" || value === "card") return value;
  throw new Error("Выберите «В чате» или «По карточке»");
}
/**
 * Правило владельца (06.11.2026): переключателя «В чате / По карточке» нет. У чата есть
 * задача (chats.task_id) — card; задачи нет — chat. Ветка (в т.ч. вызванной роли taskflow_delegate)
 * наследует задачу корневого чата. Сохранённые execution_mode в сообщениях и чатах — следы
 * переключателя: колонки остаются, но больше не читаются. messageId оставлен для совместимости.
 */
export function chatExecutionMode(chatId?: string, _messageId?: string): ChatExecutionMode {
  if (!chatId) return "chat";
  // Родитель: ветка — branch_of_chat_id; дочерняя комната вызова роли — свой
  // parent_chat_id (канон 02.12.2026). Прочие parent_chat_id (детские комнаты
  // задач) сюда не относятся — у них режим считается по своей карточке.
  const chat = db.prepare("SELECT task_id, call_role_id, branch_of_chat_id, parent_chat_id FROM chats WHERE id=?").get(chatId) as
    | { task_id: string | null; call_role_id: string | null; branch_of_chat_id: string | null; parent_chat_id: string | null } | undefined;
  if (chat?.task_id) return "card";
  const parent = chat?.branch_of_chat_id ?? (chat?.call_role_id ? chat.parent_chat_id : null);
  if (parent) {
    const root = db.prepare("SELECT task_id FROM chats WHERE id=?").get(parent) as { task_id: string | null } | undefined;
    if (root?.task_id) return "card";
  }
  return "chat";
}
export const CARD_WORK_OPERATIONS = new Set([
  "taskflow_create_task", "taskflow_suggest_subtasks", "taskflow_structure_dictation",
  "taskflow_work_start", "taskflow_review_result", "taskflow_review_code",
  "taskflow_plan_request", "taskflow_task_proposal", "taskflow_subtask_add",
  "taskflow_claim", "taskflow_heartbeat", "taskflow_state", "taskflow_review",
  "taskflow_subtask_work", "taskflow_subtask_done", "taskflow_slot_restart",
  "taskflow_slot_snapshot", "taskflow_report",
]);
/** Каталог конкретной сессии, а не глобальные права роли (владелец 15.11.2026).
 * Общие знания, память, файлы и рабочий чек-лист остаются в обоих каналах. */
// Действия над карточками, включая их создание из чата управляющей ролью.
// CHAT_ONLY ниже отдельно исключает действия, которым нужна поверхность чата.
const CARD_CATALOG_OPERATIONS = new Set([
 ...CARD_WORK_OPERATIONS,
 "taskflow_projects","taskflow_labels","taskflow_task","taskflow_my_tasks","taskflow_project_tasks","taskflow_create_project",
 "taskflow_children","taskflow_dependencies","taskflow_set_task_labels","taskflow_archive",
 "taskflow_task_summary","taskflow_task_daily","taskflow_comment","taskflow_ask_owner","taskflow_consult",
 "taskflow_plan_read","taskflow_plan_create","taskflow_plan_edit","taskflow_plan_ops",
 "taskflow_plan_propose","taskflow_plan_approve","taskflow_plan_proposal_decide",
 "taskflow_plan_from_subtasks","taskflow_node_run","taskflow_mission_contract",
 "taskflow_slot_status","taskflow_slot_reset","taskflow_slot_cancel","taskflow_restart_own_slot",
]);
const CHAT_ONLY_OPERATIONS = new Set([
 "taskflow_work_item_submit","taskflow_checklist_state","taskflow_ask_user_question",
 "taskflow_delegate","taskflow_delegate_steer","taskflow_delegate_status","taskflow_task_proposal",
 "taskflow_work_start","taskflow_review_result","taskflow_review_code","taskflow_restart_own_slot",
]);
/**
 * Что в РАБОТЕ ПО КАРТОЧКЕ недоступно, потому что пишет в чаты (владелец
 * 19.11.2026: «Чат и карточка раздельны. В карточке роли общаются только
 * комментариями карточки»). Список назван явно, а не выводится из регулярки:
 * по нему есть тест, и добавленная в каталог чатовая операция не просочится в
 * карточку только потому, что имя не подошло под шаблон.
 *
 * Общение роли внутри карточки — taskflow_comment (адресат addressee),
 * вопрос владельцу — taskflow_ask_owner. Вызов роли (taskflow_delegate) в
 * карточке заменён адресным комментарием: там нет чата-поверхности, куда
 * вернулся бы ответ вызванной роли.
 */
export const CARD_FORBIDDEN_OPERATIONS = new Set([
 "taskflow_thread_send","taskflow_chat_read",
 "taskflow_delegate","taskflow_delegate_steer","taskflow_delegate_status",
 "taskflow_ask_user_question",
]);
export function contextToolAllowed(name:string,context:{role:string;taskId?:string;subtaskId?:string;executionMode?:ChatExecutionMode}):boolean {
 // Сырой шлюз без контекста используется и вне сессий; каталог всегда задаёт executionMode.
 if(!context.taskId && !context.subtaskId && !context.executionMode)return true;
 const card=Boolean(context.taskId || context.subtaskId || context.executionMode==="card");
 if(card)return !(/^taskflow_(?:chats?_|topic_)/.test(name) || CHAT_ONLY_OPERATIONS.has(name) || CARD_FORBIDDEN_OPERATIONS.has(name));
 const managesCards=context.role==="secretary" || context.role==="code_orchestrator";
 return managesCards || !CARD_CATALOG_OPERATIONS.has(name);
}
/** Only an explicit standalone owner command authorizes a card handoff. */
export function isCardHandoffCommand(text: string): boolean {
  return /^(?:оформи(?:ть)?|создай|создать)\s+(?:(?:это|работу|задачу)\s+)?(?:как\s+|в\s+)?карточк[уа](?:[.!:]|$)/iu.test(text.trim());
}
