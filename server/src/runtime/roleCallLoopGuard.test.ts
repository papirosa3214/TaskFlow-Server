import { describe, expect, it } from "vitest";
import {
  RoleCallLoopGuard,
  judgeCallLoop,
  isResearchTool,
  loopSoftAt,
  LOOP_SOFT_RATIO,
  LOOP_RESEARCH_RATIO,
} from "./roleCallLoopGuard.js";

const LIMIT = 100;

describe("judgeCallLoop", () => {
  it("ниже 70% бюджета — не мешаем", () => {
    expect(judgeCallLoop({ calls: 20, research: 20, errors: 0, limit: LIMIT }).level).toBe("ok");
  });

  it("70% и разведка без записи — мягкая подсказка", () => {
    const calls = loopSoftAt(LIMIT);
    const v = judgeCallLoop({ calls, research: calls, errors: 0, limit: LIMIT });
    expect(v.level).toBe("soft");
  });

  it("работа с записью — другая, не «топчешься» подсказка", () => {
    const v = judgeCallLoop({ calls: 80, research: 10, errors: 0, limit: LIMIT });
    if (v.level !== "soft") throw new Error("ожидали подсказку");
    expect(v.text.includes("разведка")).toBe(false);
  });

  it("за лимитом — остановка", () => {
    const v = judgeCallLoop({ calls: LIMIT + 1, research: LIMIT, errors: 0, limit: LIMIT });
    expect(v.level).toBe("hard");
  });

  it("порог считается от бюджета, а не отдельной константы", () => {
    expect(loopSoftAt(100)).toBe(Math.floor(100 * LOOP_SOFT_RATIO));
    expect(loopSoftAt(40)).toBe(Math.floor(40 * LOOP_SOFT_RATIO));
  });
});

describe("RoleCallLoopGuard", () => {
  it("подсказка один раз, дальше проверка каждые 5 вызовов", () => {
    const g = new RoleCallLoopGuard();
    for (let i = 1; i < loopSoftAt(LIMIT); i++) expect(g.noteCall(LIMIT)).toBe(false);
    expect(g.noteCall(LIMIT)).toBe(true);
    const checks: boolean[] = [];
    for (let i = 0; i < 5; i++) checks.push(g.noteCall(LIMIT));
    expect(checks.some(Boolean)).toBe(true);
  });

  it("после остановки больше не проверяет", () => {
    const g = new RoleCallLoopGuard();
    g.noteCall(LIMIT);
    g.markStopped();
    expect(g.noteCall(LIMIT)).toBe(false);
    expect(g.isStopped).toBe(true);
  });
});

describe("isResearchTool", () => {
  it("чтение и поиск — разведка", () => {
    expect(isResearchTool("bash")).toBe(true);
    expect(isResearchTool("grep")).toBe(true);
  });

  it("запись и сдача шага — не разведка", () => {
    expect(isResearchTool("write")).toBe(false);
    expect(isResearchTool("edit")).toBe(false);
    expect(isResearchTool("taskflow_subtask_done")).toBe(false);
  });
});

it("доля разведки для подсказки — 85%", () => {
  expect(LOOP_RESEARCH_RATIO).toBe(0.85);
});
