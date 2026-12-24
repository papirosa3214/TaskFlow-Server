// Каталог моделей TaskFlow: цена, окно контекста, дата знаний, возможности.
//
// Владелец 02.12.2026: «синк не с Гермеса, а с первоисточника». Источник —
// https://models.dev/api.json, тот же, откуда данные берёт Hermes
// (agent/models_dev.py:27). Один HTTP-запрос на весь каталог: ни процесса
// агента, ни ACP-сессии. Раньше список моделей внешнего агента получали,
// поднимая его и открывая сессию, — от этого в приложении агента копились
// пустые сессии.
//
// Метрики, которые кладём в базу: стоимость за миллион токенов (input,
// output, cache_read), окно контекста и потолок вывода, дата отсечки знаний
// (`knowledge` в models.dev), дата релиза, reasoning/tool_call, модальности.
import db from "../db.js";

export const MODELS_DEV_URL = "https://models.dev/api.json";
/** Как часто перечитывать первоисточник без явного запроса. */
export const SYNC_TTL_MS = 24 * 60 * 60 * 1000;

export type CatalogRow = {
  provider: string;
  model_id: string;
  title: string;
  context_window: number | null;
  max_output: number | null;
  cost_input: number | null;
  cost_output: number | null;
  cost_cache_read: number | null;
  knowledge_cutoff: string | null;
  release_date: string | null;
  reasoning: boolean;
  tool_call: boolean;
  modalities: string | null;
};

export type SyncResult = {
  synced: boolean;
  models: number;
  at: string | null;
  error?: string;
};

/** Строка из БД: флаги лежат числами 0/1, наружу отдаём булевыми. */
type CatalogDbRow = Omit<CatalogRow, "reasoning" | "tool_call"> & {
  reasoning: number;
  tool_call: number;
};

const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const str = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

/**
 * Разобрать ответ models.dev в строки каталога. Чистая функция: ошибочные
 * записи пропускаем, а не роняем весь синк — каталог приходит из сети, и один
 * кривой провайдер не должен стоить всей таблицы.
 */
export function parseModelsDev(payload: unknown): CatalogRow[] {
  if (!payload || typeof payload !== "object") return [];
  const rows: CatalogRow[] = [];
  for (const [providerKey, providerRaw] of Object.entries(payload as Record<string, unknown>)) {
    if (!providerRaw || typeof providerRaw !== "object") continue;
    const provider = providerRaw as Record<string, unknown>;
    const providerId = str(provider.id) ?? providerKey;
    const models = provider.models;
    if (!models || typeof models !== "object") continue;
    for (const [modelKey, modelRaw] of Object.entries(models as Record<string, unknown>)) {
      if (!modelRaw || typeof modelRaw !== "object") continue;
      const model = modelRaw as Record<string, unknown>;
      const modelId = str(model.id) ?? modelKey;
      if (!modelId) continue;
      const cost = (model.cost ?? {}) as Record<string, unknown>;
      const limit = (model.limit ?? {}) as Record<string, unknown>;
      const modalities = model.modalities as Record<string, unknown> | undefined;
      const input = Array.isArray(modalities?.input) ? modalities!.input as string[] : [];
      const output = Array.isArray(modalities?.output) ? modalities!.output as string[] : [];
      rows.push({
        provider: providerId,
        model_id: modelId,
        title: str(model.name) ?? modelId,
        context_window: num(limit.context),
        max_output: num(limit.output),
        cost_input: num(cost.input),
        cost_output: num(cost.output),
        cost_cache_read: num(cost.cache_read),
        // models.dev отдаёт дату отсечки знаний; у части моделей её нет — null,
        // а не пустая строка, иначе в UI рисовался бы пустой бейдж.
        knowledge_cutoff: str(model.knowledge),
        release_date: str(model.release_date),
        reasoning: model.reasoning === true,
        tool_call: model.tool_call === true,
        modalities: input.length || output.length ? JSON.stringify({ input, output }) : null,
      });
    }
  }
  return rows;
}

function writeSyncState(at: string | null, models: number, error: string | null): void {
  db.prepare(
    `INSERT INTO model_catalog_sync(id, synced_at, source, models, error)
     VALUES (1, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       synced_at = excluded.synced_at,
       source = excluded.source,
       models = excluded.models,
       error = excluded.error`,
  ).run(at, MODELS_DEV_URL, models, error);
}

