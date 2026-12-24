/**
 * Подпись шага хода роли для строки действий в Telegram (владелец 15.11.2026:
 * «где вызовы инструментов?»).
 *
 * Раньше шаг брался только из `assistantMessageEvent.type === "toolcall_start"`,
 * а у этого события в потоке модели имени инструмента ещё нет — до `onStep`
 * доезжало `undefined`, и строка действий висела с «Работаю над ответом…».
 * Теперь имя берётся из `tool_execution_start`, где оно уже известно, и к нему
 * добавляется главный аргумент вызова — человеку видно, ЧТО роль делает:
 * «bash — npm test», «read_file — server/src/index.ts».
 */

/** Ключи аргументов, которые объясняют вызов лучше остальных. */
const DETAIL_KEYS = ["command", "cmd", "path", "file_path", "filePath", "pattern", "query", "url", "prompt", "text"];
const DETAIL_MAX = 60;

interface StepEvent {
  type?: unknown;
  toolName?: unknown;
  args?: unknown;
  assistantMessageEvent?: { type?: unknown; toolName?: unknown; args?: unknown } | null;
}

function firstLine(value: string): string {
  const line = value.split("\n").find((part) => part.trim().length > 0) ?? "";
  return line.replace(/\s+/g, " ").trim();
}

function stepDetail(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const record = args as Record<string, unknown>;
  for (const key of DETAIL_KEYS) {
    const value = record[key];
    if (typeof value !== "string") continue;
    const line = firstLine(value);
    if (!line) continue;
    return line.length > DETAIL_MAX ? `${line.slice(0, DETAIL_MAX)}…` : line;
  }
  return "";
}

/** `null` — событие не про шаг инструмента (или имени нет: пустышку не показываем). */
export function chatStepLabel(event: unknown): string | null {
  if (!event || typeof event !== "object") return null;
  const e = event as StepEvent;
  let name = "";
  let args: unknown;
  if (e.type === "tool_execution_start") {
    name = String(e.toolName ?? "");
    args = e.args;
  } else if (e.type === "message_update" && e.assistantMessageEvent?.type === "toolcall_start") {
    name = String(e.assistantMessageEvent.toolName ?? "");
    args = e.assistantMessageEvent.args;
  }
  const tool = name.trim();
  if (!tool) return null;
  const detail = stepDetail(args);
  return detail ? `${tool} — ${detail}` : tool;
}
