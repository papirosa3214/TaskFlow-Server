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
import { createHash } from "node:crypto";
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
  return researchTurns.get(runId)?.used ?? turns.get(runId)?.used ?? 0;
}

export function resetTurnBudget(runId: string): void {
  turns.delete(runId);
  researchTurns.delete(runId);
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

// MAK-447/453: для нативного Исследователя окно работы — не потолок,
// независимо от того, вызван ли он другой ролью или работает в прямом чате.
// Продлеваем тот же ход только по новым успешным
// исследовательским действиям. Повторные запросы и ошибки не дают продления.
// Общий предохранитель затрат + две попытки сохранения отчёта, но не права.
/** Роль и режим устанавливает сервер до запуска нативного Pi-каталога.
 * Режимы План/Цель/Обсуждение и обычные роли сохраняют свои бюджеты. */
export function usesResearchTurnBudget(input:{role:string;mode?:string;budgetId?:string}):boolean {
  return Boolean(input.budgetId) && input.role === "researcher"
    && (input.mode === "work" || input.mode === "deep_research");
}
const RESEARCH_WINDOW = 20;
const RESEARCH_SAFETY_LIMIT = 120;
const RESEARCH_SAVE_RESERVE = 2;
const RESEARCH_PROGRESS_TOOLS = new Set([
  "web_search", "web_get", "read", "grep", "find", "ls", "bash",
  "taskflow_doc_read", "taskflow_docs", "taskflow_kb_search",
  "taskflow_rag_search", "taskflow_recall", "taskflow_doc_write",
  "taskflow_knowledge", "taskflow_tool_result", "youtube",
]);
type ResearchEntry = {
  used: number; limit: number; reserveUsed: number; progress: number;
  seen: Set<string>; pending: Set<Promise<void>>; refused: string | null;
};
const researchTurns = new Map<string, ResearchEntry>();

function researchEntry(runId: string): ResearchEntry {
  let state = researchTurns.get(runId);
  if (!state) {
    state = { used: 0, limit: RESEARCH_WINDOW, reserveUsed: 0, progress: 0,
      seen: new Set(), pending: new Set(), refused: null };
    researchTurns.set(runId, state);
  }
  return state;
}

/** Порядок свойств и технический request_id не превращают тот же запрос
 * в новое исследовательское действие. В памяти только дайджест аргументов. */
function researchFingerprint(tool: string, args: unknown): string {
  const stable = (value: any): any => Array.isArray(value) ? value.map(stable)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.keys(value).sort().filter(key => key !== "request_id")
        .map(key => [key, stable(value[key])]))
      : value;
  return createHash("sha256").update(JSON.stringify([tool,stable(args)])).digest("hex");
}

function finalDocumentWrite(name: string, args: any): boolean {
  return name === "taskflow_doc_write"
    || (name === "taskflow_knowledge" && args?.action === "doc_write");
}

function researchStopReason(state: ResearchEntry): string | null {
  if (state.limit >= RESEARCH_SAFETY_LIMIT) {
    return `Исследование приостановлено: достигнут защитный предел ${RESEARCH_SAFETY_LIMIT} вызовов.`;
  }
  if (state.progress < 2) {
    return `Исследование приостановлено: в последних ${RESEARCH_WINDOW} вызовах нет достаточного нового подтверждённого прогресса.`;
  }
  return null;
}

/** Даже один реальный отказ по бюджету означает неполное исследование,
 * независимо от того, успела ли роль написать итог до второго отказа. */
export function researchBudgetIncompleteReason(runId: string): string | null {
  return researchTurns.get(runId)?.refused ?? null;
}

