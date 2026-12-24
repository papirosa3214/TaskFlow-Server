import { createHash } from "node:crypto";
import { getSetting } from "../lib/serverSettings.js";

export interface SecretaryToolResult {
  toolCallId: string;
  toolName: string;
  args: unknown;
  result: unknown;
  isError: boolean;
}

const MUTATING_TOOLS = new Set(["apply_patch", "edit", "notebook_edit", "write"]);
const READ_ONLY_COMMANDS = /^\s*(?:cat|find|git\s+(?:diff|log|show|status)|grep|head|ls|rg|sed|stat|tail|wc)\b/;
const ACCESS_ERROR = /(?:EACCES|EPERM|permission denied|access denied|operation not permitted|нет доступа|доступ запрещ[её]н|отказано в доступе)/i;
const MAX_GUIDANCE_PER_TURN = 3;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined && typeof item !== "function")
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)]),
    );
  }
  if (typeof value === "bigint") return { bigint: value.toString() };
  return value;
}

function digest(value: unknown): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(canonical(value)) ?? String(value);
  } catch {
    serialized = String(value);
  }
  return createHash("sha256").update(serialized).digest("hex").slice(0, 24);
}

function normalizedToolName(name: string): string {
  return name.trim().toLowerCase().split(".").at(-1) ?? "";
}

function checkTarget(toolName: string, args: unknown): string | null {
  if (!args || typeof args !== "object") return null;
  const record = args as Record<string, unknown>;
  for (const key of ["path", "file_path", "file", "filename"]) {
    if (typeof record[key] === "string") return digest(record[key]);
  }
  if (toolName === "bash" && typeof record.command === "string") {
    const path = record.command.match(/(?:^|\s)((?:\/|\.{0,2}\/)?[\w@%+.,/-]+\.[a-z0-9]{1,8})(?=\s|$)/i)?.[1];
    if (path) return digest(path.trim());
  }
  for (const key of ["id", "query", "pattern", "name"]) {
    if (typeof record[key] === "string") return digest(`${key}:${record[key]}`);
  }
  return null;
}

function isReadOnlyProbe(toolName: string, args: unknown): boolean {
  if (!toolName || toolName.startsWith("taskflow_")) return false;
  if (toolName === "bash") {
    const command = (args as { command?: unknown } | null)?.command;
    return typeof command === "string" && READ_ONLY_COMMANDS.test(command);
  }
  return ["read", "grep", "glob", "find", "ls"].includes(toolName);
}

function isAccessDenied(result: unknown, isError: boolean): boolean {
  if (!isError) return false;
  if (typeof result === "string") return ACCESS_ERROR.test(result);
  if (!result || typeof result !== "object") return false;
  const record = result as Record<string, unknown>;
  if (record.name === "EACCES" || record.name === "EPERM" || record.code === "EACCES" || record.code === "EPERM") return true;
  if (typeof record.error === "string" && ACCESS_ERROR.test(record.error)) return true;
  const content = Array.isArray(record.content) ? record.content : [];
  return content.some((item) => item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string"
    && ACCESS_ERROR.test((item as { text: string }).text));
}

export function shouldEnableSecretarySelfCheck(roleKey: string | null | undefined, policy: "chat" | "card"): boolean {
  try { if (!getSetting("hint_secretary_self_check_enabled")) return false; } catch { /* дефолт — включено */ }
  return roleKey === "secretary" && policy === "chat";
}

export class SecretarySelfCheckGuard {
  private previousSignature: string | null = null;
  private startArgs = new Map<string, unknown>();
  private parallelCallIds = new Set<string>();
  private probeTarget: string | null = null;
  private probeResult: string | null = null;
  private probeCount = 0;
  private accessFailures = 0;
  private lastFiredAt = -4;
  private steps = 0;
  private fired = 0;

  get firedCount(): number {
    return this.fired;
  }

