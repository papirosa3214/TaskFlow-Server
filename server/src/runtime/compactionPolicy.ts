// Политика сжатия контекста: когда сжимать и когда не сжимать (MAK-156,
// этап 3 плана, 30.11.2026).
//
// Сейчас единственный ограничитель — число сообщений (50, compactionFallback).
// Окно модели бывает огромным, поэтому сжатие не срабатывает, пока сессия не
// раздуется в сотни реплик, и роль платит за историю каждый ход. Здесь решение
// по токенам фактически собираемого запроса.
//
// Правила (из плана владельца, с оговоркой «нижний порог — цель, а не гарантия»):
//   1. tokens >= high — обычная компакция;
//   2. прогноз следующего запроса не влезает в безопасный вход — АВАРИЙНАЯ
//      компакция независимо от числа сообщений и cooldown: иначе ход упадёт;
//   3. число сообщений сверх лимита — ограничитель частоты для обычного
//      случая, а не условие аварийной защиты;
//   4. ниже low без другой причины — не сжимаем (гистерезис: иначе сжатие
//      срабатывает каждый ход и платит вдвое);
//   5. сжатие не помогло на той же ревизии контекста и попытки кончились —
//      возвращаем блокер, а не крутим бесконечный цикл.
//
// Один владелец операции: Pi тоже умеет сжимать по своим настройкам. Если
// порогами владеет сервер, Pi на этой сессии сжимать не должен — иначе одна
// ревизия сжимается дважды и оба результата конфликтуют.

export type CompactionAction = "compact" | "emergency" | "skip";

export type CompactionReason =
  | "high_threshold"
  | "message_limit"
  | "emergency_budget"
  | "below_low"
  | "cooldown"
  | "unchanged_revision"
  | "attempts_exhausted"
  | "within_budget";

/** Состояние гистерезиса и повторов — живёт в сессии, а не в модуле. */
export type CompactionState = {
  /** Сколько токенов было занято в момент последней компакции. */
  lastCompactionTokens: number | null;
  /** Когда она была (мс). */
  lastCompactionAt: number | null;
  /** Ревизия контекста: растёт с каждым новым сообщением. */
  revision: number;
  /** Неудачных попыток сжатия на текущей ревизии. */
  failedAttempts: number;
  /** Ревизия, на которой попытки кончились. */
  blockedRevision: number | null;
};

export const EMPTY_COMPACTION_STATE: CompactionState = {
  lastCompactionTokens: null,
  lastCompactionAt: null,
  revision: 0,
  failedAttempts: 0,
  blockedRevision: null,
};

/** Между обычными сжатиями не меньше минуты — иначе кэш провайдера не отбить. */
export const DEFAULT_COOLDOWN_MS = 60_000;

/** Больше двух повторов на одной ревизии бессмысленно: контекст тот же. */
export const DEFAULT_MAX_FAILED_ATTEMPTS = 2;

export type CompactionDecisionInput = {
  /** Фактически занято токенов. */
  tokens: number;
  /** Окно модели. */
  windowTokens: number;
  /** Порог обычной компакции (из contextBudget). */
  highTokens: number;
  /** Целевой размер после компакции. */
  lowTokens: number;
  /** Безопасный вход: больше этого отправлять нельзя. */
  safeInputTokens: number;
  /** Сообщений в контексте и лимит по числу (ограничитель частоты). */
  messages: number;
  messageLimit: number;
  state: CompactionState;
  now: number;
  cooldownMs?: number;
  maxFailedAttempts?: number;
  /** Сколько нужно на следующий вызов инструмента — для прогноза. */
  forecastTokens?: number;
};

export type CompactionDecision = {
  action: CompactionAction;
  reason: CompactionReason;
  /** До какого размера сжимаем; для skip — не задано. */
  targetTokens?: number;
  /** Человеку и в журнал: почему не сжимаем вовсе. */
  blocker?: string;
};

