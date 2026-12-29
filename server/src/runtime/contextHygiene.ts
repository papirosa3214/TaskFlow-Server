// Чистка контекста роли перед отправкой модели (владелец 19.11.2026).
//
// В модель уходит не вся история сессии, а её рабочая часть:
//   1. старые выводы инструментов — голова и хвост до 3000 символов;
//      без полного удаления результата, чтобы не было повторных чтений;
//   2. старые размышления — блок thinking целиком вместе с подписью
//      (укороченный текст с прежней подписью провайдер не примет);
//   3. аргументы старых вызовов длиннее 400 символов — голова и хвост.
//
// Ходы считаются только по настоящим сообщениям владельца и триггера. Steer
// (служебные подсказки сторожей, уточнения на ходу) тоже пишется в сессию
// сообщением user, но ходом не является: иначе один вопрос с двадцатью кругами
// инструментов не чистился бы вовсе, а steer сдвигал бы границу внутрь хода и
// ломал кэш провайдера между итерациями. Steer помечается невидимой меткой
// STEER_MARK в тексте (SDK не даёт своих метаданных для steer-сообщения).
//
// Последние три хода роли остаются нетронутыми как есть, а граница чистки
// двигается ступенями по три хода: начало запроса стабильно между соседними
// итерациями, кэш провайдера не ломается. Внутри длинного хода (двадцать
// кругов инструментов) старые выводы тоже урезаются: целиком остаются
// последние результаты инструментов, и это окно тоже ступенчатое — оно
// сдвигается на шесть выводов сразу, а не на каждом круге (ревью 19.11.2026).
//
// Чистка идёт только в
// запросе (хук transformContext), файл сессии не меняется — владелец видит
// полную историю.
//
// Пары «вызов ↔ результат» не разрываются: результат остаётся сообщением,
// меняется только его содержимое, вызовы и их id сохраняются.

import {applyRoleFilePrompt, type RoleFilePrompt} from "./roleFilePrompt.js";
import {projectFormatRetry, type ActiveFormatRetry} from "./roleFormatRetry.js";
import {projectCoveredEssence, projectHistoryToolBudget, type CoveredEssenceTurn, type HistoryToolBudget} from "./essenceProjection.js";

/** Сколько последних ходов роли не трогаем. */
export const HYGIENE_KEEP_TURNS = 3;

/** Сколько символов старого вывода сохраняем как начало и конец. */
export const TOOL_RESULT_RETAIN_CHARS = 3000;

/** Шаг границы: она пересчитывается раз в три хода, а не каждый ход. */
export const HYGIENE_TURN_STEP = 3;

/** Сколько последних выводов инструментов остаются целыми даже внутри хода. */
export const HYGIENE_KEEP_TOOL_RESULTS = 6;

/** Шаг окна целых выводов: оно сдвигается сразу на столько выводов. */
export const HYGIENE_TOOL_RESULT_STEP = 6;

/**
 * С какого порядкового номера выводы остаются целыми. Окно ступенчатое, а не
 * скользящее: скользящее окно «последние шесть» сдвигалось на каждом круге
 * инструментов, и вывод, уже ушедший в модель целиком, на следующей итерации
 * превращался в пометку — начало запроса менялось, кэш провайдера ломался
 * (ревью 19.11.2026). Ступень считаем от числа выводов в свежей части: пока
 * сверх окна не набралось HYGIENE_TOOL_RESULT_STEP новых результатов, набор
 * целых выводов не меняется. Зависит только от истории, не от времени.
 */
export function wholeToolResultsStart(total: number): number {
  if (total <= HYGIENE_KEEP_TOOL_RESULTS) return 0;
  return (
    Math.floor((total - HYGIENE_KEEP_TOOL_RESULTS) / HYGIENE_TOOL_RESULT_STEP) *
    HYGIENE_TOOL_RESULT_STEP
  );
}

/** С какого размера аргументы старых вызовов считаются тяжёлыми. */
export const TOOL_ARGS_LIMIT = 400;

/**
 * Невидимая метка steer-сообщения (`\u2063`, разделитель). Текст модели не
 * меняет, зато по ней видно: это не ход владельца, а вставка на ходу.
 */
export const STEER_MARK = "\u2063";

/** Провайдеры, у которых размышление идёт парой с вызовом инструмента. */
const PAIRED_REASONING_PROVIDERS = new Set([
  "openai-responses",
  "openai_responses",
  "openai-responses-api",
  "google",
  "google-gemini",
  "google-generative-ai",
  "gemini",
]);

