// Стартовый контекст роли: потолок 16 000 токенов и замер того, что реально
// уходит модели на первом запросе хода (решение владельца 19.11.2026).
//
// Считается ровно то, что роль получает в стартовом запросе:
//   • системная инструкция (правила роли, служебные блоки);
//   • первое задание хода (карточка или сообщение чата);
//   • JSON-схемы активных инструментов — их оплачивает каждый запрос сессии.
// Оценка консервативная: кириллица в среднем 3 символа на токен, остальное 4.
// Точный токенайзер в проекте не используется, а занижать потолок нельзя:
// русский текст при грубой оценке «символы/4» идёт на 30% дешевле реального.
import db from "../db.js";
import { clockLine } from "../lib/clockLine.js";
import { oneShotReviewInstruction } from "../lib/integrationResponsibility.js";
import { roleContextText } from "./roleContextSources.js";
import { chatExecutionMode } from "./chatExecutionMode.js";
import { chatSystemPrompt } from "./instructionResources.js";
import { buildRoleToolCatalog } from "./roleToolCatalog.js";
import { rolePromptText, roleTitle } from "../roleRouting.js";
import { cardDataFor, renderCardContext } from "./cardContext.js";
import { estimateTokens } from "./tokenEstimate.js";

/** Жёсткий потолок стартового контекста хода — карточки и чата (владелец 19.11.2026). */
export const STARTER_CONTEXT_TOKEN_LIMIT = 16_000;
/** Цель для чатового старта Помощника (владелец 19.11.2026): 16 334 токена
 *  при потолке 16 000 — лишнее убрано, целимся в 15 000 с запасом. */
export const CHAT_STARTER_TOKEN_TARGET = 15_000;
/** Что ещё не потолок, но повод ругаться: остаток на переписку и документы. */
export const STARTER_CONTEXT_TOKEN_WARN = 13_000;

export type StarterPart = { name: string; text: string };
export type StarterContext = {
  kind: "card" | "chat";
  role: string;
  parts: StarterPart[];
  chars: number;
  tokens: number;
  /** Запас до потолка: отрицательный — потолок уже пробит. */
  headroom: number;
  over: boolean;
};

/** Консервативная оценка токенов — одна на весь сервер, см. tokenEstimate.ts. */
export { estimateTokens };

export function measureStarterContext(kind: StarterContext["kind"], role: string, parts: StarterPart[]): StarterContext {
  const filled = parts.filter((part) => part.text.trim().length > 0);
  const chars = filled.reduce((sum, part) => sum + part.text.length, 0);
  const tokens = filled.reduce((sum, part) => sum + estimateTokens(part.text), 0);
  return { kind, role, parts: filled, chars, tokens, headroom: STARTER_CONTEXT_TOKEN_LIMIT - tokens, over: tokens > STARTER_CONTEXT_TOKEN_LIMIT };
}

/** Схемы активных инструментов в том виде, в каком они уходят провайдеру. */
export function schemasPart(activeNames: string[], tools: Array<{ name: string; description?: string; parameters?: unknown }>): StarterPart {
  const active = new Set(activeNames);
  const text = JSON.stringify(
    tools.filter((tool) => active.has(tool.name)).map((tool) => ({ name: tool.name, description: tool.description ?? "", parameters: tool.parameters ?? {} })),
  );
  return { name: "tools", text };
}

/** Расчёт карточного старта и запасной путь внешнего рантайма. */
export function cardSystemText(role: string, _input: { taskId: string; subtaskId?: string | null; mode?: string }): string {
  return [roleContextText(role), clockLine()].filter((part) => part && part.trim()).join("\n\n");
}

/** Карточка как первое задание: ровно карточка, без чужих источников. */
export function cardTaskText(taskId: string, role: string, subtaskId?: string | null, options: { cwd?: string | null } = {}): string {
  const data = cardDataFor(taskId, role, subtaskId, options);
  return data ? renderCardContext(data) : "";
}

/** Стартовый контекст карточного хода: инструкции + карточка + схемы инструментов. */
export async function cardStarterContext(input: {
  role: string;
  taskId: string;
  subtaskId?: string | null;
  mode?: string;
  model?: string | null;
  cwd?: string | null;
  taskText?: string;
  extraPrompt?: string;
}): Promise<StarterContext> {
  const mode = input.mode ?? "work";
  const catalog = buildRoleToolCatalog({ role: input.role, model: input.model ?? null, mode, runId: "starter-measure", taskId: input.taskId, subtaskId: input.subtaskId ?? undefined });
  return measureStarterContext("card", input.role, [
    { name: "instructions", text: cardSystemText(input.role, { taskId: input.taskId, subtaskId: input.subtaskId, mode }) },
    { name: "card", text: input.taskText ?? cardTaskText(input.taskId, input.role, input.subtaskId, { cwd: input.cwd }) },
    ...(input.extraPrompt ? [{ name: "assignment", text: input.extraPrompt }] : []),
    schemasPart(catalog.activeNames, catalog.customTools),
  ]);
}

/** Стартовый контекст чатового хода: системная инструкция + сообщение + схемы. */
export async function chatStarterContext(input: {
  role: string;
  chatId: string;
  messageId?: string | null;
  cwd: string;
  model?: string | null;
  message?: string;
}): Promise<StarterContext> {
  const systemText = await chatSystemPrompt(input.role, "work", input.cwd, input.chatId);
  const catalog = buildRoleToolCatalog({ role: input.role, model: input.model ?? null, mode: "chat", runId: "starter-measure", chatId: input.chatId, messageId: input.messageId ?? undefined });
  return measureStarterContext("chat", input.role, [
    { name: "instructions", text: systemText },
    ...(input.message ? [{ name: "message", text: input.message }] : []),
    schemasPart(catalog.activeNames, catalog.customTools),
  ]);
}
