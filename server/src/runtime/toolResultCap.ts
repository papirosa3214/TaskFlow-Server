// Предел одного вывода инструмента — на уровне каталога роли (MAK-157).
//
// Раньше предел висел в обёртке `intent` (runtime/toolIntent.ts). Это было
// неправильно по двум причинам: обёртка не знает, чья это сессия (значит
// артефакт нельзя привязать к владельцу), и модуль-презентация стал ходить в
// реестр настроек и в базу. Ревью 30.11.2026 назвало это прямо.
//
// Теперь предел ставится там, где роль известна, — в сборке каталога
// (runtime/roleToolCatalog.ts), и получает область видимости артефакта.
import { getSetting } from "../lib/serverSettings.js";
import {
  TOOL_RESULT_MAX_CHARS,
  capToolResult,
  describeToolCall,
  readArtifact,
  searchArtifact,
  type ArtifactPart,
  type ArtifactScope,
  type ArtifactMatch,
} from "./toolResultArtifact.js";

/**
 * Инструменты, чей результат нельзя резать (MAK-158).
 *
 * Ревизия 30.11.2026: под предел попадали и те выдачи, где обрезка ломает
 * смысл, а не экономит контекст.
 *   • taskflow_tools — JSON со схемами: обрезанный JSON роль не разберёт и
 *     подключённые операции станут недоступны;
 *   • taskflow_skills / taskflow_use_skill — полный текст SKILL.md: половина
 *     инструкции выполняется частично и без сигнала об этом.
 * Батч сюда НЕ входит: его лечим структурно — режем каждый пункт отдельно,
 * иначе из десяти операций выживают первая и последняя.
 */
export const EXACT_RESULT_TOOLS: ReadonlyMap<string, string> = new Map([
  ["taskflow_tools", "JSON со схемами операций: обрезанный JSON не разбирается"],
  ["taskflow_skills", "полный текст навыка: половина инструкции выполняется частично"],
  ["taskflow_use_skill", "полный текст навыка: половина инструкции выполняется частично"],
]);

/** Имя читающего инструмента. Живёт здесь, чтобы предел мог исключить его
 *  из собственного действия: чтение куска само не должно превращаться в
 *  новый артефакт и снова обещать «читать нельзя». */
export const TOOL_RESULT_TOOL_NAME = "taskflow_tool_result";

/** Только для тестов: подменить настройку без БД и реестра. */
let capForTests: { enabled: boolean; maxChars: number } | null = null;
export function __setToolResultCapForTests(value: { enabled: boolean; maxChars: number } | null): void {
  capForTests = value;
}

/** Настройки предела. Сбой чтения = выключено: вызов инструмента не ломаем. */
export function toolResultCapSettings(): { enabled: boolean; maxChars: number } {
  if (capForTests) return capForTests;
  try {
    return {
      enabled: Boolean(getSetting("tool_result_cap_enabled")),
      maxChars: Number(getSetting("tool_result_max_chars")) || TOOL_RESULT_MAX_CHARS,
    };
  } catch {
    return { enabled: false, maxChars: TOOL_RESULT_MAX_CHARS };
  }
}

type AnyTool = {
  name: string;
  execute?: (...args: any[]) => any;
  [key: string]: unknown;
};

const wrapped = new WeakSet<object>();

/**
 * Инструмент с пределом вывода. Флаг выключен — возвращается тот же объект:
 * ни нового промиса, ни изменения результата.
 */
export function withToolResultCap<T extends AnyTool>(tool: T, scope?: ArtifactScope): T {
  if (wrapped.has(tool) || typeof tool.execute !== "function") return tool;
  // Чтение артефакта не режем: иначе роль получит сводку вместо запрошенного
  // куска и попадёт в цикл «прочитай — нельзя — прочитай».
  if (String(tool.name) === TOOL_RESULT_TOOL_NAME) return tool;
  // Точные выдачи не режем вовсе: цена ошибки — неверное действие роли.
  if (EXACT_RESULT_TOOLS.has(String(tool.name))) return tool;
  const settings = toolResultCapSettings();
  if (!settings.enabled) return tool;
  const execute = tool.execute;
  const next = {
    ...tool,
    execute: (id: string, args: any, ...rest: any[]) => {
      const cap = toolResultCapSettings();
      if (!cap.enabled) return execute.call(tool, id, args, ...rest);
      let label: { tool: string; operation?: string };
      try {
        label = describeToolCall(String(tool.name), args);
      } catch {
        label = { tool: String(tool.name) };
      }
      const finish = (value: any) => capToolResult(value, { maxChars: cap.maxChars, ...label, scope });
      try {
        const produced = execute.call(tool, id, args, ...rest);
        return produced && typeof produced.then === "function" ? produced.then(finish) : finish(produced);
      } catch (error) {
        // Предел не должен валить отработавший инструмент: отдаём как есть.
        throw error;
      }
    },
  } as T;
  wrapped.add(next);
  return next;
}

/**
 * Предел для встроенных инструментов Pi (bash, read, edit, write, grep,
 * файловые операции). Они идут мимо каталога ролей, поэтому обёртка нужна на
 * точке вызова — иначе самый частый источник огромных выводов остаётся
 * неограниченным (ревью 30.11.2026, blocker B1).
 */
export function withBuiltinResultCap<T extends { name: string; execute?: (...args: any[]) => any }>(
  tools: T[],
  scope?: ArtifactScope,
): T[] {
  return tools.map((tool) => withToolResultCap(tool as any, scope) as T);
}

export type ToolResultRead =
  | { kind: "part"; part: ArtifactPart }
  | { kind: "matches"; chars: number; matches: ArtifactMatch[] }
  | { kind: "error"; error: string };

/**
 * Чтение артефакта для роли: диапазон по смещению или поиск по строке.
 * Область видимости обязательна — чужой артефакт не читается.
 */
export function readToolResultFor(input: {
  id: string;
  scope: ArtifactScope;
  offset?: number;
  limit?: number;
  query?: string;
}): ToolResultRead {
  try {
    if (input.query) {
      const found = searchArtifact({ id: input.id, query: input.query, scope: input.scope });
      return { kind: "matches", chars: found.chars, matches: found.matches };
    }
    const part = readArtifact({ id: input.id, offset: input.offset, limit: input.limit, scope: input.scope });
    return { kind: "part", part };
  } catch (error) {
    return { kind: "error", error: error instanceof Error ? error.message : String(error) };
  }
}
