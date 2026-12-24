import { describe, expect, it } from "vitest";
import { CHAT_STARTER_TOOLS } from "../src/runtime/roleToolCatalog.js";

// Чек-лист хода в чате (R129): без схемы taskflow_work_plan в старте
// роль его не вызывала — с 19.11.2026 ноль вызовов в чате.
describe("стартовый набор чата", () => {
  it("содержит taskflow_work_plan", () => {
    expect(CHAT_STARTER_TOOLS).toContain("taskflow_work_plan");
  });
});
