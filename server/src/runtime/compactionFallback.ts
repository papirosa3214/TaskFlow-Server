/**
 * Безопасная компакция сессии Pi (25.10.2026).
 *
 * Запрос выжимки уходит одним большим текстом: Pi склеивает всю старую часть
 * истории в одно user-сообщение (SDK core/compaction/compaction.js,
 * generateSummaryWithUsage). На тяжёлой истории — мегабайты результатов
 * инструментов — он не укладывается в таймаут провайдера («Request timed out.»)
 * и ход роли падает; раньше мы шли дальше на сырой истории, и следующий запрос
 * был тяжелее и тоже умирал. Здесь: режем запрос и, если выжимка не вышла,
 * пишем локальную выжимку — ход продолжается.
 */

import { buildSessionProjection, type ExtensionFactory, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { cleanMessage, hygienePlan, type HygieneStats } from "./contextHygiene.js";
import { recordCompactionDecision, type CompactionMode } from "./compactionTelemetry.js";
import { clampSummary, validateCompaction } from "./compactionTransaction.js";
import { getSetting } from "../lib/serverSettings.js";

/** Пределы уреза истории и выжимки. */
export const DEFAULT_COMPACTION_LIMITS = {
  targetContextChars: 80_000, // к чему стремимся после уреза
  minMessageChars: 400,
  maxMessageChars: 4_000,
  goalChars: 4_000, // цель — первая реплика пользователя
  recentMessages: 24, // столько последних сообщений держим подробно
  recentChars: 4_000,
  roleChars: { user: 4_000, assistant: 4_000, toolResult: 2_000 },
  thinkingChars: 1_000,
  toolCallArgsChars: 400,
  localKeepMessages: 24, // столько последних сообщений оставляет локальная выжимка
  // Порог, выше которого запрос выжимки к модели не отправляем вовсе: он идёт
  // одним большим текстом и на тяжёлой истории роняется по таймауту провайдера
  // или по «410 ModelDeprecated». Лучше локальный урез, чем минуты тишины.
  maxCompactInputChars: 120_000,
  summaryTailMessages: 4, // столько последних реплик диалога попадает в локальную выжимку
  summaryTailChars: 600,
  summaryTools: 12, // сколько разных инструментов перечисляем в локальной выжимке
  // Владелец 10.11.2026: «компакция самих сообщений, не всего контекста —
  // когда сообщений больше пятидесяти». Порог по числу сообщений сессии:
  // до него история не режется, даже если выдачи инструментов тяжёлые.
  maxContextMessages: 50,
};
export type CompactionLimits = typeof DEFAULT_COMPACTION_LIMITS;

/** Пределы выжимки для Pi: короткий ответ (Pi берёт 0.8*reserveTokens) и небольшой оставленный хвост. */
export const COMPACTION_SETTINGS = { enabled: true, reserveTokens: 4_096, keepRecentTokens: 16_000 } as const;

export const COMPACTION_INSTRUCTIONS =
  "Кратко, не больше 10 предложений: цель, ключевые решения, сделанные изменения, следующий шаг. Вывод инструментов не пересказывай.";

/** Сводка по истории: всего символов (текст + размышления + аргументы вызовов) и сколько сообщений. */
export function measureMessages(messages: any[] | undefined): { chars: number; count: number } {
  const list = messages ?? [];
  let chars = 0;
  for (const message of list) {
    if (typeof message?.summary === "string") chars += message.summary.length;
    const content = message?.content;
    if (typeof content === "string") chars += content.length;
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block?.text === "string") chars += block.text.length;
        else if (typeof block?.thinking === "string") chars += block.thinking.length;
        else if (block?.type === "toolCall") chars += JSON.stringify(block.arguments ?? "").length;
      }
    }
  }
  return { chars, count: list.length };
}

/** Обрезка текста с пометкой, сколько символов выкинули. */
export function truncateText(text: string, max: number): string {
  if (typeof text !== "string" || max <= 0) return "";
  if (text.length <= max) return text;
  const marker = `\n…[обрезано ${text.length - max} симв.]…\n`;
  const room = Math.max(0, max - marker.length);
  const head = Math.max(1, Math.floor(room * 0.7));
  const tail = Math.max(0, room - head);
  return `${text.slice(0, head)}${marker}${tail > 0 ? text.slice(text.length - tail) : ""}`;
}

/** Обрезка аргументов вызова: длинные полезные нагрузки (markdown, планы) занимают
 * больше, чем весь разговор, а для выжимки они шум. JSON остаётся валидным. */
