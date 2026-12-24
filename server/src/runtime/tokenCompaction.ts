// Проводка порогов сжатия по токенам (MAK-156, этап 3 плана, 30.11.2026).
//
// Решение принимает contextBudget + compactionPolicy (чистые функции, покрыты
// тестами). Здесь то, что требует живой сессии: измерить части, взять занятое
// окно, вызвать сжатие и запомнить исход.
//
// Флаг `compaction_token_threshold_enabled` выключен — вызывающий работает по
// прежнему правилу «больше 50 сообщений», и этот модуль не делает ничего.
//
// Один владелец операции: когда флаг включён, автоматическое сжатие Pi на этой
// сессии выключается (compaction.enabled=false в настройках SDK), и сжимает
// только сервер. Ручной `session.compact()` настройкой не управляется, поэтому
// наша компакция продолжает работать.
import { getSetting } from "../lib/serverSettings.js";
import { computeContextBudget, DEFAULT_RESERVE_TOOL_CALL_TOKENS } from "./contextBudget.js";
import {
  EMPTY_COMPACTION_STATE,
  decideCompaction,
  recordCompaction,
  type CompactionDecision,
  type CompactionState,
} from "./compactionPolicy.js";
import {
  compactSessionSafely,
  configuredSummaryModel,
  COMPACTION_SETTINGS,
  DEFAULT_COMPACTION_LIMITS,
  contextMessageCount,
  readContextMessages,
} from "./compactionFallback.js";
import { recordCompactionDecision } from "./compactionTelemetry.js";
import { appendEssence } from "./essenceJournal.js";
import {
  beginCompaction,
  commitCompaction,
  previousRepresentation,
  rollbackCompaction,
} from "./compactionTransaction.js";
import { estimateTokens } from "./tokenEstimate.js";
import { contextWindowOf } from "./chatContextMeasurement.js";

/** Состояние гистерезиса живёт в процессе по ключу сессии. */
const states = new Map<string, CompactionState>();

/** Только для тестов: подменить настройки без БД и реестра. */
let forTests: { enabled: boolean } | null = null;
export function __setTokenThresholdForTests(value: { enabled: boolean } | null): void {
  forTests = value;
}

/** Включён ли порог по токенам. Сбой чтения настроек = выключено. */
export function tokenThresholdEnabled(): boolean {
  if (forTests) return forTests.enabled;
  try {
    return Boolean(getSetting("compaction_token_threshold_enabled"));
  } catch {
    return false;
  }
}

function setting<T>(key: "context_high_pct" | "context_low_pct", fallback: T): T | number {
  try {
    const value = getSetting(key);
    return typeof value === "number" ? value : (fallback as any);
  } catch {
    return fallback as any;
  }
}

export type ContextParts = { systemTokens: number; toolsTokens: number; windowTokens: number | null; tokens: number | null };

/**
 * Измерение того, что реально уходит модели: системная инструкция, схемы
 * активных инструментов и занятое окно по данным сессии.
 *
 * `tokens === null` — сессия ещё не отвечала (или только что сжалась): тогда
 * решение не принимаем, вместо этого работает прежнее правило по сообщениям.
 */
export function measureContextParts(session: any): ContextParts {
  const systemTokens = estimateTokens(String(session?.systemPrompt ?? ""));
  let toolsTokens = 0;
  try {
    const active = new Set<string>(session?.getActiveToolNames?.() ?? []);
    for (const tool of session?.getAllTools?.() ?? []) {
      if (active.size && !active.has(tool?.name)) continue;
      toolsTokens += estimateTokens(JSON.stringify({ name: tool?.name, description: tool?.description, parameters: tool?.parameters }));
    }
  } catch {
    toolsTokens = 0;
  }
  let usage: any;
  try {
    usage = session?.getContextUsage?.();
  } catch {
    usage = undefined;
  }
  return {
    systemTokens,
    toolsTokens,
    // Тот же знаменатель, что у шкалы чата: chatContextMeasurement.contextWindowOf.
    windowTokens: contextWindowOf(session, usage),
    tokens: typeof usage?.tokens === "number" ? usage.tokens : null,
  };
}