async function executeResearchTool(
  runId: string, tool: {name:string;execute:(...args:any[])=>any}, args:any[],
): Promise<any> {
  const state = researchEntry(runId);
  // Pi может запустить несколько инструментов пакетом. Не решаем, что
  // прогресса нет, пока предыдущие действительно допущенные вызовы идут.
  while (state.used >= state.limit && state.pending.size) {
    await Promise.all([...state.pending]);
  }
  if (args[2]?.aborted) throw args[2].reason ?? new Error("Вызов отменён");
  let reserve = false;
  let extensionNotice: string | null = null;
  if (state.used >= state.limit) {
    const reason = researchStopReason(state);
    if (!reason) {
      state.limit += RESEARCH_WINDOW;
      state.progress = 0;
      extensionNotice = `Исследование продолжается: обнаружены новые успешные действия. Следующая контрольная точка — ${state.limit} вызовов. Не повторяй источники и сохрани полный материал, когда он готов.`;
    } else if (finalDocumentWrite(tool.name,args[1]) && state.reserveUsed < RESEARCH_SAVE_RESERVE) {
      state.reserveUsed++;
      reserve = true;
    } else {
      state.refused ??= reason;
      throw Object.assign(new Error(`Исследование: исчерпан бюджет ${state.limit} вызовов за ход. ${reason} Если есть материал, сохрани его как частичный через taskflow_doc_write и верни конкретный остаток работы. Не повторяй поиск.`),
        {code:"CHAT_RUN_BUDGET"});
    }
  }
  state.used++;
  const checkpoint = state.used === state.limit - 2;
  let settled!:()=>void;
  const pending = new Promise<void>(resolve => settled=resolve);
  state.pending.add(pending);
  try {
    const result = await insideTurn.run(runId,()=>tool.execute(...args));
    if (!reserve && result?.isError !== true && RESEARCH_PROGRESS_TOOLS.has(tool.name)) {
      try {
        const digest = researchFingerprint(tool.name,args[1]);
        if (!state.seen.has(digest)) {
          state.seen.add(digest);
          state.progress++;
        }
      } catch {
        // Некорректные данные не подтверждают прогресс, но нельзя превращать
        // уже исполненный инструмент в ошибку и провоцировать повтор записи.
      }
    }
    // Reserve synthesis time well before the absolute ceiling, rather than asking
    // for the first report after all available Bash calls have been exhausted.
    const saveNotice = !reserve && (state.used === 100 || state.used === 118)
      ? state.used === 118
        ? `Осталось ${RESEARCH_SAFETY_LIMIT-state.used} действий до защитного предела. Не ищи новые источники и не разбирай скрипты. Сформулируй выводы по сохранённым фактам, перечисли пробелы, сохрани отчёт через taskflow_doc_write сейчас. Если отчёт неполный, явно отметь это.`
        : `Использовано ${state.used} из ${RESEARCH_SAFETY_LIMIT} действий. Проверь, что источники и точные фрагменты уже сохранены, сформулируй рабочие выводы и сохрани частичный документ через taskflow_doc_write. Ищи только конкретные пробелы.`
      : null;
    const notice = [extensionNotice,saveNotice ?? (checkpoint
      ? "Приближается контрольная точка исследования. Если есть новые успешные действия, ход продолжится автоматически; если материал уже готов, сохрани полный документ сейчас." : null)].filter(Boolean).join("\n") || null;
    return notice ? appendTurnNotice(result,notice) : result;
  } finally {
    state.pending.delete(pending);
    settled();
  }
}

/** Обёртка инструмента Pi: считает каждый вызов хода, шлёт роли
 *  предупреждения на 50/80/95% и после потолка не даёт выполнить следующий.
 *  Вложенные вызовы (группа, batch, автоподключение) не считаются дважды:
 *  пока идёт обёрнутый вызов того же хода, внутренние обёртки пропускают счёт. */
export function withTurnBudget<T extends {name:string;execute:(...args:any[])=>any}>(
  tools:T[], runId:string|undefined, mode:ChatWorkMode, researchRun = false,
):T[] {
  const key = runId ?? "__no_budget__";
  return tools.map(tool => ({
    ...tool,
    execute: async (...args:any[]) => {
      if (insideTurn.getStore() === key) return tool.execute(...args);
      if (runId && researchRun) return executeResearchTool(runId,tool,args);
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
