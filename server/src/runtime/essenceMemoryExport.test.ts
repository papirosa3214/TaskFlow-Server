import { afterAll, beforeAll, describe, expect, it } from "vitest";
import db, { migrate } from "../db.js";
import { runMigrations } from "../migrations.js";
import { exportEssenceToMemory } from "./essenceMemoryExport.js";
import { roleBank } from "../lib/memoryBanks.js";

/**
 * Журнал → память (владелец 02.12.2026): уходит только смысл, каждая запись
 * один раз, сырой архив в память не едет.
 */
describe("Выгрузка журнала в память", () => {
  const CHAT = "test-essence-memory-chat";
  beforeAll(() => {
    migrate();
    runMigrations();
    db.prepare("DELETE FROM chat_essence WHERE chat_id = ?").run(CHAT);
    for (const [summary, covered] of [
      ["ТЕЗИС: доставка через decideDelivery\nРЕШЕНИЕ: сжатие убрали с хода — ПРИЧИНА: 19 с", 10],
      ["ТЕЗИС: журнал собирает локальная модель\nДЕЙСТВИЕ: qwen3.5:9b, 8 с", 60],
    ] as const) {
      db.prepare(
        `INSERT INTO chat_essence(id, chat_id, role_id, source, reason, summary, messages_covered, covered_through_rowid)
         VALUES (?,?,?,?,?,?,?,?)`,
      ).run(`ess-${Math.random().toString(36).slice(2)}`, CHAT, "qa", "turn", "batch", summary, 6, covered);
    }
  });
  afterAll(() => {
    db.prepare("DELETE FROM chat_essence WHERE chat_id = ?").run(CHAT);
  });

  it("выгружает каждый тезис один раз и не тащит сырой текст", async () => {
    const saved: Array<{ content: string; bank: string }> = [];
    const save = async (content: string, bank: string) => {
      saved.push({ content, bank });
      return `mem-${saved.length}`;
    };

    const first = await exportEssenceToMemory({ chatId: CHAT, role: "qa" }, save);
    expect(first).toMatchObject({ exported: 2, failed: 0 });
    expect(saved).toHaveLength(2);
    // Банк роли — по общему правилу проекта (`tf-role-<ключ>`, memoryBanks.ts).
    expect(saved[0].bank).toBe(roleBank("qa"));
    expect(saved[0].content).toContain("ПРИЧИНА: 19 с");
    expect(saved[0].content).toContain("поиском по сообщениям чата");
    // Сырого архива тут быть не может: в записи только тезисы и ссылка на чат.
    expect(saved[0].content).not.toContain("Пришли счёт");

    const second = await exportEssenceToMemory({ chatId: CHAT, role: "qa" }, save);
    expect(second.exported).toBe(0);
    expect(saved).toHaveLength(2);

    const row = db.prepare("SELECT memory_synced_at, memory_record_id FROM chat_essence WHERE chat_id = ? LIMIT 1").get(CHAT) as any;
    expect(row.memory_synced_at).toBeTruthy();
    expect(row.memory_record_id).toMatch(/^mem-/);
  });

  it("отказ памяти не роняет выгрузку: запись остаётся неотмеченной", async () => {
    db.prepare("UPDATE chat_essence SET memory_synced_at = NULL, memory_record_id = NULL WHERE chat_id = ?").run(CHAT);
    const failing = async () => {
      throw new Error("память недоступна");
    };
    const result = await exportEssenceToMemory({ chatId: CHAT, role: "qa" }, failing);
    expect(result.failed).toBe(2);
    const left = db.prepare("SELECT COUNT(*) AS n FROM chat_essence WHERE chat_id = ? AND memory_synced_at IS NULL").get(CHAT) as any;
    expect(left.n).toBe(2);
  });
});