  observe(event: SecretaryToolResult): string | null {
    if (!event.toolCallId || !event.toolName) return null;
    const toolName = normalizedToolName(event.toolName);
    const isMutation = MUTATING_TOOLS.has(toolName);
    const hasArgs = event.args !== null && event.args !== undefined;
    const signature = hasArgs ? digest({ toolName, args: event.args }) : null;
    const repeated = signature !== null && signature === this.previousSignature && !this.parallelCallIds.has(event.toolCallId);
    this.previousSignature = signature;

    this.steps += 1;
    if (isMutation) {
      this.resetProbe();
      this.accessFailures = 0;
      return null;
    }

    const resultDigest = digest(event.result);
    if (isReadOnlyProbe(toolName, event.args)) {
      const target = checkTarget(toolName, event.args);
      if (target !== null && target === this.probeTarget && resultDigest === this.probeResult) {
        this.probeCount += 1;
      } else {
        this.probeTarget = target;
        this.probeResult = resultDigest;
        this.probeCount = 1;
      }
    } else {
      this.resetProbe();
    }

    const accessFailures = isAccessDenied(event.result, event.isError) ? this.accessFailures + 1 : 0;
    this.accessFailures = accessFailures;
    const hook = accessFailures >= 2 ? "access"
      : repeated ? "repeat"
      : this.probeCount >= 3 ? "stalled"
      : null;
    if (!hook || this.fired >= MAX_GUIDANCE_PER_TURN || this.steps - this.lastFiredAt <= 3) return null;

    this.fired += 1;
    this.lastFiredAt = this.steps;
    this.resetProbe();
    this.accessFailures = 0;
    if (hook === "access") {
      return "[Самопроверка secretary] Два отказа доступа подряд. Это мягкое предупреждение, оно не блокирует вызов. Не повторяй тот же путь автоматически: назови другой источник, ограниченный итог или спроси владельца. Если продолжишь, кратко объясни, чем новый шаг отличается.";
    }
    if (hook === "stalled") {
      return "[Самопроверка secretary] Три проверки одной цели подряд: результат не изменился. Это мягкое предупреждение, оно не блокирует вызов. Смени гипотезу, выбери различающий шаг, задай вопрос владельцу или объясни, почему ещё одна проверка нужна.";
    }
    return "[Самопроверка secretary] Обнаружен точный повтор предыдущего вызова с теми же аргументами. Это мягкое предупреждение, оно не блокирует вызов. Используй уже полученный результат, смени шаг или кратко объясни, почему повтор необходим.";
  }

  /** SDK start carries one call; arguments are absent from tool_execution_end. */
  observeEvent(event: any): string | null {
    try {
      return this.observeSdkEvent(event);
    } catch (error) {
      // A soft observer must never interrupt tool execution or drop its result.
      this.startArgs.clear();
      this.parallelCallIds.clear();
      console.warn("[secretary-self-check] observer failed; tool execution continues:", error instanceof Error ? error.name : "unknown error");
      return null;
    }
  }

  private observeSdkEvent(event: any): string | null {
    if (event?.type === "message_end" && event.message?.role === "assistant") {
      this.noteParallelDispatch((event.message.content ?? []).filter((part: any) => part.type === "toolCall"));
    } else if (event?.type === "tool_execution_start" && event.toolCallId) {
      this.startArgs.set(event.toolCallId, event.args);
    } else if (event?.type === "tool_execution_end" && event.toolCallId) {
      const args = event.args ?? this.startArgs.get(event.toolCallId);
      this.startArgs.delete(event.toolCallId);
      return this.observe({ toolCallId: event.toolCallId, toolName: String(event.toolName ?? ""), args, result: event.result, isError: event.isError === true });
    } else if (event?.type === "agent_end") {
      this.startArgs.clear();
      this.parallelCallIds.clear();
    }
    return null;
  }

  noteParallelDispatch(toolCalls: readonly { id?: string }[] = []): void {
    this.parallelCallIds.clear();
    if (toolCalls.length < 2) return;
    for (const call of toolCalls) if (call.id) this.parallelCallIds.add(call.id);
  }

  private resetProbe(): void {
    this.probeTarget = null;
    this.probeResult = null;
    this.probeCount = 0;
  }
}