export function configuredContextBudget(parts: ContextParts) {
  return computeContextBudget({windowTokens:parts.windowTokens!,systemTokens:parts.systemTokens,
    toolsTokens:parts.toolsTokens,highPct:setting("context_high_pct",60) as number,lowPct:setting("context_low_pct",35) as number});
}
export function readSessionCompaction(session:any) {
  const parts=measureContextParts(session);
  if(!session || !parts.windowTokens) return {status:"unknown",highTokens:null,lowTokens:null,safeInputTokens:null,fits:false};
  if(tokenThresholdEnabled()){
    const budget=configuredContextBudget(parts);
    return {status:"confirmed",mode:"server",highTokens:budget.highTokens,lowTokens:budget.lowTokens,
      safeInputTokens:budget.safeInputTokens,fits:budget.fits,reason:budget.reason};
  }
  // SDK shouldCompact uses window - reserveTokens. This is a threshold, not a post-compaction size.
  const high=Math.max(0,parts.windowTokens-COMPACTION_SETTINGS.reserveTokens);
  return {status:"confirmed",mode:"pi",highTokens:high,lowTokens:null,safeInputTokens:high,fits:high>0,
    messageLimit:DEFAULT_COMPACTION_LIMITS.maxContextMessages,keepRecentTokens:COMPACTION_SETTINGS.keepRecentTokens};
}

export type TokenCompactionResult = {
  /** `disabled` — флаг выключен; `skipped` — решили не сжимать; `compacted` — сжали;
   *  `deferred` — сжатие отложено до конца хода (см. `defer` в контексте). */
  action: "disabled" | "skipped" | "compacted" | "deferred";
  reason: string;
  tokensBefore?: number;
  tokensAfter?: number | null;
  decision?: CompactionDecision;
};

const stateFor = (key: string): CompactionState => states.get(key) ?? EMPTY_COMPACTION_STATE;

/** Забыть состояние сессии: новый тред — новая история и новый отсчёт. */
export function resetTokenCompaction(key: string): void {
  states.delete(key);
}

/** Только для тестов. */
export function _clearTokenCompactionForTests(): void {
  states.clear();
}

/**
 * Сжать, если пора. Возвращает решение — для журнала и для теста; сбой сжатия
 * не бросает: ход роли не должен падать из-за нашей экономии.
 */
