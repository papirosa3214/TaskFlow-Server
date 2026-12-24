import { beforeAll, describe, expect, it } from "vitest";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { fillTaskEventIds } from "../src/lib/taskEventIds.js";

describe("id у старых событий карточек", () => {
  beforeAll(() => { migrate(); runMigrations(); });
  it("проставляет уникальные id только строкам без id", () => {
    db.prepare("INSERT OR REPLACE INTO tasks (id, title, status) VALUES ('te-1', 'te', 'active')").run();
    db.prepare("INSERT INTO task_events (id, task_id, kind) VALUES (NULL, 'te-1', 'x'), (NULL, 'te-1', 'y'), ('keep-me', 'te-1', 'z')").run();
    expect(fillTaskEventIds(db)).toBeGreaterThanOrEqual(2);
    const rows = db.prepare("SELECT id, kind FROM task_events WHERE task_id = 'te-1'").all() as Array<{ id: string; kind: string }>;
    expect(rows.every((r) => r.id)).toBe(true);
    expect(new Set(rows.map((r) => r.id)).size).toBe(3);
    expect(rows.find((r) => r.kind === "z")!.id).toBe("keep-me");
    expect(fillTaskEventIds(db)).toBe(0);
  });
});