export function lastSync(): { at: string | null; models: number; error: string | null } {
  try {
    const row = db
      .prepare("SELECT synced_at, models, error FROM model_catalog_sync WHERE id = 1")
      .get() as { synced_at: string | null; models: number; error: string | null } | undefined;
    if (!row) return { at: null, models: 0, error: null };
    return { at: row.synced_at, models: row.models, error: row.error };
  } catch {
    return { at: null, models: 0, error: null };
  }
}

/** Пора ли обновлять каталог: пусто или старше суток. */
export function catalogIsStale(now = Date.now()): boolean {
  const row = lastSync();
  if (!row.at) return true;
  const at = Date.parse(row.at.includes("T") ? row.at : row.at.replace(" ", "T") + "Z");
  if (!Number.isFinite(at)) return true;
  return now - at > SYNC_TTL_MS;
}

export function countCatalogRows(): number {
  try {
    const row = db.prepare("SELECT COUNT(*) AS c FROM model_catalog").get() as { c: number };
    return row.c;
  } catch {
    return 0;
  }
}

/**
 * Скачать каталог и записать в БД. Без force — только если данные устарели:
 * вызывается и по кнопке (force), и в фоне при старте.
 */
export async function syncModelCatalog(options: {
  force?: boolean;
  url?: string;
  timeoutMs?: number;
  fetcher?: typeof fetch;
  now?: number;
} = {}): Promise<SyncResult> {
  if (!options.force && countCatalogRows() > 0 && !catalogIsStale(options.now ?? Date.now())) {
    const row = lastSync();
    return { synced: false, models: countCatalogRows(), at: row.at };
  }
  const url = options.url ?? MODELS_DEV_URL;
  const fetcher = options.fetcher ?? fetch;
  try {
    const response = await fetcher(url, {
      headers: { accept: "application/json", "user-agent": "taskflow-model-catalog" },
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    });
    if (!response.ok) throw new Error(`models.dev ответил ${response.status}`);
    const rows = parseModelsDev(await response.json());
    if (!rows.length) throw new Error("models.dev вернул пустой каталог");
    const upsert = db.prepare(
      `INSERT INTO model_catalog(
         provider, model_id, title, context_window, max_output,
         cost_input, cost_output, cost_cache_read, knowledge_cutoff,
         release_date, reasoning, tool_call, modalities, source, synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'models.dev', datetime('now'))
       ON CONFLICT(provider, model_id) DO UPDATE SET
         title = excluded.title,
         context_window = excluded.context_window,
         max_output = excluded.max_output,
         cost_input = excluded.cost_input,
         cost_output = excluded.cost_output,
         cost_cache_read = excluded.cost_cache_read,
         knowledge_cutoff = excluded.knowledge_cutoff,
         release_date = excluded.release_date,
         reasoning = excluded.reasoning,
         tool_call = excluded.tool_call,
         modalities = excluded.modalities,
         source = excluded.source,
         synced_at = excluded.synced_at`,
    );
    const write = db.transaction((items: CatalogRow[]) => {
      for (const row of items) {
        upsert.run(
          row.provider, row.model_id, row.title, row.context_window, row.max_output,
          row.cost_input, row.cost_output, row.cost_cache_read, row.knowledge_cutoff,
          row.release_date, row.reasoning ? 1 : 0, row.tool_call ? 1 : 0, row.modalities,
        );
      }
    });
    write(rows);
    const at = new Date().toISOString();
    writeSyncState(at, rows.length, null);
    return { synced: true, models: rows.length, at };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeSyncState(lastSync().at, countCatalogRows(), message);
    return { synced: false, models: countCatalogRows(), at: lastSync().at, error: message };
  }
}

/** Прочитать каталог из базы. Никакой сети и никаких процессов агента. */
export function listModelCatalog(filter: {
  provider?: string;
  query?: string;
  limit?: number;
} = {}): CatalogRow[] {
  const limit = Math.min(Math.max(filter.limit ?? 200, 1), 1000);
  const provider = (filter.provider ?? "").trim();
  const query = (filter.query ?? "").trim().toLowerCase();
  const rows = db
    .prepare(
      `SELECT provider, model_id, title, context_window, max_output,
              cost_input, cost_output, cost_cache_read, knowledge_cutoff,
              release_date, reasoning, tool_call, modalities
         FROM model_catalog
        WHERE (? = '' OR provider = ?)
          AND (? = '' OR lower(model_id) LIKE ? OR lower(title) LIKE ?)
        ORDER BY provider, model_id
        LIMIT ?`,
    )
    .all(provider, provider, query, `%${query}%`, `%${query}%`, limit) as CatalogDbRow[];
  return rows.map((row) => ({ ...row, reasoning: row.reasoning === 1, tool_call: row.tool_call === 1 }));
}
