// Фраза действия от самой роли (владелец 20.11.2026: «как Claude Code — чёткое
// описание, что делает; по-русски, не два слова, а словосочетание по смыслу,
// куда роль двигается»).
//
// К каждому инструменту роли добавляется необязательное поле `intent`: одна
// живая фраза по-русски — что роль делает и зачем. Исполнению инструмента поле
// не передаётся (у части операций есть свои `description`/`title`, поэтому
// имя — отдельное). Живой ход показывает фразу вместо подписи из двух слов.
// Нет фразы — подпись как раньше, ничего не ломается.
import { AsyncLocalStorage } from "node:async_hooks";
import { Type } from "typebox";

export const TOOL_INTENT_FIELD = "intent";

/** Невидимый разделитель в начале подписи шага: так клиент отличает фразу роли
 *  от пути и команды (их рисует моноширинным). Старые сохранённые шаги без
 *  разделителя рисуются как раньше. */
export const TOOL_INTENT_MARK = "⁣";

const INTENT_MAX = 160;

const INTENT_SCHEMA = Type.Optional(
  Type.String({
    description:
      "Одна живая фраза по-русски: что ты делаешь этим вызовом и зачем (например: «Проверяю, почему вызовы ролей падают с 403»). Не имя инструмента и не пересказ аргументов.",
  }),
);

type AnyTool = {
  name: string;
  parameters?: any;
  execute?: (...args: any[]) => any;
  [key: string]: unknown;
};

const wrapped = new WeakSet<object>();
const currentIntent = new AsyncLocalStorage<string | null>();

/** Живая фраза действия текущего вызова инструмента (для фоновых задач). */
export function currentToolIntent(): string | null {
  return currentIntent.getStore() ?? null;
}

/** Инструмент с полем `intent` в схеме; перед исполнением поле снимается.
 *  Предел вывода сюда больше не входит (MAK-157): он ставится в сборке
 *  каталога, где известна роль и сессия — runtime/toolResultCap.ts. */
export function withToolIntent<T extends AnyTool>(tool: T): T {
  if (wrapped.has(tool) || typeof tool.execute !== "function") return tool;
  const schema = tool.parameters;
  if (!schema || typeof schema !== "object" || schema.type !== "object" || !schema.properties) return tool;
  if (TOOL_INTENT_FIELD in schema.properties) return tool;
  const execute = tool.execute;
  const next = {
    ...tool,
    parameters: { ...schema, properties: { ...schema.properties, [TOOL_INTENT_FIELD]: INTENT_SCHEMA } },
    execute: (id: string, args: any, ...rest: any[]) => {
      if (args && typeof args === "object" && TOOL_INTENT_FIELD in args) {
        const { [TOOL_INTENT_FIELD]: intent, ...clean } = args;
        const text = typeof intent === "string" ? intent.replace(/\s+/g, " ").trim().slice(0, INTENT_MAX) : null;
        return currentIntent.run(text || null, () => execute.call(tool, id, clean, ...rest));
      }
      return currentIntent.run(null, () => execute.call(tool, id, args, ...rest));
    },
  } as T;
  wrapped.add(next);
  return next;
}

/** Фраза роли из аргументов вызова; пусто — её нет. */
export function toolIntent(args: unknown): string | null {
  if (!args || typeof args !== "object") return null;
  const value = (args as Record<string, unknown>)[TOOL_INTENT_FIELD];
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length > INTENT_MAX ? text.slice(0, INTENT_MAX - 1) + "…" : text;
}
