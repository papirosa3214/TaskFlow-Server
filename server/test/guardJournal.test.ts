import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/index.js";
import db from "../src/db.js";
import { guardHitSummary, logGuardHit } from "../src/runtime/guardJournal.js";

describe("журнал срабатываний сторожей хода", () => {
  let app: FastifyInstance;
  const since = "2000-01-01 00:00:00";

  beforeAll(async () => {
    app = await buildApp();
    db.prepare("DELETE FROM runtime_guard_events").run();
  });

  afterAll(async () => {
    db.prepare("DELETE FROM runtime_guard_events").run();
    await app.close();
  });

  it("пишет срабатывание вместе с текстом подсказки и ролью", () => {
    logGuardHit({ guard: "memoryConsultation", role: "builder", taskId: "t1", trigger: "read", text: "поищи в памяти" });
    const row = db.prepare("SELECT * FROM runtime_guard_events").get() as Record<string, string>;
    expect(row.guard).toBe("memoryConsultation");
    expect(row.role_key).toBe("builder");
    expect(row.hint_text).toBe("поищи в памяти");
    expect(row.created_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(row.hint_hash).toHaveLength(12);
  });

  it("сводит счёт по сторожам для разбора", () => {
    logGuardHit({ guard: "statusRhythm", role: "builder", text: "напиши статус" });
    logGuardHit({ guard: "statusRhythm", role: "qa", text: "напиши статус" });
    const summary = guardHitSummary(since);
    const rhythm = summary.find(row => row.guard === "statusRhythm");
    expect(rhythm?.hits).toBe(2);
    expect(rhythm?.roles).toContain("qa");
  });

  it("не падает на пустом и слишком длинном тексте", () => {
    expect(() => logGuardHit({ guard: "thrash", text: "x".repeat(9000) })).not.toThrow();
    const row = db.prepare("SELECT length(hint_text) AS len FROM runtime_guard_events WHERE guard='thrash'").get() as { len: number };
    expect(row.len).toBe(4000);
  });
});