export interface HygieneOptions {
  keepTurns?: number;
  toolArgsLimit?: number;
  /** Провайдер модели: у openai-responses/google reasoning идёт парой с вызовом. */
  provider?: string;
  coveredEssence?: readonly CoveredEssenceTurn[];
  historyToolBudget?: HistoryToolBudget;
  roleFiles?: {prompt:RoleFilePrompt;turnData:()=>string};
  activeFormatRetry?: () => ActiveFormatRetry | undefined;
  retiredChatSuffixProjection?: (messages:any[])=>any[];
}

export interface HygieneStats {
  charsBefore: number;
  charsAfter: number;
  toolResultsTrimmed: number;
  thinkingRemoved: number;
  toolArgsTrimmed: number;
}

const textOf = (content: any): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block: any) => block?.type === "text" && typeof block.text === "string")
    .map((block: any) => block.text)
    .join("\n");
};

/** Пометить текст как steer (идемпотентно). */
export function markSteerText(text: any): any {
  if (typeof text !== "string" || !text) return text;
  return text.endsWith(STEER_MARK) ? text : `${text}${STEER_MARK}`;
}

/** Это steer-сообщение, а не настоящий ход владельца/триггера? */
export function isSteerText(text: string): boolean {
  return typeof text === "string" && text.endsWith(STEER_MARK);
}

export function isSteerMessage(message: any): boolean {
  return message?.role === "user" && isSteerText(textOf(message.content));
}

/** Суммарный объём содержимого сообщений — как его считает компакция. */
export function contextChars(messages: any[] | undefined): number {
  let chars = 0;
  for (const message of messages ?? []) {
    const content = message?.content;
    if (typeof content === "string") chars += content.length;
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block?.text === "string") chars += block.text.length;
        else if (typeof block?.thinking === "string") chars += block.thinking.length;
        else if (block?.type === "toolCall") chars += jsonLength(block.arguments);
      }
    }
  }
  return chars;
}

function jsonLength(value: any): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

/**
 * Граница «свежей» части: с какого индекса сообщения не трогаем. Ходы считаем
 * только по настоящим сообщениям владельца — steer пропускаем. Меньше ходов,
 * чем `keep`, — граница 0, история целиком остаётся как есть.
 *
 * Граница двигается ступенями по HYGIENE_TURN_STEP ходов: пока не набралось
 * ещё три хода сверх `keep`, она стоит на месте, и начало запроса между
 * соседними итерациями одинаково.
 */
export function hygieneBoundary(messages: any[], keep: number = HYGIENE_KEEP_TURNS): number {
  const turnStarts: number[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message?.role !== "user" || isSteerMessage(message)) continue;
    turnStarts.push(index);
  }
  const older = turnStarts.length - keep;
  if (older <= 0) return 0;
  const stepped = Math.floor(older / HYGIENE_TURN_STEP) * HYGIENE_TURN_STEP;
  if (stepped <= 0) return 0;
  return turnStarts[stepped] ?? 0;
}

/** План чистки: граница, какие результаты инструментов остаются целыми. */
export interface HygienePlan {
  boundary: number;
  toolArgsLimit: number;
  provider: string;
  /** Индексы последних HYGIENE_KEEP_TOOL_RESULTS результатов — целые. */
  recentToolResults: Set<number>;
}

export function hygienePlan(messages: any[] | undefined, options: HygieneOptions = {}): HygienePlan {
  const list = messages ?? [];
  const boundary = hygieneBoundary(list, options.keepTurns ?? HYGIENE_KEEP_TURNS);
  const resultIndices: number[] = [];
  for (let index = boundary; index < list.length; index += 1) {
    if (list[index]?.role === "toolResult") resultIndices.push(index);
  }
  // Ступенчатое окно: пересчитывается только когда накопилась полная ступень
  // новых результатов сверх окна (ревью 19.11.2026).
  const start = wholeToolResultsStart(resultIndices.length);
  return {
    boundary,
    toolArgsLimit: options.toolArgsLimit ?? TOOL_ARGS_LIMIT,
    provider: String(options.provider ?? "").toLowerCase(),
    recentToolResults: new Set(resultIndices.slice(start)),
  };
}

/** Сокращённый старый вывод: сохраняем начало, конец и размер потери. */
export function toolResultNote(toolName: string, chars: number): string {
  const label = toolName || "инструмента";
  if (chars <= TOOL_RESULT_RETAIN_CHARS) return `[вывод ${label}: ${chars} символов]`;
  return `[вывод ${label}: ${chars} символов; сохранены начало и конец, до ${TOOL_RESULT_RETAIN_CHARS} символов]`;
}

