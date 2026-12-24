// Каталог моделей: цена, контекст, дата знаний — из models.dev, в БД.
//
// Владелец 02.12.2026: синк должен идти с первоисточника, а не через Hermes,
// и список моделей не должен поднимать агента (иначе в его приложении
// копятся пустые сессии).
import { beforeAll, describe, expect, it } from "vitest";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import {
  catalogIsStale,
  countCatalogRows,
  lastSync,
  listModelCatalog,
  parseModelsDev,
  syncModelCatalog,
} from "../src/runtime/modelCatalogSync.js";

const PAYLOAD = {
  deepseek: {
    id: "deepseek",
    name: "DeepSeek",
    models: {
      "deepseek-v4-pro": {
        id: "deepseek-v4-pro",
        name: "DeepSeek V4 Pro",
        reasoning: true,
        tool_call: true,
        release_date: "2026-08-13",
        knowledge: "2026-06-01",
        limit: { context: 1048576, output: 393216 },
        cost: { input: 0.66, output: 1.98, cache_read: 0.022 },
        modalities: { input: ["text"], output: ["text"] },
      },
      broken: null,
    },
  },
  "no-models": { id: "no-models", name: "Пустой", models: null },
};

const okFetch = (payload: unknown): typeof fetch =>
  (async () => new Response(JSON.stringify(payload), { status: 200 })) as unknown as typeof fetch;

beforeAll(() => {
  migrate();
  runMigrations();
});

describe("parseModelsDev", () => {
  it("достаёт цену, контекст, дату знаний и возможности; мусор пропускает", () => {
    const rows = parseModelsDev(PAYLOAD);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider: "deepseek",
      model_id: "deepseek-v4-pro",
      context_window: 1048576,
      max_output: 393216,
      cost_input: 0.66,
      cost_output: 1.98,
      cost_cache_read: 0.022,
      knowledge_cutoff: "2026-06-01",
      release_date: "2026-08-13",
      reasoning: true,
      tool_call: true,
    });
    expect(JSON.parse(rows[0].modalities ?? "{}")).toEqual({ input: ["text"], output: ["text"] });
  });

  it("на пустом или чужом ответе — пустой список, а не падение", () => {
    expect(parseModelsDev(null)).toEqual([]);
    expect(parseModelsDev("не каталог")).toEqual([]);
    expect(parseModelsDev({ x: { models: {} } })).toEqual([]);
  });
});

describe("syncModelCatalog", () => {
  it("пишет каталог в БД и не ходит в сеть повторно, пока свежий", async () => {
    const first = await syncModelCatalog({ force: true, fetcher: okFetch(PAYLOAD) });
    expect(first.synced).toBe(true);
    expect(first.models).toBe(1);
    expect(countCatalogRows()).toBe(1);
    expect(catalogIsStale()).toBe(false);

    let calls = 0;
    const counting = (async () => {
      calls += 1;
      return new Response(JSON.stringify(PAYLOAD), { status: 200 });
    }) as unknown as typeof fetch;
    const second = await syncModelCatalog({ fetcher: counting });
    expect(second.synced).toBe(false);
    expect(calls).toBe(0);
  });

  it("обновляет существующую строку, а не плодит дубли", async () => {
    const changed = JSON.parse(JSON.stringify(PAYLOAD));
    changed.deepseek.models["deepseek-v4-pro"].cost.input = 0.5;
    changed.deepseek.models["deepseek-v4-pro"].knowledge = "2026-09-01";
    const result = await syncModelCatalog({ force: true, fetcher: okFetch(changed) });
    expect(result.synced).toBe(true);
    expect(countCatalogRows()).toBe(1);
    const rows = listModelCatalog({ provider: "deepseek" });
    expect(rows[0].cost_input).toBe(0.5);
    expect(rows[0].knowledge_cutoff).toBe("2026-09-01");
  });

  it("сбой сети не стирает прежний каталог и записывает причину", async () => {
    const failing = (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch;
    const result = await syncModelCatalog({ force: true, fetcher: failing });
    expect(result.synced).toBe(false);
    expect(result.error).toContain("503");
    expect(countCatalogRows()).toBe(1);
    expect(lastSync().error).toContain("503");
  });

  it("поиск по каталогу фильтрует по провайдеру и строке", () => {
    expect(listModelCatalog({ query: "v4-pro" })).toHaveLength(1);
    expect(listModelCatalog({ query: "нет-такой" })).toHaveLength(0);
    expect(listModelCatalog({ provider: "other" })).toHaveLength(0);
  });
});
