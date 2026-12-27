import { TOOL_INTENT_MARK } from "../runtime/toolIntent.js";
import {t3ActionLink} from "./chatV1/t3ActionLink.js";

// Проекции ответа для «окна» — телефон рисует, считает сервер.
//
// Задача владельца 29.10.2026: телефон должен быть чистым окошком, где
// показывается всё, и никаких операций на нём не проводится — вся
// переработка JSON делается на сервере.
//
// Откуда задача. Профиль iPhone (29.10.2026, 13 срабатываний за 11 дней,
// 50–100% CPU, всегда во фронте) и замер живых ответов того же дня:
//   • GET /api/tasks             — 2,9 МБ на 126 задач, из них 1,85 МБ —
//     подзадачи (716 штук, по 22 поля каждая);
//   • GET /api/roles             — 839 КБ на 11 ролей, из них 258 КБ —
//     системные промпты, 187 КБ — описания операций, 72 КБ — навыки;
//   • GET /api/threads/:id/messages — до 1,1 МБ на чат, из них 3,2 МБ (на
//     20 чатов) — выводы инструментов (`output`) и аргументы вызовов
//     (`args`), которые рисуются только в раскрытой шторке шага.
//
// Разбор 2,9 МБ в модель задачи на хосте — 127 мс против 7 мс у лёгкой
// проекции (замер в Tools/ на маке, 29.10.2026).
//
// Что такое проекция `list`: тот же ответ, из которого убрано то, что
// экрану списка не нужно. Правила простые:
//   • старый клиент проекцию не просит и получает полный ответ как раньше;
//   • новый клиент с новым сервером рисует список сразу;
//   • полные данные берутся по точечным адресам, когда они реально
//     понадобились: GET /api/tasks/:id, GET /api/roles/:role,
//     GET /api/threads/:id/messages/:messageId/steps/:stepId.
//
// Урок из записи в routes/tasks.ts (10.09.2026): в список нельзя класть под
// именем существующего поля его обрезанную версию — у типизированного
// клиента это не «меньше данных», а невалидный ответ. Поэтому убранные
// поля заменяются НОВЫМИ именами (`subtask_total`, `subtask_done`), а под
// прежними именами остаётся то же, что было.

/** Проекция ответа: полный (по умолчанию) или лёгкий для списка. */
export type Projection = "full" | "list";

/** Проекция из query-строки: `?projection=list`. Всё остальное — полный ответ. */
export function projectionOf(query: unknown): Projection {
  const raw = (query as { projection?: unknown } | undefined)?.projection;
  return raw === "list" ? "list" : "full";
}

/** Описание задачи для списка: одна строка вместо всего описания.
 *
 * Строка списка рисует описание одной строкой (`lineLimit(1)` в
 * `TFTaskRowContent`), а присылали её целиком — 210 КБ на 126 задач, из
 * которых видно было первые сорок символов. Здесь текст склеивается в одну
 * строку (как это делает клиент: переводы строк → пробелы) и обрезается.
 */
export function listDescription(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const joined = text.replace(/\s*\n+\s*/g, " ").trim();
  if (!joined) return null;
  const limit = 240;
  return joined.length <= limit ? joined : `${joined.slice(0, limit).trimEnd()}…`;
}

/**
 * Метаданные инструментальных шагов для истории чата: ID, название,
 * статус, доступные отметки времени и безопасная подпись действия.
 * Аргументы и вывод не передаются. Флаги has_args и has_output позволяют
 * запросить полные подробности только для выбранного шага.
 */
export function projectStepsForList(steps: unknown): unknown {
  if (!steps || typeof steps !== "object") return steps;
  const source = steps as { items?: unknown };
  if (!Array.isArray(source.items)) return steps;
  // MAK-311: снова можно открыть конкретный шаг из истории. Не возвращаем
  // тела или произвольные поля старого снимка (выводы весят мегабайты).
  const hasText = (value: unknown) => typeof value === "string" && value.trim().length > 0;
  const items = source.items.flatMap((item: any) => {
    if (item?.kind !== "step" || !hasText(item.id) || !hasText(item.tool)) return [];
    const t3_link=["taskflow_t3_delegate","taskflow_t3_delegation_status"].includes(item.tool)?t3ActionLink(item.t3_link):undefined;
    return [{
      kind: "step", id: item.id, tool: item.tool,
      ...(t3_link?{t3_link}:{}),
      ...(typeof item.detail === "string" && item.detail.startsWith(TOOL_INTENT_MARK)
        ? {detail: item.detail} : {}),
      ...(typeof item.status === "string" ? {status: item.status} : {}),
      ...(typeof item.started_at === "string" ? {started_at: item.started_at} : {}),
      ...(typeof item.ended_at === "string" ? {ended_at: item.ended_at} : {}),
      has_args: hasText(item.args),
      has_output: hasText(item.output),
    }];
  });
  const total = source.items.length;
  return { ...source, items, steps_total: total, has_steps: total > 0 };
}

/** Профиль роли для списка: без системного промпта, навыков и описаний
 * операций — их показывают только карточка роли и редактор инструкции.
 */
export function projectRoleForList(role: unknown): unknown {
  if (!role || typeof role !== "object") return role;
  const { prompt, skills, tools_detail, operations_detail, ...rest } = role as Record<string, unknown>;
  return {
    ...rest,
    prompt: undefined,
    skills: undefined,
    tools_detail: undefined,
    operations_detail: undefined,
    has_prompt: typeof prompt === "string" && prompt.length > 0,
    has_skills: Array.isArray(skills) && skills.length > 0,
  };
}