/** Обрезка одной строки: голова, пометка, хвост. */
function capString(value: string, per: number): string {
  if (value.length <= per) return value;
  const removed = value.length - per;
  const marker = `…[сокращён: ${removed} симв.]…`;
  const room = Math.max(2, per - marker.length);
  const head = Math.ceil(room * 0.6);
  const tail = Math.max(0, room - head);
  return `${value.slice(0, head)}${marker}${tail > 0 ? value.slice(value.length - tail) : ""}`;
}

function capStrings(value: any, per: number, depth = 0): any {
  if (typeof value === "string") return capString(value, per);
  if (Array.isArray(value)) return depth > 6 ? value : value.map((item) => capStrings(item, per, depth + 1));
  if (value && typeof value === "object") {
    if (depth > 6) return value;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = capStrings(item, per, depth + 1);
    return out;
  }
  return value;
}

/**
 * Аргументы вызова длиннее `limit` — голова и хвост. JSON остаётся объектом:
 * схема инструмента не ломается, длинные строки внутри ужимаются.
 */
export function capToolArguments(args: any, limit: number = TOOL_ARGS_LIMIT): any {
  if (!args || typeof args !== "object") return args;
  if (jsonLength(args) <= limit) return args;
  let capped = args;
  for (const per of [200, 80, 40]) {
    capped = capStrings(args, per);
    if (jsonLength(capped) <= limit) return capped;
  }
  return capped;
}

function trimToolResult(message: any, stats?: HygieneStats): any {
  const chars = textOf(message.content).length || contextChars([message]);
  if (chars <= 0) return message;
  if (stats) stats.toolResultsTrimmed += 1;
  const content = Array.isArray(message.content)
    ? message.content
    : [{ type: "text", text: String(message.content ?? "") }];
  const contextText = content
    .map((block: any) => {
      if (typeof block?.text === "string") return block.text;
      if (typeof block?.data === "string") return `[${block.type ?? "binary"}: ${block.mimeType ?? "без MIME"}]`;
      return `[${block?.type ?? "блок"}]`;
    })
    .join("\n");
  const preview = capString(chars <= TOOL_RESULT_RETAIN_CHARS ? textOf(message.content) : contextText, TOOL_RESULT_RETAIN_CHARS);
  return {
    ...message,
    content: [{ type: "text", text: `${preview}\n${toolResultNote(String(message.toolName ?? ""), chars)}` }],
  };
}

/** Подпись размышления приходит то как `signature`, то как `thinkingSignature`. */
function thinkingSignatureOf(block: any): string | undefined {
  return block?.thinkingSignature ?? block?.signature;
}

/**
 * Почистить одно сообщение по плану. Возвращает исходный объект, если менять
 * нечего, новый — если содержимое урезано, `null` — если сообщение целиком
 * ушло (одни размышления). Индекс — позиция в исходном списке.
 */
export function cleanMessage(
  message: any,
  index: number,
  plan: HygienePlan,
  stats?: HygieneStats,
): any | null {
  if (!message || typeof message !== "object") return message;
  const older = index < plan.boundary;
  if (!older) {
    // Внутри свежей части трогаем только старые выводы инструментов: последние
    // шесть остаются целыми, остальные превращаются в пометку.
    if (message.role !== "toolResult" || plan.recentToolResults.has(index)) return message;
    return trimToolResult(message, stats);
  }
  if (message.role === "toolResult") return trimToolResult(message, stats);
  if (message.role !== "assistant" || !Array.isArray(message.content)) return message;

  const hasToolCall = message.content.some((block: any) => block?.type === "toolCall");
  const pairedReasoning =
    hasToolCall &&
    PAIRED_REASONING_PROVIDERS.has(plan.provider) &&
    message.content.some((block: any) => block?.type === "thinking" && thinkingSignatureOf(block) !== undefined);
  // openai-responses/google: reasoning идёт парой с вызовом инструмента —
  // выкинутый thinking или урезанные аргументы ломают подпись, поэтому
  // сообщение оставляем целиком.
  if (pairedReasoning) return message;

  const content: any[] = [];
  for (const block of message.content) {
    if (block?.type === "thinking") {
      if (stats) stats.thinkingRemoved += 1;
      continue;
    }
    if (block?.type === "toolCall") {
      // thoughtSignature привязан к аргументам: урезав их, провайдер получит
      // вызов с чужой подписью. Такие аргументы не трогаем.
      if (block.thoughtSignature || block.thought_signature) {
        content.push(block);
        continue;
      }
      const capped = capToolArguments(block.arguments, plan.toolArgsLimit);
      if (capped !== block.arguments) {
        if (stats) stats.toolArgsTrimmed += 1;
        content.push({ ...block, arguments: capped });
      } else content.push(block);
      continue;
    }
    content.push(block);
  }
  if (!content.length) return null; // сообщение из одних размышлений — убираем целиком
  return content.length === message.content.length ? message : { ...message, content };
}