export async function maybeCompactByTokens(
  session: any,
  ctx: {
    key: string;
    label: string;
    provider?: string;
    messageCount: number;
    estimateUnmeasured?: boolean;
    messageLimit?: number;
    now?: number;
    /** Для журнала: где это было (чат/роль/модель), без содержимого. */
    chatId?: string;
    taskId?: string;
    role?: string;
    model?: string;
    /** Модель, которая пишет выжимку; пусто — модель роли. */
    summaryModelRef?: string;
    /** Для тестов: подменить вызов сжатия. */
    compact?: () => Promise<{
      mode: string;
      charsBefore: number;
      charsAfter: number;
      error?: string;
      summaryModel?: string;
      hygiene?: { toolResultsTrimmed: number; thinkingRemoved: number; toolArgsTrimmed: number };
    }>;
    /**
     * Куда отложить обычную компакцию. Аварийную не откладываем никогда: без
     * неё следующий запрос не влезет в окно. Отложенная задача перезапускает
     * ту же проверку в момент вызова, поэтому измерение будет свежим.
     */
    defer?: (run: () => Promise<void>) => void;
    log?: (message: string) => void;
  },
): Promise<TokenCompactionResult> {
  if (!tokenThresholdEnabled()) return { action: "disabled", reason: "flag_off" };
  const log = ctx.log ?? ((message: string) => console.warn(message));
  const parts = measureContextParts(session);
  if (parts.tokens === null && parts.windowTokens && ctx.estimateUnmeasured) {
    parts.tokens = readContextMessages(session).reduce(
      (tokens, message) => tokens + estimateTokens(JSON.stringify(message)), 0,
    );
  }
  if (!parts.windowTokens || parts.tokens === null) {
    return { action: "skipped", reason: "no_measurement" };
  }

  const budget = configuredContextBudget(parts);

  // Ревизия контекста — число сообщений: новое сообщение владельца меняет
  // историю, значит и блокировка «сжатие не помогло» снимается. Без этого
  // одна неудача закрывала бы сессию навсегда.
  const revision = Math.max(0, ctx.messageCount);
  const decision = decideCompaction({
    tokens: parts.tokens,
    windowTokens: parts.windowTokens,
    highTokens: budget.highTokens,
    lowTokens: budget.lowTokens,
    safeInputTokens: budget.safeInputTokens,
    messages: ctx.messageCount,
    messageLimit: ctx.messageLimit ?? 50,
    forecastTokens: DEFAULT_RESERVE_TOOL_CALL_TOKENS,
    state: { ...stateFor(ctx.key), revision },
    now: ctx.now ?? Date.now(),
  });

  if (decision.action === "skip") {
    if (decision.blocker) log(`[compact] ${ctx.label}: не сжимаем — ${decision.blocker}`);
    return { action: "skipped", reason: decision.reason, decision, tokensBefore: parts.tokens };
  }

  // Обычную компакцию (порог токенов или лимит реплик) можно отложить на конец
  // хода: ответ не должен ждать выжимки (владелец 02.12.2026 — из-за этого ход
  // занимал 15–21 с, из них 12–19 с была чужая работа). Аварийную не откладываем
  // никогда: именно она делает так, что следующий запрос влезает в окно.
  if (decision.action === "compact" && ctx.defer) {
    const deferred = { ...ctx, defer: undefined, now: undefined };
    ctx.defer(async () => {
      await maybeCompactByTokens(session, { ...deferred, messageCount: contextMessageCount(session) });
    });
    log(`[compact] ${ctx.label}: ${decision.reason} — сжатие отложено до конца хода.`);
    return { action: "deferred", reason: decision.reason, decision, tokensBefore: parts.tokens };
  }

  const startedAt = Date.now();
  // Транзакция (MAK-162): фиксируем ревизию и прежнее представление ДО сжатия.
  // Иначе нельзя ни заметить параллельное сжатие, ни вернуть рабочее
  // представление, если новое не прошло проверку.
  const transaction = beginCompaction(session, {
    sessionKey: ctx.key,
    engine: "model",
    chatId: ctx.chatId ?? null,
    taskId: ctx.taskId ?? null,
    role: ctx.role ?? null,
    policyVersion: "context-minimum-2026-11-30",
  });
  // Кандидат сжимаем тем же безопасным путём, что и раньше: он умеет и
  // штатную выжимку, и локальный урез, и не бросает на «нечего сжимать».
  let outcome: {
    mode: string;
    charsBefore: number;
    charsAfter: number;
    error?: string;
    summaryModel?: string;
    hygiene?: { toolResultsTrimmed: number; thinkingRemoved: number; toolArgsTrimmed: number; edited?: number };
  };
  try {
    outcome = ctx.compact
      ? await ctx.compact()
      : await compactSessionSafely(session, {
          label: ctx.label,
          provider: ctx.provider,
          log,
          // Модель выжимки: явная настройка главнее модели роли (владелец 08.12.2026).
          modelRef: ctx.summaryModelRef ?? (configuredSummaryModel() || undefined),
        });
  } catch (error) {
    outcome = {
      mode: "failed",
      charsBefore: 0,
      charsAfter: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const compressed = outcome.mode === "compacted" || outcome.mode === "fallback";
  // Проверка и применение. Сводку и границу берём из ветки: их поставил сам
  // движок сжатия, а нам нужны для валидации и для отката.
  const applied = previousRepresentation(session);
  let verdict: { status: "applied" | "conflict" | "invalid" | "skipped"; issues: string[] } = {
    status: "skipped",
    issues: [],
  };
  // Нужен снаружи блока: по нему в журнал пишется «сводку обрезали».
  let committedSummaryTrimmed = false;
  if (compressed && applied) {
    const committed = commitCompaction(session, transaction, {
      summary: applied.summary,
      firstKeptEntryId: applied.firstKeptEntryId,
      budgetTokens: budget.safeInputTokens,
      tokensAfter: null,
    });
    committedSummaryTrimmed = Boolean(committed.summaryTrimmed);
    verdict = { status: committed.status, issues: committed.issues };
    if (committed.status !== "applied") {
      // Не прошло проверку или контекст успели сжать параллельно — возвращаем
      // прежнее представление. Внешние действия инструментов это не отменяет.
      rollbackCompaction(session, transaction, committed.issues.join("; ") || committed.status);
    }
  } else if (compressed) {
    rollbackCompaction(session, transaction, "после сжатия нет представления");
    verdict = { status: "invalid", issues: ["после сжатия нет представления"] };
  }
  const after = measureContextParts(session);
  const success = compressed && verdict.status === "applied";
  const state = recordCompaction(stateFor(ctx.key), {
    ok: success,
    tokensAfter: after.tokens ?? 0,
    now: ctx.now ?? Date.now(),
    revision,
  });
  states.set(ctx.key, state);

  // Журнал смысла (владелец 02.12.2026): сводка, которую модель написала по
  // истории, остаётся в chat_essence. Сжатие пересказывает историю и теряет
  // причины решений — журнал их держит и переживает следующие сжатия.
  if (success && applied?.summary && ctx.chatId && ctx.role) {
    appendEssence({
      chatId: ctx.chatId,
      roleId: ctx.role,
      sessionId: ctx.key,
      source: "compaction",
      reason: decision.reason,
      summary: applied.summary,
      messagesCovered: revision,
      tokensBefore: parts.tokens,
      tokensAfter: after.tokens ?? null,
    });
  }

  // Журнал решений (MAK-154): числа и коды, без содержимого сообщений.
  recordCompactionDecision({
    sessionId: ctx.key,
    chatId: ctx.chatId ?? null,
    taskId: ctx.taskId ?? null,
    role: ctx.role ?? null,
    model: ctx.model ?? null,
    provider: ctx.provider ?? null,
    mode: outcome.mode === "compacted" ? "model" : outcome.mode === "fallback" ? "local" : "skipped",
    reason: decision.reason,
    outcome: success ? "ok" : "failed",
    errorCode: outcome.error ?? null,
    tokensBefore: parts.tokens,
    tokensAfter: after.tokens,
    inputChars: outcome.charsBefore || null,
    summaryChars: outcome.charsAfter || null,
    durationMs: (ctx.now ?? Date.now()) - startedAt,
    contextRevision: revision,
    messagesBefore: ctx.messageCount,
    summaryModel: outcome.summaryModel ?? null,
    trimmedToolResults: outcome.hygiene?.toolResultsTrimmed ?? null,
    trimmedThinking: outcome.hygiene?.thinkingRemoved ?? null,
    trimmedToolArgs: outcome.hygiene?.toolArgsTrimmed ?? null,
    // Вердикт — то, чего раньше не хватало: успех применения, откат проверки,
    // конфликт ревизии или провал модели. Без него «failed» ничего не объяснял.
    verdict: success
      ? (committedSummaryTrimmed ? "applied_summary_clamped" : verdict.status)
      : verdict.status !== "skipped"
        ? verdict.status
        : outcome.error
          ? "model_failed"
          : "nothing_to_compact",
    errorDetail: outcome.error ?? (verdict.issues.length ? verdict.issues.join("; ") : null),
  });
  log(
    `[compact] ${ctx.label}: ${decision.reason} — ${parts.tokens} → ${after.tokens ?? "?"} токенов, ` +
      `режим ${outcome.mode}${outcome.error ? `, ошибка: ${outcome.error}` : ""}`,
  );
  return {
    action: success ? "compacted" : "skipped",
    reason: success
      ? decision.reason
      : verdict.status === "conflict"
        ? "revision_conflict"
        : verdict.status === "invalid"
          ? "compact_invalid"
          : outcome.error
            ? "compact_failed"
            : "nothing_to_compact",
    tokensBefore: parts.tokens,
    tokensAfter: after.tokens,
    decision,
  };
}
