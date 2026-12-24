import db from "../db.js";

/**
 * Ротация таблицы model_usage — счётчика расхода моделей.
 *
 * Зачем (24.10.2026, аудит качества данных): таблица растёт без ротации.
 * В живой базе на 24.10.2026 — 63 219 строк при ~5 000 новых в сутки
 * (это самая большая таблица базы, 9,3 МБ). Через год — около 1,8 млн строк.
 *
 * Что можно чистить без потерь: читает эту таблицу только
 * lib/modelUsage.ts, и окно там максимум 30 дней (today / week / month).
 * Всё, что старше 30 дней, не попадает ни в один отчёт.
 *
 * ⚠️ Про trackingSince. Отчёт отдаёт `trackingSince` — с какого момента
 * ведётся учёт (минимальный occurred_at). Если удалить самые старые строки,
 * «учёт с» сдвинется и владелец увидит неверную дату начала. Поэтому
 * самая ранняя строка КАЖДЫЙ пары (provider, model) остаётся навсегда:
 * дата начала по каждой модели сохраняется, а объём уходит.
 *
 * Что удаляется: строки старше срока, у которых есть более поздняя строка
 * той же пары (provider, model).
 */
export const MODEL_USAGE_RETENTION_DAYS = 30;

/** Как часто чистить счётчик расхода. Раз в сутки — запись идёт ~5000/сутки. */
export const MODEL_USAGE_ROTATION_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Периодическая чистка счётчика расхода моделей.
 *
 * Ротация идёт в фоне процесса сервера — по тем же правилам, что и остальная
 * автоматика (INDEX.md, «Правило приборов и сторожей»): никаких внешних
 * cron'ов и таймеров, всё внутри TaskFlow.
 *
 * Возвращает функцию остановки — её вешает сервер на onClose.
 */
export function startModelUsageRetention(
  intervalMs = MODEL_USAGE_ROTATION_INTERVAL_MS,
  retentionDays = MODEL_USAGE_RETENTION_DAYS,
): () => void {
  const чистка = () => {
    try {
      const удалено = pruneModelUsage(retentionDays);
      if (удалено > 0) {
        console.log(`[model-usage] удалено протухших строк счётчика: ${удалено}`);
      }
    } catch (error) {
      console.warn(
        "[model-usage] чистка не прошла:",
        error instanceof Error ? error.message : error,
      );
    }
  };
  чистка();
  const timer = setInterval(чистка, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * Свернуть в `model_usage_daily` всё, что старше окна отчёта (владелец
 * 05.12.2026: «чтобы цифры не пропадали»). Идёт ДО удаления: сумма остаётся
 * в базе, а сырые строки можно чистить.
 *
 * Набор строк для свёртки — ровно тот, что пойдёт под нож (все старше окна,
 * у которых есть более поздняя строка той же пары): самую раннюю строку пары
 * ротация не трогает, поэтому и в свёртку она не попадает дважды. Свёртка и
 * удаление идут одной транзакцией — если упадёт удаление, откатится и сводка,
 * иначе следующий прогон прибавил бы те же суммы повторно.
 */
export function rollupModelUsage(retentionDays = MODEL_USAGE_RETENTION_DAYS): number {
  const days = Math.max(1, Math.round(retentionDays));
  const info = db
    .prepare(
      `INSERT INTO model_usage_daily
         (day, provider, model, source, turns, input_tokens, output_tokens,
          cache_read, cache_write, cost_usd, updated_at)
       SELECT date(occurred_at,'+3 hours') AS day, provider, model, source,
              COUNT(*), SUM(input_tokens), SUM(output_tokens),
              SUM(cache_read), SUM(cache_write),
              COALESCE(SUM(estimated_cost_usd), 0), datetime('now')
         FROM model_usage
        WHERE occurred_at < datetime('now', ?)
          AND EXISTS (
            SELECT 1 FROM model_usage newer
             WHERE newer.provider = model_usage.provider
               AND newer.model = model_usage.model
               AND newer.occurred_at > model_usage.occurred_at
          )
        GROUP BY day, provider, model, source
       ON CONFLICT(day, provider, model, source) DO UPDATE SET
         turns = turns + excluded.turns,
         input_tokens = input_tokens + excluded.input_tokens,
         output_tokens = output_tokens + excluded.output_tokens,
         cache_read = cache_read + excluded.cache_read,
         cache_write = cache_write + excluded.cache_write,
         cost_usd = cost_usd + excluded.cost_usd,
         updated_at = datetime('now')`,
    )
    .run(`-${days} days`);
  return info.changes;
}

/** Удалить протухшие строки счётчика. Возвращает число удалённых. */
export function pruneModelUsage(retentionDays = MODEL_USAGE_RETENTION_DAYS): number {
  const days = Math.max(1, Math.round(retentionDays));
  return db.transaction(() => {
    // Сначала свёртка: иначе удаление уносит историю без остатка. Обе операции
    // в одной транзакции — сводка и чистка либо обе, либо ни одной.
    try {
      rollupModelUsage(days);
    } catch (error) {
      console.warn(
        "[model-usage] свёртка не прошла, чистка отложена:",
        error instanceof Error ? error.message : error,
      );
      return 0;
    }
    // «Есть более поздняя строка той же пары» — та самая, что позволяет не
    // трогать первую запись по каждой паре.
    const info = db
      .prepare(
        `DELETE FROM model_usage
          WHERE occurred_at < datetime('now', ?)
            AND EXISTS (
              SELECT 1 FROM model_usage newer
               WHERE newer.provider = model_usage.provider
                 AND newer.model = model_usage.model
                 AND newer.occurred_at > model_usage.occurred_at
            )`,
      )
      .run(`-${days} days`);
    return info.changes;
  })();
}