export function capToolCallArguments(args: any, max: number): any {
  if (max <= 0 || args === null || typeof args !== "object") return args;
  let changed = false;
  const walk = (value: any, depth: number): any => {
    if (typeof value === "string") {
      const capped = value.length <= max ? value : `${value.slice(0, max)}…[обрезано ${value.length - max} симв.]`;
      if (capped !== value) changed = true;
      return capped;
    }
    if (Array.isArray(value)) return value.slice(0, 100).map((item) => walk(item, depth + 1));
    if (value && typeof value === "object" && depth < 6) {
      const out: Record<string, unknown> = {};
      let count = 0;
      for (const [key, item] of Object.entries(value)) {
        if (count++ >= 100) break;
        out[key] = walk(item, depth + 1);
      }
      return out;
    }
    return value;
  };
  const capped = walk(args, 0);
  return changed ? capped : args;
}

/**
 * Урезает одно сообщение: текст режется по общему потолку, размышления
 * выкидываются целиком (подпись относится к исходному тексту — обрезанный
 * провайдер не примет), вызовы не выкидываются, но их аргументы обрезаются.
 */
export function trimMessage(message: any, caps: { cap: number; thinking: number; toolCallArgs: number }): { message: any; truncated: boolean } {
  if (!message || typeof message !== "object") return { message, truncated: false };
  const content = message.content;
  if (typeof content === "string") {
    const next = truncateText(content, caps.cap);
    return { message: next === content ? message : { ...message, content: next }, truncated: next !== content };
  }
  if (!Array.isArray(content)) return { message, truncated: false };
  let remaining = caps.cap;
  let truncated = false;
  const blocks: any[] = [];
  for (const block of content) {
    if (block?.type === "text") {
      const text = typeof block.text === "string" ? block.text : "";
      const next = remaining > 0 ? truncateText(text, remaining) : "";
      remaining -= next.length;
      if (next !== text) truncated = true;
      blocks.push({ ...block, text: next });
    } else if (block?.type === "thinking") {
      if ((typeof block.thinking === "string" ? block.thinking : "").length > caps.thinking) truncated = true;
      else blocks.push(block);
    } else if (block?.type === "toolCall") {
      const args = capToolCallArguments(block.arguments, caps.toolCallArgs);
      if (args !== block.arguments) truncated = true;
      blocks.push({ ...block, arguments: args });
    } else {
      blocks.push(block);
    }
  }
  return { message: truncated ? { ...message, content: blocks } : message, truncated };
}

/**
 * План уреза истории: цель (первая реплика пользователя) и последние ходы
 * остаются подробными, старая середина режется равномерно.
 */
export function planHistoryTrim(messages: any[] | undefined, limits: CompactionLimits = DEFAULT_COMPACTION_LIMITS): {
  messages: any[]; charsBefore: number; charsAfter: number; truncatedMessages: number;
} {
  const list = messages ?? [];
  const count = list.length;
  const charsBefore = measureMessages(list).chars;
  const uniformCap = count > 0
    ? Math.min(limits.maxMessageChars, Math.max(limits.minMessageChars, Math.floor(limits.targetContextChars / count)))
    : limits.maxMessageChars;
  const goalIndex = list.findIndex((message) => message?.role === "user");
  const recentFrom = Math.max(0, list.length - limits.recentMessages);
  let truncatedMessages = 0;
  const trimmed = list.map((message, index) => {
    const special = index === goalIndex ? limits.goalChars : index >= recentFrom ? limits.recentChars : uniformCap;
    const role = message?.role === "user" ? limits.roleChars.user : message?.role === "assistant" ? limits.roleChars.assistant : limits.roleChars.toolResult;
    const result = trimMessage(message, {
      cap: Math.min(Math.max(uniformCap, special), role),
      thinking: limits.thinkingChars,
      toolCallArgs: limits.toolCallArgsChars,
    });
    if (result.truncated) truncatedMessages += 1;
    return result.message;
  });
  return { messages: trimmed, charsBefore, charsAfter: measureMessages(trimmed).chars, truncatedMessages };
}

/**
 * Локальная выжимка без модели: цель, последний ответ роли и размер истории.
 * Её пишем в compaction-запись — следующий запрос к модели будет маленьким, а
 * роль понимает, чем занималась.
 */
