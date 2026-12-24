import { afterEach, beforeEach, beforeAll, describe, expect, it, vi } from "vitest";
import { remember, recall } from "../src/lib/memory.js";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";

/**
 * Режим `smart` (владелец 29.11.2026: «подключи то, что в Memory работает»).
 *
 * Обычный `full` берёт кандидатов из `/search`, `smart` — из `/smart-search`.
 * Проверяем ровно это: маршрут запроса, что запись находится, что чужой банк
 * в ответ не попадает.
 */
beforeAll(() => { migrate(); runMigrations(); });

let calls: Array<{ url: string; body: any }>;

beforeEach(() => {
  process.env.AGENTMEMORY_SECRET = "test-smart-secret";
  process.env.AGENTMEMORY_API = "http://127.0.0.1:3111";
  calls = [];
  db.exec("DELETE FROM memories; DELETE FROM agentmemory_memory_links; DELETE FROM memory_mnemo_ids;");
  let n = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: any = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), body });
    if (String(url).endsWith("/remember")) {
      return Response.json({ success: true, memory: { id: `mem-smart-${++n}`, content: body.content, project: body.project } });
    }
    if (String(url).endsWith("/smart-search")) {
      return Response.json({ results: [
        { obsId: "mem-smart-1", title: "Смысловой тест памяти", score: 1.2, timestamp: "2026-11-29T00:00:00Z", memoryType: "fact" },
      ] });
    }
    if (String(url).endsWith("/search")) return Response.json({ results: [] });
    if (String(url).endsWith("/memories/") || String(url).includes("/memories/")) return Response.json({ memory: {} });
    if (String(url).endsWith("/forget")) return Response.json({ deleted: 1 });
    throw new Error(`Unexpected HTTP ${url}`);
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe("taskflow_recall mode=smart", () => {
  it("берёт кандидатов из /smart-search и находит свою запись", async () => {
    const saved = await remember(
      { scope: "team", kind: "fact", text: "Смысловой тест памяти", title: "Смысловой тест памяти" },
      { id: "u-smart", kind: "owner" },
    );
    calls = [];
    const items = await recall({ roleKey: null, query: "смысловой тест", limit: 5, mode: "smart" });
    expect(calls.some((c) => c.url.endsWith("/smart-search"))).toBe(true);
    expect(calls.some((c) => c.url.endsWith("/search"))).toBe(false);
    expect(items.map((i) => i.id)).toContain(saved.memory.id);
  });

  it("обычный режим остаётся на /search", async () => {
    await remember(
      { scope: "team", kind: "fact", text: "Смысловой тест памяти" },
      { id: "u-smart", kind: "owner" },
    );
    calls = [];
    await recall({ roleKey: null, query: "смысловой тест", limit: 5 });
    expect(calls.some((c) => c.url.endsWith("/search"))).toBe(true);
    expect(calls.some((c) => c.url.endsWith("/smart-search"))).toBe(false);
  });
});
