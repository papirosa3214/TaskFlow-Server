/** A mode belongs to one queued turn, including handoffs. */
export type ChatWorkMode = "work" | "plan" | "deep_research" | "discussion" | "goal";

/** Единый канон режимов чата: по нему же разбирается значение из запроса. */
export const CHAT_WORK_MODES: readonly ChatWorkMode[] = ["work", "plan", "deep_research", "discussion", "goal"];

export function parseChatWorkMode(value: unknown): ChatWorkMode {
  if (value === undefined) return "work";
  if (typeof value === "string" && (CHAT_WORK_MODES as readonly string[]).includes(value)) return value as ChatWorkMode;
  throw new Error("Неизвестный режим работы");
}

/**
 * Инструменты чтения — единственный общий источник для режима «План».
 * Раньше рядом жили universalTaskflow.READ/isReadOperation, chatCommands.NATIVE_TOOLS,
 * roleRunAccess.CHAT_TOOLS и фильтры Pi-адаптера; они расходились. Теперь всё
 * сводится сюда (инвентарь — note://878d1f88-9f1d-4cb9-9643-2e8e434b0bb7).
 */
export const PLANNING_TOOLS = [
  "read", "grep", "find", "ls", "taskflow_code_search", "taskflow_git_status",
  "taskflow_skills", "taskflow_use_skill", "taskflow_integrations",
  "taskflow_my_tasks", "taskflow_task", "taskflow_rules", "taskflow_status",
  "taskflow_agents", "taskflow_chat_read", "taskflow_projects", "taskflow_project_tasks",
  "taskflow_my_stats", "taskflow_docs", "taskflow_doc_read", "taskflow_kb_search",
  "taskflow_runtime", "taskflow_weather", "taskflow_recall",
  // Чтение на хосте и проверки на чтение по белому списку (владелец 06.11.2026).
  "taskflow_hosts", "taskflow_host_read", "taskflow_host_ls", "taskflow_host_grep", "taskflow_host_find",
  "taskflow_diagnose", "taskflow_logs",
  // Чтение задач и материалов, которые раньше были только в universalTaskflow.READ.
  "taskflow_routines", "taskflow_routine_read", "taskflow_routine_runs", "taskflow_routine_preview",
  "taskflow_team_read", "taskflow_plan_read", "taskflow_children",
  "taskflow_task_summary", "taskflow_task_daily", "taskflow_calendar_events",
  "taskflow_library", "taskflow_checklist_state",
  "web_search", "web_get", "ocr", "youtube", "local_model",
];

/** Внешние сервисы: только чтение в режиме «План» (things/todoist/infra). */
const READ_ONLY_EXTERNAL = /^(things_(today|inbox|upcoming|anytime|someday|list|search|get|projects|areas)|todoist_(get|list|filter|export)_[\w-]+|mcp__infra__)/;

/** Описание режима: чем он ограничен и когда считается законченным. */
export interface ModeSpec {
  title: string;
  purpose: string;
  allowedTools: "all" | "read-only" | string[];
  turnBudget: { maxToolCalls: number | null; maxTurns: number | null };
  requiresSources: boolean;
  responseFormat: string;
  stopWhen: string;
}

