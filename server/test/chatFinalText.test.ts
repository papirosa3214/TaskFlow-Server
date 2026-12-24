import { describe, expect, it } from "vitest";
import { mergeChatFinalText } from "../src/runtime/chatPlanClose.js";

describe("единый финальный текст чата", () => {
  it("сохраняет основной итог после служебного дожима", () => {
    expect(mergeChatFinalText("Исправление готово.", "Пункт сдан."))
      .toBe("Исправление готово.\n\nПункт сдан.");
  });

  it("не заменяет основной итог пустым служебным ответом", () => {
    expect(mergeChatFinalText("Исправление готово.", "  ")).toBe("Исправление готово.");
  });

  it("не дублирует повтор служебного ответа", () => {
    expect(mergeChatFinalText("Исправление готово.", "Исправление готово."))
      .toBe("Исправление готово.");
  });
});
