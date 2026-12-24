import { afterAll, beforeAll, describe, expect, it } from "vitest";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { mergeClosingBlock, type CloseGateDeps } from "../src/lib/closeGate.js";

const deps = (over: Partial<CloseGateDeps> = {}): CloseGateDeps => ({
  live: "/nowhere", branchExists: () => false, aheadCount: () => 0, inGithubMain: () => true, ...over,
});
const put = (id: string, mode = "auto", merged: string | null = null) =>
  db.prepare("INSERT OR REPLACE INTO tasks (id, title, status, integration_mode, merged_into_commit) VALUES (?,?,?,?,?)").run(id, id, "active", mode, merged);

describe("закрытие карточки ждёт GitHub", () => {
  beforeAll(() => { process.env.TASKFLOW_ROLE_WORKTREES = "on"; migrate(); runMigrations(); });
  afterAll(() => { process.env.TASKFLOW_ROLE_WORKTREES = "off"; });

  it("при выключенных копиях проверка молчит", () => {
    process.env.TASKFLOW_ROLE_WORKTREES = "off";
    put("cg-off");
    expect(mergeClosingBlock("cg-off", deps({ branchExists: () => true, aheadCount: () => 5 }))).toBeNull();
    process.env.TASKFLOW_ROLE_WORKTREES = "on";
  });

  it("без ветки и без слияния (анализ, отчёт) закрывать можно", () => {
    put("cg-none");
    expect(mergeClosingBlock("cg-none", deps())).toBeNull();
  });
  it("режим not_required слияния не требует", () => {
    put("cg-nr", "not_required");
    expect(mergeClosingBlock("cg-nr", deps({ branchExists: () => true, aheadCount: () => 3 }))).toBeNull();
  });
  it("ветка с коммитами сверх main — отказ с состоянием очереди", () => {
    put("cg-open");
    db.prepare("INSERT OR REPLACE INTO worktree_merge_queue (task_id, trigger, state, error) VALUES (?,?,?,?)").run("cg-open", "integration_step", "conflict", "main ушёл вперёд");
    const text = mergeClosingBlock("cg-open", deps({ branchExists: () => true, aheadCount: () => 2 }));
    expect(text).toContain("ещё не в main");
    expect(text).toContain("conflict");
  });
  it("ветка есть, но сверх main ничего нет — можно", () => {
    put("cg-empty");
    expect(mergeClosingBlock("cg-empty", deps({ branchExists: () => true, aheadCount: () => 0 }))).toBeNull();
  });
  it("влито в main на сервере, но на GitHub нет — отказ", () => {
    put("cg-nogh", "auto", "abcdef1234567890");
    const text = mergeClosingBlock("cg-nogh", deps({ inGithubMain: () => false }));
    expect(text).toContain("на GitHub её ещё нет");
    expect(text).toContain("abcdef123");
  });
  it("влито и дошло до GitHub — можно", () => {
    put("cg-ok", "auto", "abcdef1234567890");
    expect(mergeClosingBlock("cg-ok", deps())).toBeNull();
  });
});