export const MODE_SPEC: Record<ChatWorkMode, ModeSpec> = {
  work: {
    title: "Работа",
    purpose: "Ответить и выполнить поручённое, не начиная работ без поручения.",
    allowedTools: "all",
    // Потолок берётся из настройки chat_work_max_tool_calls (turnBudget.ts).
    turnBudget: { maxToolCalls: null, maxTurns: 1 },
    requiresSources: false,
    responseFormat: "Сначала короткий ответ или вопрос владельцу; действие — только по явному поручению. Сборки, тесты, установки и перезапуски — только по прямой команде.",
    stopWhen: "Ответ дан или поручение выполнено; без поручения работа не начата.",
  },
  plan: {
    title: "План",
    purpose: "Собрать план изменений без исполнения.",
    allowedTools: "read-only",
    turnBudget: { maxToolCalls: null, maxTurns: 1 },
    requiresSources: false,
    responseFormat: "Нумерованные шаги; у каждого — что меняется (файл/команда) и критерий приёмки; отдельно «что не делаю» и источники, на которых основан план.",
    stopWhen: "План выдан полностью, ни одной правки не внесено, taskflow_work_plan не заведён.",
  },
  deep_research: {
    title: "Глубокое исследование",
    purpose: "Разобраться в вопросе по источникам и сохранить отчёт.",
    allowedTools: "all",
    turnBudget: { maxToolCalls: 40, maxTurns: null },
    requiresSources: true,
    responseFormat: "Вывод + список источников (минимум 3 со ссылками) + сохранённый документ.",
    stopWhen: "Вывод и документ с источниками выданы.",
  },
  discussion: {
    title: "Обсуждение",
    purpose: "Разговор и уточнение замысла без производства работ.",
    allowedTools: "all",
    // Лимит ходов беседы. Лимит обменов между ролями — отдельная ось:
    // server/src/lib/discussionBudget.ts (direct 2 / broadcast 3 / sequential 5 / automatic 10).
    turnBudget: { maxToolCalls: null, maxTurns: 5 },
    requiresSources: false,
    responseFormat: "Разбор вариантов и вопросов; работы не производить. Решение — за владельцем.",
    stopWhen: "Решено, что делать дальше, или кончились ходы.",
  },
  goal: {
    title: "Цель",
    purpose: "Добиться проверяемого результата сохранённой цели; чек-лист только при необходимости.",
    allowedTools: "all",
    // maxTurns берётся из настройки chat_goal_max_turns (serverSettingsRegistry.ts:177).
    turnBudget: { maxToolCalls: null, maxTurns: null },
    requiresSources: false,
    responseFormat: "Результат по сохранённой цели, критерии приёмки и доказательство проверки. Состояние принимает сервер через taskflow_goal_report; текст ответа сам по себе его не меняет.",
    stopWhen: "Достигнута и проверена вся цель, нужен ответ владельца, возник реальный блокер или исчерпан лимит.",
  },
};

/**
 * Разрешён ли инструмент в режиме. Единственное правило: и каталог инструментов
 * (Pi-адаптер, chatCommands, roleRunAccess), и операционный слой
 * (universalTaskflow, composioPolicy) зовут эту функцию, а не свои списки.
 */
export function modeAllowsTool(mode: ChatWorkMode, name: string): boolean {
  // Контекстные режимы (чат задачи, обсуждение карточки) в MODE_SPEC не входят
  // и решаются своими правилами (universalTaskflow.operationRestriction).
  const spec = MODE_SPEC[mode];
  if (!spec) return true;
  const allowed = spec.allowedTools;
  if (allowed === "all") return true;
  if (allowed === "read-only") return isReadToolName(name);
  return allowed.includes(name);
}

/** Имя инструмента в любом из принятых префиксов (read/taskflow_x/mcp__taskflow__x). */
export function isReadToolName(name: string): boolean {
  const bare = name.replace(/^mcp__taskflow__|^mcp__taskflow_/, "");
  return bare === "taskflow_script" || bare==="knowledge_search" || bare==="knowledge_notes_search" || bare==="knowledge_read" || PLANNING_TOOLS.includes(bare) || READ_ONLY_EXTERNAL.test(name);
}

/** Старые служебные строки: только для очистки текста ответа, не для запуска хода. */
export const GOAL_MARK = { continue: "ЦЕЛЬ: ПРОДОЛЖАЮ", done: "ЦЕЛЬ: ДОСТИГНУТА", owner: "ЦЕЛЬ: НУЖЕН ВЛАДЕЛЕЦ" } as const;
export function goalStatus(text: string): "continue" | "done" | "owner" | null {
  const last = text.trim().split("\n").pop()?.trim().replace(/[*_«»."]/g, "") ?? "";
  for (const [key, mark] of Object.entries(GOAL_MARK)) if (last.toUpperCase() === mark) return key as "continue" | "done" | "owner";
  return null;
}
/** Убрать служебную строку из текста, который увидит владелец. */
export function stripGoalMark(text: string): string {
  return goalStatus(text) ? text.trim().split("\n").slice(0, -1).join("\n").trim() : text;
}
