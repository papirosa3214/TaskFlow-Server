// Суточная свёртка расхода моделей (владелец 05.12.2026: «чтобы цифры не
// пропадали»). Проверяется поведение, а не «функция вернула число»:
//  - строки старше окна уходят из model_usage, но остаются суммой в
//    model_usage_daily;
//  - строка, оставшаяся единственной у пары provider+model, не удаляется
//    (она держит «учёт с») и в свёртку не попадает — иначе сумма задвоилась бы;
//  - повторный прогон не задваивает свёртку.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { ensureModelUsageSchema } from "../src/lib/modelUsage.js";
import { pruneModelUsage, rollupModelUsage } from "../src/lib/modelUsageRetention.js";

function строка(id: string, provider: string, model: string, daysAgo: number, input = 10, output = 5): void {
  db.prepare(
    `INSERT OR REPLACE INTO model_usage
       (id, occurred_at, provider, model, input_tokens, output_tokens,
        cache_read, cache_write, estimated_cost_usd, source)
     VALUES (?, datetime('now', ?), ?, ?, ?, ?, 0, 0, 0.01, 'test')`,
  ).run(id, `-${daysAgo} days`, provider, model, input, output);
}

function итог(provider: string): { turns: number; input: number } | undefined {
  return db
    .prepare(
      `SELECT SUM(turns) AS turns, SUM(input_tokens) AS input
         FROM model_usage_daily WHERE provider = ?`,
    )
    .get(provider) as { turns: number; input: number } | undefined;
}

describe("суточная свёртка расхода моделей", () => {
  beforeAll(() => {
    migrate();
    runMigrations();
    ensureModelUsageSchema();
  });

  beforeEach(() => {
    db.prepare("DELETE FROM model_usage WHERE id LIKE 'daily-%'").run();
    db.prepare("DELETE FROM model_usage_daily WHERE provider = 'daily-prov'").run();
  });

  it("переносит сумму удаляемых строк в model_usage_daily", () => {
    строка("daily-a1", "daily-prov", "daily-model", 90, 100, 20);
    строка("daily-a2", "daily-prov", "daily-model", 60, 200, 30);
    строка("daily-live", "daily-prov", "daily-model", 2);

    pruneModelUsage(30);

    const живые = db
      .prepare("SELECT id FROM model_usage WHERE id LIKE 'daily-%' ORDER BY id")
      .all() as Array<{ id: string }>;
    // Обе старые строки ушли, свежая осталась в окне отчёта.
    expect(живые.map((r) => r.id)).toEqual(["daily-live"]);

    // Сумма старых строк сохранена: два хода, 100 + 200 входных токенов.
    const сумма = итог("daily-prov");
    expect(сумма?.turns).toBe(2);
    expect(сумма?.input).toBe(300);
  });

  it("повторный прогон не задваивает свёртку", () => {
    строка("daily-b1", "daily-prov", "daily-model", 90, 10, 1);
    строка("daily-b2", "daily-prov", "daily-model", 45, 20, 2);
    строка("daily-b-live", "daily-prov", "daily-model", 2);

    pruneModelUsage(30);
    const после = итог("daily-prov");
    pruneModelUsage(30);
    const повтор = итог("daily-prov");

    expect(повтор?.turns).toBe(после?.turns);
    expect(повтор?.input).toBe(после?.input);
  });

  it("rollupModelUsage не трогает строки в окне отчёта", () => {
    строка("daily-c1", "daily-prov", "daily-model", 3, 50, 5);

    rollupModelUsage(30);

    expect(итог("daily-prov")?.turns ?? 0).toBe(0);
    const живая = db
      .prepare("SELECT id FROM model_usage WHERE id = 'daily-c1'")
      .get() as { id: string } | undefined;
    expect(живая?.id).toBe("daily-c1");
  });
});
