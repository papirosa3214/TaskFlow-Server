import { describe, expect, it } from "vitest";
import * as policy from "../src/lib/roleReportPolicy.js";

describe("role report contract", () => {
  it("keeps validation, not retired behavioural prompt text", () => {
    expect(Object.keys(policy).sort()).toEqual(["ROLE_REPORT_SECTIONS", "validateRoleReport"]);
  });

  it("preserves valid Mermaid fences and the required report sections", () => {
    const diagram = ["```mermaid", "flowchart TD", "A[Начало] --> B[Конец]", "```"].join("\n");
    const report = ["## Результат", "Готово.", "## Что сделано", "Схема:", diagram, "## Проверки", "Проверено.", "## Ограничения", "Нет.", "## Материалы", "Источник."].join("\n");
    expect(policy.validateRoleReport(report)).toBe(report);
    expect(() => policy.validateRoleReport("## Результат\nГотово.")).toThrow(/нет разделов/);
  });
});