/**
 * Применить чистку к списку сообщений запроса. Возвращает новые сообщения;
 * исходный список и файл сессии не меняются.
 */
export function hygienicMessages(
  messages: any[] | undefined,
  options: HygieneOptions = {},
): { messages: any[]; stats: HygieneStats } {
  const list = messages ?? [];
  const stats: HygieneStats = {
    charsBefore: contextChars(list),
    charsAfter: 0,
    toolResultsTrimmed: 0,
    thinkingRemoved: 0,
    toolArgsTrimmed: 0,
  };
  const plan = hygienePlan(list, options);
  if (plan.boundary <= 0 && plan.boundary >= list.length) {
    stats.charsAfter = stats.charsBefore;
    return { messages: list, stats };
  }
  const out: any[] = [];
  for (let index = 0; index < list.length; index += 1) {
    const cleaned = cleanMessage(list[index], index, plan, stats);
    if (cleaned === null) continue;
    out.push(cleaned);
  }
  stats.charsAfter = contextChars(out);
  return { messages: out, stats };
}

const installedHygiene = new WeakMap<object, HygieneOptions>();

function projectRequestContext(messages: any[], options: HygieneOptions): any[] {
  if (options.retiredChatSuffixProjection) messages=options.retiredChatSuffixProjection(messages);
  if (options.activeFormatRetry) messages = projectFormatRetry(messages, options.activeFormatRetry());
  const projected = projectCoveredEssence(messages, options.coveredEssence ?? []);
  // Don't clip live tools or the six retained pairs a second time in the pilot.
  const history=options.historyToolBudget
    ? projectHistoryToolBudget(projected, options.historyToolBudget) ?? messages
    : hygienicMessages(projected, options).messages;
  return options.roleFiles ? applyRoleFilePrompt(history,options.roleFiles.prompt,options.roleFiles.turnData()) : history;
}

/** Occupancy meter input: read-only projection of the current window.
 * While idle simulate the start of the next turn so the completed turn gets
 * the same historic budget as it would on the next provider call. The empty
 * boundary never goes to the model or the session transcript.
 */
export function currentWindowContext(session: any): any[] | null {
  const options=installedHygiene.get(session?.agent);
  if (!options) return null;
  const live=session.isStreaming === true;
  const state=session.state?.messages ?? session.agent?.state?.messages;
  const list=(live ? state : undefined) ?? session.sessionManager?.buildSessionContext?.()?.messages ?? state;
  if (!Array.isArray(list)) return null;
  const key=options.historyToolBudget;
  if (live || (!key&&!options.retiredChatSuffixProjection)) return projectRequestContext(list,options);
  const marker={role:"user",content:key?JSON.stringify({chat_id:key.chatId,reply_to:"",now:""})+"\n":""};
  return projectRequestContext([...list,marker],key?{...options,historyToolBudget:{chatId:key.chatId,messageId:""}}:options)
    .filter(message=>message!==marker);
}

/**
 * Подключить чистку к живой сессии Pi: хук `transformContext` вызывается перед
 * каждым запросом к модели, после всех внутренних преобразований SDK.
 * Заодно метятся steer-сообщения: SDK пишет их обычным user, и без метки они
 * считались бы ходами владельца.
 */
export function installContextHygiene(session: any, options: HygieneOptions = {}): void {
  const agent = session?.agent;
  if (!agent || agent.__contextHygiene) return;
  const steer = session.steer;
  if (typeof steer === "function") {
    session.steer = (text: any, ...rest: any[]) => steer.call(session, markSteerText(text), ...rest);
  }
  const previous = agent.transformContext;
  agent.transformContext = async (messages: any[], signal?: AbortSignal) => {
    const base = previous ? await previous(messages, signal) : messages;
    try {
      return projectRequestContext(base,options);
    } catch (error) {
      // Чистка — улучшение, а не условие хода: не вышло — уходит как есть.
      console.warn("[context] чистка контекста не прошла:", error instanceof Error ? error.message : error);
      // Do not fall back to resending legacy instruction copies for migrated roles.
      const safe = options.activeFormatRetry ? projectFormatRetry(base, options.activeFormatRetry()) : base;
      if (options.roleFiles) return applyRoleFilePrompt(safe,options.roleFiles.prompt,options.roleFiles.turnData());
      return safe;
    }
  };
  installedHygiene.set(agent,options);
  agent.__contextHygiene = true;
}
