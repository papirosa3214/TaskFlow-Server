import { describe, expect, it } from "vitest";
import { freshAnswerText, hasFreshAnswer, type AssistantMark } from "./freshAnswer.js";

const mark = (count: number, lastKey: string | null = count ? `m${count}` : null): AssistantMark => ({
  count,
  lastKey,
});

describe("свежий ответ хода", () => {
  it("новый ответ модели в этом ходе — берём его", () => {
    expect(hasFreshAnswer(mark(3), mark(4))).toBe(true);
    expect(freshAnswerText(mark(3), mark(4), "новый текст")).toBe("новый текст");
  });

  it("нового ответа не было — молчим, а не повторяем прежний", () => {
    // Именно это дало три одинаковых сообщения в чате 8b8c2624 за 30.11.2026.
    expect(hasFreshAnswer(mark(3), mark(3))).toBe(false);
    expect(freshAnswerText(mark(3), mark(3), "прошлый ответ")).toBe("");
  });

  it("последний ответ заменён при том же числе — это тоже новый ответ", () => {
    expect(hasFreshAnswer(mark(3, "m3"), mark(3, "m3-правка"))).toBe(true);
  });

  it("первый ответ в пустой сессии — свежий", () => {
    expect(hasFreshAnswer(mark(0), mark(1))).toBe(true);
  });

  it("сессия пуста до и после — свежего ответа нет", () => {
    expect(hasFreshAnswer(mark(0), mark(0))).toBe(false);
  });
});
