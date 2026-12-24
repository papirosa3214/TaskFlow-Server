import { beforeAll, describe, expect, it } from "vitest";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { markMergedOnGithub, mergeStatusFor, MERGE_STATUS_SQL } from "../src/lib/mergeStatus.js";

const put = (id: string, cols: Record<string, string | null> = {}) => {
  db.prepare("INSERT OR REPLACE INTO tasks (id, title, status) VALUES (?,?,?)").run(id, id, "active");
  for (const [k, v] of Object.entries(cols)) db.prepare(`UPDATE tasks SET ${k} = ? WHERE id = ?`).run(v, id);
};
const queue = (id: string, state: string) =>
  db.prepare("INSERT OR REPLACE INTO worktree_merge_queue (task_id, trigger, state) VALUES (?,?,?)").run(id, "integration_step", state);

describe("статус слияния как у pull request", () => {
  beforeAll(() => { migrate(); runMigrations(); });

  it("без слияния и очереди статуса нет", () => { put("ms-none"); expect(mergeStatusFor("ms-none")).toBeNull(); });
  it("в очереди или идёт — зелёный «сливается»", () => {
    put("ms-q"); queue("ms-q", "queued"); expect(mergeStatusFor("ms-q")).toBe("merging");
    queue("ms-q", "running"); expect(mergeStatusFor("ms-q")).toBe("merging");
  });
  it("конфликт и красные тесты — проблема", () => {
    put("ms-c"); queue("ms-c", "conflict"); expect(mergeStatusFor("ms-c")).toBe("problem");
    queue("ms-c", "test_failed"); expect(mergeStatusFor("ms-c")).toBe("problem");
  });
  it("влито в main, но на GitHub ещё нет — всё ещё зелёный", () => {
    put("ms-m", { merged_at: "2026-11-20 10:00:00" }); queue("ms-m", "merged");
    expect(mergeStatusFor("ms-m")).toBe("merging");
  });
  it("дошло до GitHub — фиолетовый «влито»", () => {
    markMergedOnGithub("ms-m", [{ remote: "origin", state: "pushed" }]);
    expect(mergeStatusFor("ms-m")).toBe("merging");
    markMergedOnGithub("ms-m", [{ remote: "github", state: "pushed" }]);
    expect(mergeStatusFor("ms-m")).toBe("merged");
  });
  it("выражение годится для списка карточек", () => {
    const rows = db.prepare(`SELECT t.id, ${MERGE_STATUS_SQL} AS merge_status FROM tasks t WHERE t.id LIKE 'ms-%'`).all() as any[];
    expect(rows.find((r) => r.id === "ms-m")!.merge_status).toBe("merged");
  });
});
