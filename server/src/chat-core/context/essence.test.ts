import { describe, it, expect } from "vitest";
import { normalizeEssence, essencePromptBlock } from "./essence.js";

/**
 * Журнал смысла чата (владелец 02.12.2026): записи должны оставаться
 * читаемыми тезисами, а блок в промпте — коротким и без пустых заголовков.
 */
describe("essence", () => {
  it("пустую сводку записывать нечем", () => {
    expect(normalizeEssence("")).toBeNull();
    expect(normalizeEssence("   \n\n  ")).toBeNull();
  });

  it("схлопывает пустые строки и срезает хвостовые пробелы", () => {
    expect(normalizeEssence("  Решили: A = B.   \n\n\n\nПотом отвергли C.  ")).toBe(
      "Решили: A = B.\n\nПотом отвергли C."
    );
  });

  it("обрезает слишком длинную запись, сохраняя начало", () => {
    const long = "Начало решения. " + "детали ".repeat(400);
    const out = normalizeEssence(long, 100)!;
    expect(out.startsWith("Начало решения.")).toBe(true);
    expect(out).toContain("запись обрезана");
    expect(out.length).toBeLessThan(140);
  });

  it("без журнала блок в промпт не добавляется", () => {
    expect(essencePromptBlock([])).toBe("");
    expect(essencePromptBlock([{ createdAt: "2026-12-02 03:10:00", summary: "   " }])).toBe("");
  });

  it("в промпт идут последние записи в хронологическом порядке", () => {
    const block = essencePromptBlock(
      [
        { createdAt: "2026-12-01 10:00:00", summary: "старое решение" },
        { createdAt: "2026-12-02 03:10:00", summary: "новое решение" },
      ],
      { limit: 1 }
    );
    expect(block).toContain("Журнал решений этого чата");
    expect(block).toContain("[02.12 03:10] новое решение");
    expect(block).not.toContain("старое решение");
  });

  it("при нехватке места старые записи выбрасываются первыми", () => {
    const block = essencePromptBlock(
      [
        { createdAt: "2026-12-01 10:00:00", summary: "старое ".repeat(60) },
        { createdAt: "2026-12-02 03:10:00", summary: "новое" },
      ],
      { maxChars: 300 }
    );
    expect(block).toContain("новое");
    expect(block.length).toBeLessThanOrEqual(300);
  });
});
