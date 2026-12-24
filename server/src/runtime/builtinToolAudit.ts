// Учёт встроенных инструментов Pi (bash, read, edit, write, grep, find, ls).
//
// Владелец 30.11.2026: «за сегодня 59 вызовов и всё?» — статистика в
// `role_tool_audit` была неполной: она видела только инструменты TaskFlow
// (`roleToolCatalog.ts` пишет аудит у себя), а самые частые вызовы роли —
// bash, правки и чтения файлов — шли мимо каталога и в журнал не попадали.
// По логам сессий за день выходило 1168 вызовов, из них 1032 bash: цифра
// «59» описывала примерно пятую часть работы.
//
// Поэтому обёртка ставится там же, где предел вывода (`withBuiltinResultCap`):
// на точке сборки инструментов в ходе. Учёт не меняет результат вызова — ни
// промиса, ни аргументов; сломанная запись гасится внутри `recordToolAudit`.
//
// Настоящий отказ встроенного инструмента (bash с ненулевым кодом возврата,
// исключение в edit) попадает в журнал с кодом BUILTIN_TOOL_FAILED. Этот код
// объявлен служебным (toolRefusalCodes.ts): он не вина роли в аргументах
// вызова, и сторож цикла не должен гасить живой ход из-за трёх упавших
// команд подряд — иначе лечение статистики сломало бы остановку по кругам.
import {ASSISTANT_SCRIPT, scriptOperation} from "./assistantScriptBrief.js";
import { recordToolAudit } from "./toolAuditStore.js";
import { BUILTIN_TOOL_FAILED } from "./toolRefusalCodes.js";

type AnyTool = {
  name: string;
  execute?: (...args: any[]) => any;
};

/** Где и чей вызов: те же поля, что у предела вывода. */
export type BuiltinAuditContext = {
  role: string;
  /** Модель хода, если известна: «провайдер/модель» и просто имя. */
  model?: string | null;
  mode?: string | null;
  runId?: string | null;
  taskId?: string | null;
  subtaskId?: string | null;
  chatId?: string | null;
  /** Ключ сессии Pi — привязка к живому ходу, если runId не передан. */
  sessionId?: string | null;
};

const wrapped = new WeakSet<object>();

/** Человеческое имя операции: в журнале видно «bash», а не «run». */
function operationOf(name: string): string {
  return name;
}

/**
 * Записать один вызов встроенного инструмента. Отдельно, чтобы обёртка
 * оставалась короткой и одинаковой для синхронного и асинхронного исхода.
 */
function auditCall(
  context: BuiltinAuditContext,
  tool: string,
  outcome: "ok" | "error",
  startedAt: number,
  errorMessage?: string | null,
  args?: unknown,
): void {
  try {
    recordToolAudit({
      role: context.role,
      model: context.model ?? null,
      mode: context.mode ?? null,
      runId: context.runId ?? context.sessionId ?? null,
      taskId: context.taskId ?? null,
      subtaskId: context.subtaskId ?? null,
      chatId: context.chatId ?? null,
      action: "invoke",
      tool,
      operation: tool===ASSISTANT_SCRIPT ? scriptOperation(args) ?? tool : operationOf(tool),
      outcome,
      // Отказ встроенного инструмента виден, но в цикл не идёт: код служебный.
      errorCode: outcome === "error" ? BUILTIN_TOOL_FAILED : null,
      errorMessage: outcome === "error" ? (errorMessage ?? (tool===ASSISTANT_SCRIPT ? "Скрипт не выполнен" : "вызов завершился отказом")).slice(0, 400) : null,
      durationMs: Date.now() - startedAt,
    });
  } catch {
    // Учёт не должен ронять вызов: журнал сервера, не ход роли.
  }
}

/** Текст отказа из результата инструмента: Pi кладёт причину в контент. */
function failureText(value: unknown): string | null {
  const content = (value as { content?: unknown } | null)?.content;
  if (!Array.isArray(content)) return null;
  const text = content
    .filter((part: any) => part && part.type === "text" && typeof part.text === "string")
    .map((part: any) => String(part.text))
    .join("\n")
    .trim();
  return text || null;
}

/**
 * Инструменты с учётом вызовов. Форма события — как у каталога ролей:
 * `action: "invoke"`, исход `ok`/`error`, длительность в миллисекундах.
 */
export function withBuiltinToolAudit<T extends AnyTool>(tools: T[], context: BuiltinAuditContext): T[] {
  return tools.map((tool) => {
    if (wrapped.has(tool) || typeof tool.execute !== "function") return tool;
    if (!context.role) return tool;
    const execute = tool.execute!;
    const name = String(tool.name);
    const next: T = {
      ...tool,
      execute: (id: string, args: any, ...rest: any[]) => {
        const startedAt = Date.now();
        let produced: any;
        try {
          produced = execute.call(tool, id, args, ...rest);
        } catch (error) {
          auditCall(context, name, "error", startedAt, error instanceof Error ? error.message : String(error), args);
          throw error;
        }
        if (produced && typeof produced.then === "function") {
          return produced.then(
            (value: any) => {
              const failed = (value as { isError?: boolean } | null)?.isError === true;
              auditCall(
                context,
                name,
                failed ? "error" : "ok",
                startedAt,
                failed ? failureText(value) : null,
                args,
              );
              return value;
            },
            (error: unknown) => {
              auditCall(context, name, "error", startedAt, error instanceof Error ? error.message : String(error), args);
              throw error;
            },
          );
        }
        const failed = (produced as { isError?: boolean } | null)?.isError === true;
        auditCall(context, name, failed ? "error" : "ok", startedAt, failed ? failureText(produced) : null, args);
        return produced;
      },
    };
    wrapped.add(next);
    return next;
  });
}