/**
 * Решение о сжатии. Чистая функция: одинаковый вход — одинаковый ответ,
 * поэтому её поведение можно проверить тестом целиком.
 */
export function decideCompaction(input: CompactionDecisionInput): CompactionDecision {
  const cooldownMs = Math.max(0, input.cooldownMs ?? DEFAULT_COOLDOWN_MS);
  const maxAttempts = Math.max(0, input.maxFailedAttempts ?? DEFAULT_MAX_FAILED_ATTEMPTS);
  const target = Math.max(0, Math.min(input.lowTokens, input.highTokens));
  const forecast = Math.max(0, input.forecastTokens ?? 0);
  const state = input.state;

  // Попытки на этой ревизии исчерпаны: дальше только шум и потеря времени.
  if (state.blockedRevision === state.revision) {
    return {
      action: "skip",
      reason: "attempts_exhausted",
      blocker:
        `сжатие уже не помогло на ревизии ${state.revision} (попыток ${state.failedAttempts}); ` +
        `нужен внешний шаг: сократить задачу, сменить модель или разбить ход`,
    };
  }

  // Аварийный режим: следующий запрос не влезет. Ни число сообщений, ни
  // cooldown здесь не аргумент — ход просто упадёт.
  if (input.tokens + forecast > input.safeInputTokens) {
    return { action: "emergency", reason: "emergency_budget", targetTokens: target };
  }

  const cooling = state.lastCompactionAt !== null && input.now - state.lastCompactionAt < cooldownMs;
  const grew = state.lastCompactionTokens === null || input.tokens > state.lastCompactionTokens;

  if (input.tokens >= input.highTokens) {
    // Порог пройден, но сразу после сжатия рост может быть тем же объёмом
    // разметки: не сжимаем, пока не подросло и не прошёл cooldown.
    if (cooling && !grew) {
      return { action: "skip", reason: "cooldown" };
    }
    return { action: "compact", reason: "high_threshold", targetTokens: target };
  }

  if (input.messages > input.messageLimit) {
    if (cooling && !grew) {
      return { action: "skip", reason: "cooldown" };
    }
    // Ограничитель частоты: история длинная по числу реплик, даже если токенов
    // немного. Ниже целевого размера не сжимаем — иначе сжатие ради нуля.
    if (input.tokens <= input.lowTokens) {
      return { action: "skip", reason: "below_low" };
    }
    return { action: "compact", reason: "message_limit", targetTokens: target };
  }

  if (input.tokens <= input.lowTokens) {
    return { action: "skip", reason: "below_low" };
  }

  return { action: "skip", reason: "within_budget" };
}

/** Учесть исход сжатия: обновляет гистерезис и счётчик повторов. */
export function recordCompaction(
  state: CompactionState,
  outcome: { ok: boolean; tokensAfter: number; now: number; revision: number; maxFailedAttempts?: number },
): CompactionState {
  const maxAttempts = Math.max(0, outcome.maxFailedAttempts ?? DEFAULT_MAX_FAILED_ATTEMPTS);
  if (outcome.ok) {
    return {
      lastCompactionTokens: outcome.tokensAfter,
      lastCompactionAt: outcome.now,
      revision: outcome.revision,
      failedAttempts: 0,
      blockedRevision: null,
    };
  }
  const failedAttempts = state.failedAttempts + 1;
  return {
    ...state,
    revision: outcome.revision,
    failedAttempts,
    // Попытки считаются как «разрешённые проходы»: потратили все — на этой
    // ревизии больше не пробуем. Новая ревизия (новое сообщение) снимает блок.
    blockedRevision: failedAttempts >= maxAttempts ? outcome.revision : state.blockedRevision,
  };
}

/**
 * Кто владеет операцией сжатия. Сервер включает пороги — Pi на этой сессии
 * сжимать не должен: две компакции одной ревизии дают конфликт и двойной
 * расход токенов.
 */
export function piMayCompact(serverOwnsThresholds: boolean): boolean {
  return !serverOwnsThresholds;
}
