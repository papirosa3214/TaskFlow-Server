import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";
import { createEssenceJournal } from "./essenceJournal.js";

/**
 * Хранение журнала смысла: append-only и чтение последних записей
 * (владелец 02.12.2026). База — в памяти, чтобы тест не зависел от живой.
 */
describe("essenceJournal", () => {
  const makeDb = () => {
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE chat_essence(
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      chat_id TEXT NOT NULL,
      role_id TEXT NOT NULL,
      session_id TEXT,
      source TEXT NOT NULL,
      reason TEXT,
      summary TEXT NOT NULL,
      messages_covered INTEGER,
      covered_through_rowid INTEGER,
      tokens_before INTEGER,
      tokens_after INTEGER
    )`);
    return db;
  };

  it("пишет запись и отдаёт её в чтении", () => {
    const db = makeDb();
    const journal = createEssenceJournal(db);
    const id = journal.append({
      chatId: "chat-1",
      roleId: "qa",
      source: "compaction",
      reason: "high_threshold",
      summary: "Решили: доставка идёт через decideDelivery. Причина — дубли.",
      messagesCovered: 64,
      tokensBefore: 150_000,
      tokensAfter: 60_000,
    });

    expect(id).toBeTruthy();
    const rows = journal.recent("chat-1", "qa");
    expect(rows).toHaveLength(1);
    expect(rows[0].summary).toContain("decideDelivery");
  });

  it("пустую сводку не пишет", () => {
    const db = makeDb();
    const journal = createEssenceJournal(db);
    expect(journal.append({ chatId: "c", roleId: "r", source: "compaction", reason: "x", summary: "  " })).toBeNull();
    expect(journal.recent("c", "r")).toEqual([]);
  });

  it("держит порядок и лимит, чужие чаты не подмешивает", () => {
    const db = makeDb();
    const journal = createEssenceJournal(db);
    for (const [chat, text] of [["a", "первое"], ["a", "второе"], ["a", "третье"], ["b", "чужое"]] as const) {
      journal.append({ chatId: chat, roleId: "r", source: "compaction", reason: "high_threshold", summary: text });
    }

    const rows = journal.recent("a", "r", 2);
    expect(rows.map((row) => row.summary)).toEqual(["второе", "третье"]);
  });

  it("сбой базы не роняет ход: пустой результат вместо исключения", () => {
    const broken = { prepare: () => { throw new Error("нет таблицы"); } } as any;
    const journal = createEssenceJournal(broken);
    expect(journal.recent("a", "r")).toEqual([]);
    expect(journal.append({ chatId: "a", roleId: "r", source: "compaction", reason: "x", summary: "текст" })).toBeNull();
  });
});
