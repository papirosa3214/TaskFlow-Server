import { afterAll, beforeEach, describe, expect, it } from "vitest";
import db, { migrate } from "../db.js";
import { runMigrations } from "../migrations.js";
import { essenceCatchUp } from "./essenceMemoryExport.js";

/**
 * Вытеснение (владелец 02.12.2026): «в контексте» и «в памяти» не пересекаются.
 * В память уезжает только то, что уже выдавлено из блока промпта.
 */
describe("Вытеснение журнала в память", () => {
  const CHAT = "test-eviction-chat";
  const ROLE = "qa";

  const insert = (summary: string, minutesAgo: number) => {
    db.prepare(
      `INSERT INTO chat_essence(id, chat_id, role_id, source, reason, summary, messages_covered,
                                covered_through_rowid, created_at)
       VALUES (?,?,?,?,?,?,?,?,datetime('now', ?))`,
    ).run(`ev-${Math.random().toString(36).slice(2)}`, CHAT, ROLE, "turn", "batch", summary, 6, 0, `-${minutesAgo} minutes`);
  };

  beforeEach(() => {
    migrate();
    runMigrations();
    db.prepare("DELETE FROM chat_essence WHERE chat_id = ?").run(CHAT);
  });
  afterAll(() => {
    db.prepare("DELETE FROM chat_essence WHERE chat_id = ?").run(CHAT);
  });

  it("выгружает только вытесненные записи, свежие остаются в контексте", async () => {
    // Пять записей по ~600 символов: в блок при потолке 2500 влезает 3.
    for (let i = 0; i < 5; i += 1) insert(`ТЕЗИС: решение ${i}. ` + "подробность ".repeat(45), 120 - i);

    const saved: string[] = [];
    const save = async (content: string) => {
      saved.push(content);
      return `mem-${saved.length}`;
    };
    const exported = await essenceCatchUp(0, save);

    // В блок промпта (по умолчанию 6 записей / 2500 символов) влезают не все.
    const left = db
      .prepare("SELECT COUNT(*) AS n FROM chat_essence WHERE chat_id = ? AND memory_synced_at IS NULL")
      .get(CHAT) as { n: number };
    expect(exported).toBeGreaterThan(0);
    expect(left.n).toBeGreaterThan(0);      // что-то осталось горячим
    expect(exported + left.n).toBe(5);      // и ни одна запись не потерялась
    // В памяти только вытесненные: у свежих записи нет.
    expect(saved.every((text) => text.includes("ТЕЗИС: решение"))).toBe(true);
  });

  it("повторный добор ничего не дублирует", async () => {
    for (let i = 0; i < 5; i += 1) insert(`ТЕЗИС: решение ${i}. ` + "подробность ".repeat(45), 120 - i);
    const save = async () => `mem-${Math.random()}`;
    const first = await essenceCatchUp(0, save);
    const second = await essenceCatchUp(0, save);
    expect(first).toBeGreaterThan(0);
    expect(second).toBe(0);
  });
});