export function buildLocalSummary(messages: any[] | undefined, limits: CompactionLimits = DEFAULT_COMPACTION_LIMITS): string {
  const list = messages ?? [];
  const stats = measureMessages(list);
  const text = (message: any): string => {
    const content = message?.content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content.filter((b: any) => typeof b?.text === "string").map((b: any) => b.text).join("\n");
  };
  const goalText = text(list.find((message) => message?.role === "user")).trim();
  const lastText = text([...list].reverse().find((message) => message?.role === "assistant")).trim();
  // Хвост диалога: без него роль после уреза не знает, на чём остановилась.
  const tail = list
    .filter((message) => message?.role === "user" || message?.role === "assistant")
    .slice(-limits.summaryTailMessages)
    .map((message) => {
      const who = message?.role === "user" ? "владелец" : "роль";
      const body = text(message).trim();
      return body ? `${who}: ${truncateText(body, limits.summaryTailChars)}` : "";
    })
    .filter(Boolean);
  // Инструменты: что роль делала в этом ходе — один взгляд вместо всех выдач.
  const tools = new Map<string, number>();
  let toolCalls = 0;
  for (const message of list) {
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block?.type !== "toolCall") continue;
      toolCalls += 1;
      const name = String(block.name ?? "инструмент");
      tools.set(name, (tools.get(name) ?? 0) + 1);
    }
  }
  const toolLine = [...tools.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limits.summaryTools)
    .map(([name, count]) => `${name}×${count}`)
    .join(", ");
  return [
    "[Локальная выжимка истории: LLM-компакция не прошла, ход продолжается на урезанной истории.]",
    `Сообщений: ${stats.count}, объём: ${stats.chars} симв., вызовов инструментов: ${toolCalls}.`,
    goalText ? `Цель: ${truncateText(goalText, limits.goalChars)}` : "",
    lastText ? `Последний ответ роли: ${truncateText(lastText, limits.roleChars.assistant)}` : "",
    tail.length ? `Хвост диалога:\n${tail.join("\n")}` : "",
    toolLine ? `Инструменты: ${toolLine}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Контекст сессии — то, что уходит в модель. */
export function readContextMessages(session: any): any[] {
  const context = session?.sessionManager?.buildSessionContext?.();
  if (Array.isArray(context?.messages)) return context.messages;
  const state = session?.agent?.state?.messages;
  return Array.isArray(state) ? state : [];
}

/**
 * Пары «вызов инструмента — результат» должны остаться целыми: провайдер
 * отклоняет запрос, если в контексте есть результат без его вызова
 * («tool result's tool id not found») или вызов без результата. Половины,
 * потерявшие пару, убираем.
 */
export function repairToolPairs(messages: any[] | undefined): any[] {
  const list = messages ?? [];
  const callIds = new Set<string>();
  const resultIds = new Set<string>();
  for (const message of list) {
    if (message?.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type === "toolCall" && block.id) callIds.add(String(block.id));
      }
    } else if (message?.role === "toolResult" && message.toolCallId) {
      resultIds.add(String(message.toolCallId));
    }
  }
  const repaired: any[] = [];
  for (const message of list) {
    if (message?.role === "toolResult") {
      if (message.toolCallId && !callIds.has(String(message.toolCallId))) continue;
      repaired.push(message);
      continue;
    }
    if (message?.role === "assistant" && Array.isArray(message.content)) {
      const blocks = message.content.filter(
        (block: any) => !(block?.type === "toolCall" && block.id && !resultIds.has(String(block.id))),
      );
      if (blocks.length === message.content.length) {
        repaired.push(message);
        continue;
      }
      if (!blocks.length) continue;
      repaired.push({ ...message, content: blocks });
      continue;
    }
    repaired.push(message);
  }
  return repaired;
}

/** Построить ту же проекцию, которую Pi восстановит из файла сессии. */
function projectCompaction(branch: SessionEntry[], summary: string, firstKeptEntryId: string) {
  const entry: SessionEntry = {
    type: "compaction", id: randomUUID(), parentId: branch.at(-1)?.id ?? null,
    timestamp: new Date().toISOString(), summary, firstKeptEntryId, tokensBefore: 0,
  };
  return buildSessionProjection([...branch, entry], entry.id);
}

function projectedCompactionIssues(
  branch: SessionEntry[], summary: string, firstKeptEntryId: string,
): string[] {
  const projection = projectCompaction(branch, summary, firstKeptEntryId);
  return validateCompaction({ sessionManager: { buildSessionContext: () => projection } }, {
    summary, firstKeptEntryId,
  }).issues;
}

/** Проверить границу встроенной выжимки Pi до запроса к модели и записи. */
export const validatePiCompactionBoundary: ExtensionFactory = (pi) => {
  pi.on("session_before_compact", event => {
    const issues = projectedCompactionIssues(
      event.branchEntries, "Проверка границы сохранённого контекста перед генерацией итоговой сводки.",
      event.preparation.firstKeptEntryId,
    );
    if (!issues.length) return;
    console.warn(`[compact] граница Pi отклонена до записи: ${issues.join("; ")}`);
    return { cancel: true };
  });
};

/**
 * Локальная компакция без модели: пишем compaction-запись с коротким
 * пересказом и оставляем последние ходы. Запись Pi разводит контекст: старая
 * часть выпадает из запроса, и следующая попытка выжимки видит малый вход.
 */
export function applyLocalCompaction(session: any, limits: CompactionLimits = DEFAULT_COMPACTION_LIMITS): {
  ok: boolean; charsAfter: number; summary: string;
} {
  const manager = session?.sessionManager;
  if (!manager) return { ok: false, charsAfter: 0, summary: "" };
  const messageEntries = (manager.getBranch?.() ?? []).filter((entry: any) => entry?.type === "message");
  // Граница уреза не должна разрезать пару «вызов — результат»: если первым
  // остаётся результат инструмента, сдвигаем границу назад к его вызову.
  const roleOf = (entry: any): string | undefined => entry?.message?.role ?? entry?.role;
  let keepFrom = Math.max(0, messageEntries.length - limits.localKeepMessages);
  while (keepFrom > 0 && roleOf(messageEntries[keepFrom]) === "toolResult") keepFrom -= 1;
  const firstKeptEntryId = messageEntries[keepFrom]?.id;
  if (!firstKeptEntryId) return { ok: false, charsAfter: 0, summary: "" };
  const messages = readContextMessages(session);
  const summary = buildLocalSummary(messages, limits);
  if (projectedCompactionIssues(manager.getBranch(), summary, firstKeptEntryId).length) {
    return { ok: false, charsAfter: measureMessages(messages).chars, summary: "" };
  }
  const projection = projectCompaction(manager.getBranch(), summary, firstKeptEntryId);
  manager.appendCompaction(summary, firstKeptEntryId, Math.round(measureMessages(messages).chars / 4), undefined, true);
  try {
    for (const entry of projection.entries) {
      const result = entry.messages.find(message => message.role === "toolResult");
      if (!result) continue;
      const trimmed = trimMessage(result, { cap: limits.roleChars.toolResult, thinking: 0, toolCallArgs: 0 });
      if (trimmed.truncated) manager.appendContextEdit(entry.sourceEntry.id, { content: trimmed.message.content });
    }
  } finally {
    session.refreshContext?.();
  }
  return { ok: true, charsAfter: measureMessages(readContextMessages(session)).chars, summary };
}

/**
 * Прогнать историю ветки через ту же гигиену, что уходит в модель
 * (contextHygiene), до выжимки моделью. `session.compact` сериализует сырые
 * сообщения напрямую (core/compaction/compaction.js) мимо `transformContext`,
 * поэтому без этого шага в модель выжимки уходил весь хвост выводов
 * инструментов, включая старше границы.
 *
 * Правка — `appendContextEdit` (append-only): файл истории не переписывается,
 * меняется только проекция, которую читает модель.
 *
 * @returns сколько записей изменено и объём до/после.
 */
export function trimBranchWithHygiene(
  session: any,
  provider?: string,
): {
  edited: number;
  charsBefore: number;
  charsAfter: number;
  /** Что именно почищено — для журнала сжатия. */
  toolResultsTrimmed: number;
  thinkingRemoved: number;
  toolArgsTrimmed: number;
} {
  const manager = session?.sessionManager;
  const charsBefore = measureMessages(readContextMessages(session)).chars;
  const unchanged = { edited: 0, charsBefore, charsAfter: charsBefore, toolResultsTrimmed: 0, thinkingRemoved: 0, toolArgsTrimmed: 0 };
  if (!manager?.getBranch || typeof manager.appendContextEdit !== "function") return unchanged;
  const entries: any[] = manager.getBranch() ?? [];
  let start = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]?.type === "compaction") {
      start = index + 1;
      break;
    }
  }
  const items = entries
    .slice(start)
    .filter((entry: any) => entry?.type === "message" && entry.id && entry.message);
  if (!items.length) return unchanged;
  const messages = items.map((entry: any) => entry.message);
  // Провайдер обязателен: у openai-responses/google thinking с подписью идёт
  // парой с вызовом, и без него гигиена снимала бы размышление навсегда
  // (ревью 19.11.2026).
  const plan = hygienePlan(messages, { provider });
  const stats: HygieneStats = {
    charsBefore: 0,
    charsAfter: 0,
    toolResultsTrimmed: 0,
    thinkingRemoved: 0,
    toolArgsTrimmed: 0,
  };
  let edited = 0;
  for (let index = 0; index < messages.length; index += 1) {
    const cleaned = cleanMessage(messages[index], index, plan, stats);
    if (cleaned === messages[index]) continue;
    if (cleaned === null) {
      manager.appendContextEdit(items[index].id, null);
      edited += 1;
      continue;
    }
    manager.appendContextEdit(items[index].id, { content: cleaned.content });
    edited += 1;
  }
  return {
    edited,
    charsBefore,
    charsAfter: measureMessages(readContextMessages(session)).chars,
    toolResultsTrimmed: stats.toolResultsTrimmed,
    thinkingRemoved: stats.thinkingRemoved,
    toolArgsTrimmed: stats.toolArgsTrimmed,
  };
}

/**
 * Модель выжимки: пусто — модель роли (прежнее поведение).
 *
 * Настройка читается статическим импортом, не `require`: сервер собирается в
 * ESM (`"type": "module"`), и `require` там не определён — в проде он молча
 * возвращал бы пустую строку, то есть настройка была бы фикцией.
 */
export function configuredSummaryModel(): string {
  try {
    return String(getSetting("compaction_model") ?? "").trim();
  } catch {
    return "";
  }
}

/** История в один текст для выжимки: роль, текст, вызовы — без служебного шума. */
export function renderHistoryForSummary(messages: any[], maxChars: number): string {
  const parts: string[] = [];
  let used = 0;
  for (const message of messages) {
    const role = String(message?.role ?? "?");
    const content = message?.content;
    let text = "";
    if (typeof content === "string") text = content;
    else if (Array.isArray(content)) {
      text = content
        .map((block: any) => {
          if (typeof block?.text === "string") return block.text;
          if (block?.type === "toolCall") return `[вызов ${block.name}] ${JSON.stringify(block.arguments ?? {}).slice(0, 300)}`;
          if (block?.type === "toolResult") return "[результат инструмента]";
          return "";
        })
        .filter(Boolean)
        .join("\n");
    }
    if (!text.trim()) continue;
    const chunk = `=== ${role} ===\n${text}`;
    if (used + chunk.length > maxChars) break;
    parts.push(chunk);
    used += chunk.length;
  }
  return parts.join("\n\n");
}

/**
 * Выжимка явно названной моделью (владелец 08.12.2026: «переключи модель
 * выжимки на opencode-go/deepseek-v4.1-flash»). Pi сжимает моделью роли;
 * здесь выжимку пишет та, что указана в настройке `compaction_model`, а
 * представление ставим сами — `appendCompaction` с границей свежей части.
 *
 * Ничего не отменяет: не вышло — вернём `null`, вызывающий пойдёт прежним путём.
 */
export async function compactWithModel(
  session: any,
  ctx: { modelRef: string; limits?: CompactionLimits; log?: (message: string) => void; provider?: string },
): Promise<{ mode: "compacted"; charsBefore: number; charsAfter: number; summary: string; summaryChars: number; usage?: any } | null> {
  const limits = ctx.limits ?? DEFAULT_COMPACTION_LIMITS;
  const log = ctx.log ?? ((message: string) => console.warn(message));
  const manager = session?.sessionManager;
  if (!manager?.getBranch || typeof manager.appendCompaction !== "function") return null;
  const branch = manager.getBranch() as SessionEntry[];
  const baseLeaf = branch.at(-1)?.id;
  const messages = readContextMessages(session);
  const charsBefore = measureMessages(messages).chars;
  if (!messages.length) return null;

  const plan = hygienePlan(messages, { provider: ctx.provider });
  const stats = { charsBefore: 0, charsAfter: 0, toolResultsTrimmed: 0, thinkingRemoved: 0, toolArgsTrimmed: 0 };
  const cleanHistory = messages.map((message, index) => cleanMessage(message, index, plan, stats)).filter(Boolean);
  const history = renderHistoryForSummary(cleanHistory, limits.maxCompactInputChars);
  const { callRuntimeModel } = await import("../lib/runtimeAi.js");
  let summaryText: string;
  try {
    summaryText = await callRuntimeModel({
      modelRef: ctx.modelRef,
      systemPrompt:
        "Ты сжимаешь историю рабочей переписки. Верни связную выжимку на русском: " +
        "цель, принятые решения и причины, что сделано, открытые вопросы, следующий шаг, " +
        "какие файлы/команды/идентификаторы важны. Не пересказывай выводы инструментов " +
        "построчно, но не теряй номера, пути и имена. Не больше 3500 символов.",
      userPrompt: history,
      maxTokens: 3_000,
    });
  } catch (error) {
    log(`[compact] выжимка моделью ${ctx.modelRef} не прошла: ${error instanceof Error ? error.message : error}`);
    return null;
  }
  const clamped = clampSummary(summaryText);
  if (clamped.summary.trim().length < 80) {
    log(`[compact] выжимка моделью ${ctx.modelRef} слишком короткая — не применяю`);
    return null;
  }

  // Граница свежей части: держим хвост в пределах keepRecentTokens (символы ≈ токены×4).
  const entries = (manager.getBranch() ?? []).filter((entry: any) => entry?.type === "message" && entry.id);
  const budgetChars = COMPACTION_SETTINGS.keepRecentTokens * 4;
  let keepFrom = entries.length;
  let tailChars = 0;
  while (keepFrom > 0) {
    const candidate = entries[keepFrom - 1];
    const size = measureMessages([candidate.message]).chars;
    if (tailChars + size > budgetChars) break;
    tailChars += size;
    keepFrom -= 1;
  }
  // Пару «вызов — результат» не разрываем.
  const roleOf = (entry: any): string | undefined => entry?.message?.role ?? entry?.role;
  while (keepFrom > 0 && roleOf(entries[keepFrom]) === "toolResult") keepFrom -= 1;
  const firstKeptEntryId = entries[keepFrom]?.id ?? null;
  if (!firstKeptEntryId || manager.getBranch().at(-1)?.id !== baseLeaf) return null;
  const issues = projectedCompactionIssues(branch, clamped.summary, firstKeptEntryId);
  if (issues.length) {
    log(`[compact] выжимка отклонена до записи: ${issues.join("; ")}`);
    return null;
  }

  manager.appendCompaction(
    clamped.summary,
    firstKeptEntryId,
    Math.round(charsBefore / 4),
    { summary_model: ctx.modelRef, summary_chars: clamped.summary.length, clamped: clamped.truncated },
    true,
  );
  session.refreshContext?.();
  const charsAfter = measureMessages(readContextMessages(session)).chars;
  return { mode: "compacted", charsBefore, charsAfter, summary: clamped.summary, summaryChars: clamped.summary.length };
}

/** Журнал путей, которые идут напрямую, без решения по порогу токенов. */
export async function observeDirectCompaction<T>(
  session: any,
  context: { reason: "manual" | "card_resume"; chatId?: string; taskId?: string; role: string; model?: string; provider?: string },
  run: () => Promise<T>,
  describe: (result: T) => { mode: CompactionMode; summaryModel?: string; error?: string },
): Promise<T> {
  const started = Date.now();
  const before = measureMessages(readContextMessages(session));
  const usage = () => {
    try { return session.getContextUsage?.()?.tokens ?? null; }
    catch { return null; }
  };
  const usageBefore = usage();
  const report = (outcome: "ok" | "failed" | "skipped", mode: CompactionMode, model?: string, error?: string) => {
    const after = measureMessages(readContextMessages(session));
    const usageAfter = usage();
    recordCompactionDecision({
      ...context, sessionId: session.sessionId ?? session.sessionManager?.getSessionId?.(),
      mode, outcome,
      summaryModel: model ?? null, errorDetail: error ?? null,
      tokensBefore: usageBefore ?? Math.ceil(before.chars / 4),
      tokensAfter: usageAfter ?? Math.ceil(after.chars / 4), tokensEstimated: true,
      inputChars: before.chars, messagesBefore: before.count,
      summaryChars: outcome === "ok" ? after.chars : null,
      durationMs: Date.now() - started, verdict: outcome === "ok" ? "applied" : outcome,
    });
  };
  try {
    const result = await run();
    const status = describe(result);
    report(status.mode === "skipped" ? (status.error ? "failed" : "skipped") : "ok", status.mode, status.summaryModel, status.error);
    return result;
  } catch (error) {
    report("failed", context.reason === "manual" ? "pi" : "model", context.provider && context.model ? `${context.provider}/${context.model}` : context.model, error instanceof Error ? error.message : String(error));
    throw error;
  }
}

/**
 * Безопасная компакция: ход роли не должен падать из-за тяжёлой истории.
 * 0. Тяжёлый вход (> maxCompactInputChars) сначала проходит ту же гигиену, что
 *    и обычный запрос: старые выводы инструментов, размышления и аргументы
 *    убираются из истории ветки правками `appendContextEdit` — `session.compact`
 *    читает сырые сообщения мимо `transformContext`, и в модель выжимки не
 *    должен уходить сырой хвост старше границы.
 * 1. Штатная выжимка Pi с явными пределами (COMPACTION_SETTINGS) — всегда, в
 *    том числе на тяжёлом входе. Владелец 19.11.2026: после чистки контекста
 *    (contextHygiene: старые выводы, размышления, аргументы) история уже
 *    короткая, и выжимку делает модель роли, а не арифметика сервера.
 * 2. Не вышла (таймаут провайдера, лимит модели) — локальный урез без модели:
 *    пишем свою выжимку, контекст собираем заново, ход продолжается.
 * 3. «Nothing to compact» — не поломка: истории нечего сжимать.
 */
export async function compactSessionSafely(
  session: any,
  ctx: {
    label: string;
    limits?: CompactionLimits;
    log?: (message: string) => void;
    /** Провайдер модели роли: гигиена щадит подписи thinking у openai-responses/google. */
    provider?: string;
    /**
     * Модель для выжимки (провайдер/модель). Пусто — модель роли, как раньше.
     * Задана — выжимку пишет она, а Pi сжимать не просим вовсе.
     */
    modelRef?: string;
  },
): Promise<{
  mode: "skipped" | "compacted" | "fallback";
  charsBefore: number;
  charsAfter: number;
  error?: string;
  summaryModel?: string;
  /** Что почищено перед выжимкой — для журнала. */
  hygiene?: { toolResultsTrimmed: number; thinkingRemoved: number; toolArgsTrimmed: number; edited: number };
}> {
  const limits = ctx.limits ?? DEFAULT_COMPACTION_LIMITS;
  const log = ctx.log ?? ((message: string) => console.warn(message));
  let before = measureMessages(readContextMessages(session)).chars;
  let hygiene: { toolResultsTrimmed: number; thinkingRemoved: number; toolArgsTrimmed: number; edited: number } | undefined;
  // Тяжёлый вход больше не повод резать историю сразу (владелец 19.11.2026):
  // локальный урез остаётся запасным путём на ошибку модели. Но `session.compact`
  // сериализует сырые сообщения мимо transformContext, поэтому сначала
  // прогоняем историю ветки через ту же
  // гигиену — в модель выжимки не должен уходить сырой вывод инструмента
  // старше границы. Локальный урез без модели — только если выжимка не вышла.
  if (before > limits.maxCompactInputChars) {
    const trimmed = trimBranchWithHygiene(session, ctx.provider);
    hygiene = {
      toolResultsTrimmed: trimmed.toolResultsTrimmed,
      thinkingRemoved: trimmed.thinkingRemoved,
      toolArgsTrimmed: trimmed.toolArgsTrimmed,
      edited: trimmed.edited,
    };
    if (trimmed.edited > 0) {
      log(
        `[compact] ${ctx.label}: контекст ${before} симв. > порога ${limits.maxCompactInputChars} — ` +
          `старые выводы убраны из истории перед выжимкой (${trimmed.charsBefore} → ${trimmed.charsAfter} симв., ` +
          `правок ${trimmed.edited}); выжимку делает модель роли.`,
      );
      before = trimmed.charsAfter;
    } else {
      log(
        `[compact] ${ctx.label}: контекст ${before} симв. > порога ${limits.maxCompactInputChars} — ` +
          `чистить нечего, выжимку делает модель роли.`,
      );
    }
  }
  // Явно названная модель выжимки (владелец 08.12.2026). Своя выжимка, без
  // session.compact: там модель выбирает Pi, и настройка была бы фикцией.
  const summaryModel = String(ctx.modelRef ?? "").trim();
  if (summaryModel) {
    const own = await compactWithModel(session, { modelRef: summaryModel, limits, provider: ctx.provider, log });
    if (own) {
      return {
        mode: "compacted",
        charsBefore: own.charsBefore,
        charsAfter: own.charsAfter,
        summaryModel,
        hygiene,
      };
    }
    log(`[compact] ${ctx.label}: своя выжимка моделью ${summaryModel} не вышла — идём прежним путём (модель роли).`);
  }
  try {
    await session.compact(COMPACTION_INSTRUCTIONS);
    return { mode: "compacted", charsBefore: before, charsAfter: measureMessages(readContextMessages(session)).chars, hygiene };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/nothing to compact|already compacted/i.test(message)) {
      return { mode: "skipped", charsBefore: before, charsAfter: before };
    }
    const local = applyLocalCompaction(session, limits);
    log(`[compact] ${ctx.label}: выжимка не прошла (${message}); локальный урез истории ${before} → ${local.charsAfter} симв.`);
    return {
      mode: local.ok ? "fallback" : "skipped",
      charsBefore: before,
      charsAfter: local.charsAfter || before,
      error: message,
    };
  }
}

/** Сколько реплик лежит в контексте сессии сейчас. */
export function contextMessageCount(session: any): number {
  return readContextMessages(session).length;
}

/**
 * Порог по числу сообщений (владелец 10.11.2026). Окно модели бывает
 * огромным, и сжатие по токенам не срабатывает, пока сессия не раздуется в
 * сотни реплик — роль платит за это каждый ход. Здесь своё правило: в
 * контексте больше `maxContextMessages` — сжимаем перед ходом.
 *
 * `null` — порог не достигнут, сжимать нечего.
 */
export async function compactByMessageCount(
  session: any,
  ctx: {
    label: string;
    limits?: CompactionLimits;
    log?: (message: string) => void;
    /** Для журнала: где это было (чат/роль/модель), без содержимого сообщений. */
    sessionId?: string;
    chatId?: string;
    taskId?: string;
    role?: string;
    model?: string;
    provider?: string;
    /** Модель выжимки; пусто — модель роли. */
    modelRef?: string;
  },
): Promise<{ messagesBefore: number; result: Awaited<ReturnType<typeof compactSessionSafely>> } | null> {
  const limits = ctx.limits ?? DEFAULT_COMPACTION_LIMITS;
  const log = ctx.log ?? ((message: string) => console.warn(message));
  const messagesBefore = contextMessageCount(session);
  if (messagesBefore <= limits.maxContextMessages) return null;
  log(`[compact] ${ctx.label}: ${messagesBefore} сообщений > порога ${limits.maxContextMessages} — сжимаем перед ходом.`);
  const startedAt = Date.now();
  // Модель выжимки: явная настройка главнее модели роли (владелец 08.12.2026).
  const result = await compactSessionSafely(session, {
    ...ctx,
    limits,
    modelRef: ctx.modelRef ?? (configuredSummaryModel() || undefined),
  });
  // Журнал сжатия (MAK-154): этот путь раньше в него не писал, поэтому разбор
  // «почему ход длился 21 с» приходилось делать по логу провайдера.
  try {
    const ok = result.mode === "compacted" || result.mode === "fallback";
    recordCompactionDecision({
      sessionId: ctx.sessionId ?? ctx.label,
      chatId: ctx.chatId ?? null,
      taskId: ctx.taskId ?? null,
      role: ctx.role ?? null,
      model: ctx.model ?? null,
      provider: ctx.provider ?? null,
      mode: result.mode === "compacted" ? "model" : result.mode === "fallback" ? "local" : "skipped",
      reason: "message_limit",
      outcome: ok ? "ok" : "failed",
      errorCode: result.error ?? null,
      tokensBefore: null,
      tokensAfter: null,
      inputChars: result.charsBefore || null,
      summaryChars: result.charsAfter || null,
      durationMs: Date.now() - startedAt,
      contextRevision: messagesBefore,
      messagesBefore,
      summaryModel: result.summaryModel ?? null,
      trimmedToolResults: result.hygiene?.toolResultsTrimmed ?? null,
      trimmedThinking: result.hygiene?.thinkingRemoved ?? null,
      trimmedToolArgs: result.hygiene?.toolArgsTrimmed ?? null,
      verdict: result.error ? "model_failed_local_trim" : ok ? "applied" : "not_compacted",
      errorDetail: result.error ?? null,
    });
  } catch {
    // Журнал не должен ронять ход: сжатие уже сделано.
  }
  return { messagesBefore, result };
}
