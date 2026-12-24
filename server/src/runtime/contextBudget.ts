// Бюджет истории в контексте роли (этап 1 плана, MAK-155, 30.11.2026).
//
// Формула из плана владельца:
//
//   бюджет истории = окно модели
//                  − системные инструкции
//                  − схемы инструментов
//                  − память и прочие обязательные входные данные
//                  − резерв генерации
//                  − резерв следующего вызова инструментов
//                  − запас на погрешность подсчёта
//
// Здесь только арифметика и никакой сборки промпта: считает тот, кто знает
// окно модели и объём частей. Второй оценщик токенов не заводим — оценка
// берётся из runtime/startContext.ts (estimateTokens), она уже консервативная
// для кириллицы.
//
// Что важно и проверяется тестом:
//   • один компонент считается один раз; сумма частей равна окну;
//   • обязательные слои не «поджимаются» молча: не помещаются — fits=false и
//     причина, а не заведомо некорректный запрос;
//   • high — процент полного окна, но не выше безопасного входного бюджета
//     (обязательное + история): иначе порог срабатывал бы, когда уже поздно;
//   • low — цель, а не гарантия достижимости; lowReachable показывает, влезает
//     ли обязательное под цель, чтобы причина была видна, а не спрятана.

/** Резерв под ответ модели: Pi по умолчанию держит 4 096 токенов. */
export const DEFAULT_RESERVE_OUTPUT_TOKENS = 4_096;

/**
 * Резерв под следующий вызов инструмента: результат одного вызова (предел
 * 16 000 символов ≈ 5k токенов) плюс разметка вызова. Меньше держать нельзя:
 * роль, вызвавшая инструмент, должна влезть вместе с результатом.
 */
export const DEFAULT_RESERVE_TOOL_CALL_TOKENS = 8_000;

/** Запас на погрешность оценки: оценка консервативная, но не точная. */
export const DEFAULT_SAFETY_RATIO = 0.05;

/** Доля полного окна, после которой обычная компакция уместна. */
export const DEFAULT_HIGH_PCT = 60;

/** Целевой размер после компакции. */
export const DEFAULT_LOW_PCT = 35;

export type ContextBudgetInput = {
  /** Окно модели в токенах. */
  windowTokens: number;
  /** Системные инструкции роли (L0). */
  systemTokens: number;
  /** Схемы активных инструментов. */
  toolsTokens: number;
  /** Память и прочее обязательное, кроме system/tools. */
  memoryTokens?: number;
  reserveOutputTokens?: number;
  reserveToolCallTokens?: number;
  /** Доля окна на погрешность подсчёта. */
  safetyRatio?: number;
  /** Запас в токенах важнее доли, если задан. */
  safetyTokens?: number;
  highPct?: number;
  lowPct?: number;
};

export type ContextBudget = {
  windowTokens: number;
  /** Обязательные слои: инструкции + схемы + память. Сжимать нельзя. */
  mandatoryTokens: number;
  reserveOutputTokens: number;
  reserveToolCallTokens: number;
  safetyTokens: number;
  /** Сколько остаётся собственно истории. 0 — обязательное не помещается. */
  historyBudgetTokens: number;
  /** Безопасный вход: обязательное + история. Выше этого порог не поднимаем. */
  safeInputTokens: number;
  /** Порог обычной компакции. */
  highTokens: number;
  /** Целевой размер после компакции. */
  lowTokens: number;
  /** Цель low как процент окна — до ограничений. */
  lowTargetTokens: number;
  /** Влезает ли обязательное под цель low. */
  lowReachable: boolean;
  fits: boolean;
  /** Почему не влезает — для журнала и блокера. */
  reason?: string;
};

const clampPct = (value: number | undefined, fallback: number): number => {
  const pct = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(100, Math.max(0, pct));
};

const atLeastZero = (value: number | undefined, fallback: number): number => {
  const n = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.max(0, Math.round(n));
};

/** Счёт бюджета. Чистая функция: одна и та же настройка — один и тот же ответ. */
export function computeContextBudget(input: ContextBudgetInput): ContextBudget {
  const windowTokens = Math.max(0, Math.round(input.windowTokens));
  const mandatoryTokens = Math.max(
    0,
    Math.round(input.systemTokens) + Math.round(input.toolsTokens) + Math.round(input.memoryTokens ?? 0),
  );
  const reserveOutputTokens = atLeastZero(input.reserveOutputTokens, DEFAULT_RESERVE_OUTPUT_TOKENS);
  const reserveToolCallTokens = atLeastZero(input.reserveToolCallTokens, DEFAULT_RESERVE_TOOL_CALL_TOKENS);
  const safetyRatio = Math.max(0, input.safetyRatio ?? DEFAULT_SAFETY_RATIO);
  const safetyTokens = atLeastZero(input.safetyTokens, Math.ceil(windowTokens * safetyRatio));

  const available = windowTokens - mandatoryTokens - reserveOutputTokens - reserveToolCallTokens - safetyTokens;
  const historyBudgetTokens = Math.max(0, available);
  const safeInputTokens = mandatoryTokens + historyBudgetTokens;

  const highPct = clampPct(input.highPct, DEFAULT_HIGH_PCT);
  const lowPct = clampPct(input.lowPct, DEFAULT_LOW_PCT);
  const lowTargetTokens = Math.floor((windowTokens * lowPct) / 100);
  const highTokens = Math.min(Math.floor((windowTokens * highPct) / 100), safeInputTokens);
  const lowTokens = Math.max(0, Math.min(lowTargetTokens, highTokens));

  if (available <= 0) {
    return {
      windowTokens,
      mandatoryTokens,
      reserveOutputTokens,
      reserveToolCallTokens,
      safetyTokens,
      historyBudgetTokens: 0,
      safeInputTokens,
      highTokens,
      lowTokens: 0,
      lowTargetTokens,
      lowReachable: false,
      fits: false,
      reason:
        `обязательные слои и резервы больше окна: нужно ${mandatoryTokens + reserveOutputTokens + reserveToolCallTokens + safetyTokens} ` +
        `токенов при окне ${windowTokens}`,
    };
  }

  return {
    windowTokens,
    mandatoryTokens,
    reserveOutputTokens,
    reserveToolCallTokens,
    safetyTokens,
    historyBudgetTokens,
    safeInputTokens,
    highTokens,
    lowTokens,
    lowTargetTokens,
    lowReachable: mandatoryTokens < lowTargetTokens,
    fits: true,
  };
}
