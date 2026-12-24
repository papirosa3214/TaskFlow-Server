/**
 * Бюджет вызовов внутри одного хода чата — часть канона режимов
 * (server/src/runtime/chatWorkMode.ts, MODE_SPEC.turnBudget.maxToolCalls).
 *
 * Счётчик живёт по runId: ход — это один запуск роли. Режим «Работа» получает
 * потолок из настройки chat_work_max_tool_calls (владелец может поменять), у
 * остальных — значение из MODE_SPEC. Нет режима в MODE_SPEC — не ограничиваем
 * (контекстные режимы вроде task_chat).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { MODE_SPEC, type ChatWorkMode } from "./chatWorkMode.js";
import { getSetting } from "../lib/serverSettings.js";

type Entry = { mode: ChatWorkMode; used: number };
const turns = new Map<string, Entry>();
const insideTurn = new AsyncLocalStorage<string>();

function limitFor(mode: ChatWorkMode): number | null {
  if (mode === "work") {
    // Настройка может быть недоступна (нет базы, чистый тест) — тогда дефолт реестра.
    try {
      return Number(getSetting("chat_work_max_tool_calls")) || 20;
    } catch {
      return 20;
    }
  }
  return MODE_SPEC[mode]?.turnBudget.maxToolCalls ?? null;
}

/** Потолок вызовов за ход по режиму — то же число, что проверяет chargeTurnBudget. */
export function turnBudgetLimit(mode: ChatWorkMode): number | null {
  return limitFor(mode);
}

/** Учесть вызов; вернуть сообщение об исчерпании бюджета или null. */
export function chargeTurnBudget(runId: string | undefined, mode: ChatWorkMode): string | null {
  if (!runId) return null;
  const limit = limitFor(mode);
  const entry = turns.get(runId) ?? { mode, used: 0 };
  if (entry.mode !== mode) { entry.mode = mode; entry.used = 0; }
  entry.used += 1;
  turns.set(runId, entry);
  if (!limit) return null;
  // Ход — до потолка плюс один: последний вызов ещё проходит, следующий уже нет.
  if (entry.used > limit) {
    return `Режим «${MODE_SPEC[mode].title}»: исчерпан бюджет ${limit} вызовов за ход. Дай итог — что сделано, что осталось — и остановись.`;
  }
  return null;
}

/** Текст отказа по исчерпанному бюджету хода (его же видит роль в tool_result). */
export function isTurnBudgetExhaustedText(text: string): boolean {
  return /исчерпан бюджет \d+ вызовов за ход/.test(text);
}

/** Тот же отказ в результате tool-вызова Pi (content: [{type:"text",text}]). */
export function isTurnBudgetErrorResult(result: unknown): boolean {
  const parts = (result as { content?: unknown })?.content;
  const text = Array.isArray(parts)
    ? parts.map((part: any) => typeof part?.text === "string" ? part.text : "").join("\n")
    : String(result ?? "");
  return isTurnBudgetExhaustedText(text);
}

/** Сколько уже израсходовано — для журнала и подсказок. */
export function turnBudgetUsed(runId: string): number {
  return turns.get(runId)?.used ?? 0;
}

export function resetTurnBudget(runId: string): void {
  turns.delete(runId);
}

/** Предупреждение роли о расходе лимита — на 50%, 80%, 95% и 100%. */
export function turnBudgetNotice(runId: string | undefined, mode: ChatWorkMode): string | null {
  if (!runId) return null;
  const entry = turns.get(runId);
  if (!entry || entry.mode !== mode) return null;
  const limit = limitFor(mode);
  if (!limit) return null;
  const used = entry.used;
  if (used >= limit) {
    return `Лимит вызовов инструментов за ход достигнут: ${used} из ${limit}. Следующий вызов будет отклонён — дай итог и остановись.`;
  }
  const at = (pct: number) => Math.ceil((limit * pct) / 100);
  if (used === at(95) && at(95) > at(80)) {
    return `Израсходовано 95% лимита вызовов инструментов (${used} из ${limit}). Остался ${limit - used} вызов — готовь итог.`;
  }
  if (used === at(80) && at(80) > at(50)) {
    return `Израсходовано 80% лимита вызовов инструментов (${used} из ${limit}). Осталось ${limit - used}.`;
  }
  if (used === at(50) && at(50) < limit) {
    return `Израсходовано 50% лимита вызовов инструментов (${used} из ${limit}). Осталось ${limit - used}.`;
  }
  return null;
}

function appendTurnNotice(value: any, notice: string): any {
  if (value && typeof value === "object" && Array.isArray(value.content)) {
    return { ...value, content: [...value.content, { type: "text", text: "\n" + notice }] };
  }
  if (typeof value === "string") return value ? value + "\n\n" + notice : notice;
  return { content: [{ type: "text", text: notice }], details: value && typeof value === "object" ? value.details : undefined };
}

/** Обёртка инструмента Pi: считает каждый вызов хода, шлёт роли
 *  предупреждения на 50/80/95% и после потолка не даёт выполнить следующий.
 *  Вложенные вызовы (группа, batch, автоподключение) не считаются дважды:
 *  пока идёт обёрнутый вызов того же хода, внутренние обёртки пропускают счёт. */
export function withTurnBudget<T extends {name:string;execute:(...args:any[])=>any}>(
  tools:T[], runId:string|undefined, mode:ChatWorkMode,
):T[] {
  const key = runId ?? "__no_budget__";
  return tools.map(tool => ({
    ...tool,
    execute: async (...args:any[]) => {
      if (insideTurn.getStore() === key) return tool.execute(...args);
      const over = chargeTurnBudget(runId, mode);
      if (over) throw Object.assign(new Error(over), { code: "CHAT_RUN_BUDGET" });
      const notice = turnBudgetNotice(runId, mode);
      try {
        const result = await insideTurn.run(key, () => tool.execute(...args));
        return notice ? appendTurnNotice(result, notice) : result;
      } catch (error) {
        if (notice) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(message + "\n\n" + notice);
        }
        throw error;
      }
    },
  }));
}
