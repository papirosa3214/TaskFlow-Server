import {it, expect} from "vitest";
import {filterByLiveCatalog} from "../src/lib/liveModelCatalog.js";

// 04.11.2026: models.dev держит в провайдере opencode модели, которых шлюз
// Zen уже не обслуживает (mimo-v2.5-free, space-bunny-free, cat-jam-free).
// 06.11.2026: то же в провайдере opencode-go — mimo-v2.5 и mimo-v2.5-pro
// отдают 410 ModelDeprecated, а в выборе модели они продолжали висеть.
// Выбор такой модели в приложении давал ошибку провайдера.
const models = [
  {id: "mimo-v2.5-free", provider: "opencode"},
  {id: "beam-free", provider: "opencode"},
  {id: "mimo-v2.5", provider: "opencode-go"},
  {id: "mimo-v2.6-flash", provider: "opencode-go"},
  {id: "gpt-5.2", provider: "openai"},
];

it("выкидывает модели opencode, которых нет в живом каталоге Zen", () => {
  const out = filterByLiveCatalog(models, new Map([["opencode", new Set(["beam-free"])]]));
  expect(out.map((m) => m.id)).toEqual([
    "beam-free",
    "mimo-v2.5",
    "mimo-v2.6-flash",
    "gpt-5.2",
  ]);
});

it("выкидывает отозванные модели opencode-go", () => {
  const out = filterByLiveCatalog(
    models,
    new Map([["opencode-go", new Set(["mimo-v2.6-flash"])]]),
  );
  expect(out.map((m) => m.id)).toEqual([
    "mimo-v2.5-free",
    "beam-free",
    "mimo-v2.6-flash",
    "gpt-5.2",
  ]);
});

it("фильтрует оба шлюза сразу и не трогает чужих провайдеров", () => {
  const out = filterByLiveCatalog(
    models,
    new Map([
      ["opencode", new Set(["beam-free"])],
      ["opencode-go", new Set(["mimo-v2.6-flash"])],
    ]),
  );
  expect(out.map((m) => m.id)).toEqual(["beam-free", "mimo-v2.6-flash", "gpt-5.2"]);
});

it("каталог одного шлюза не узнали — его модели отдаём как есть", () => {
  const out = filterByLiveCatalog(models, new Map([["opencode", new Set(["beam-free"])]]));
  expect(out.some((m) => m.provider === "opencode-go" && m.id === "mimo-v2.5")).toBe(true);
});

it("не узнали ни одного каталога — отдаём список как есть", () => {
  expect(filterByLiveCatalog(models, new Map())).toEqual(models);
});

import {afterEach, beforeEach, describe, vi} from "vitest";
import {
  _resetLiveCatalogForTests,
  liveGatewayModelIds,
  type LiveGateway,
} from "../src/lib/liveModelCatalog.js";

describe("живые каталоги провайдеров (22.12.2026)", () => {
  beforeEach(() => _resetLiveCatalogForTests());
  afterEach(() => {
    vi.unstubAllGlobals();
    _resetLiveCatalogForTests();
  });

  it("выкидывает отозванные модели xai и minimax", () => {
    const list = [
      {id: "grok-4.7", provider: "xai"},
      {id: "grok-4.3", provider: "xai"},
      {id: "MiniMax-M4", provider: "minimax"},
      {id: "MiniMax-M2", provider: "minimax"},
      {id: "gpt-6.2-sol", provider: "openai-codex"},
    ];
    const live = new Map<LiveGateway, Set<string>>([
      ["xai", new Set(["grok-4.7"])],
      ["minimax", new Set(["MiniMax-M4"])],
    ]);
    expect(filterByLiveCatalog(list, live).map((m) => m.id)).toEqual([
      "grok-4.7",
      "MiniMax-M4",
      "gpt-6.2-sol",
    ]);
  });

  it("передаёт ключ в /models xai и minimax, публичные шлюзы без ключа", async () => {
    const calls: Array<{url: string; auth?: string}> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: {headers?: Record<string, string>}) => {
      const url = String(input);
      calls.push({url, auth: init?.headers?.authorization});
      const data = url.includes("opencode.ai")
        ? [{id: "beam-free"}]
        : url.includes("api.x.ai")
          ? [{id: "grok-4.7"}]
          : [{id: "MiniMax-M4"}];
      return new Response(JSON.stringify({data}), {status: 200, headers: {"content-type": "application/json"}});
    }));
    const live = await liveGatewayModelIds(1000, (provider) =>
      provider === "xai" || provider === "minimax" ? {authorization: "Bearer key"} : null,
    );
    expect(live.get("xai")?.has("grok-4.7")).toBe(true);
    expect(live.get("minimax")?.has("MiniMax-M4")).toBe(true);
    expect(live.get("opencode")?.has("beam-free")).toBe(true);
    expect(calls.find((c) => c.url.includes("api.x.ai"))?.auth).toBe("Bearer key");
    expect(calls.find((c) => c.url.includes("api.minimax.io"))?.auth).toBe("Bearer key");
    expect(calls.find((c) => c.url.includes("opencode.ai"))?.auth).toBeUndefined();
  });

  it("без ключа xai и minimax не запрашивает и не режет их список", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      urls.push(String(input));
      return new Response(JSON.stringify({data: [{id: "beam-free"}]}), {status: 200});
    }));
    const live = await liveGatewayModelIds(1000);
    expect(urls.some((u) => u.includes("api.x.ai"))).toBe(false);
    expect(urls.some((u) => u.includes("api.minimax.io"))).toBe(false);
    expect(live.has("xai")).toBe(false);
    expect(live.has("minimax")).toBe(false);
  });
});
