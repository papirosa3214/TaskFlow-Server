import { describe, it, expect, vi } from "vitest";
import { turnAnswer } from "./turnAnswer.js";

/**
 * Правило «что считать ответом хода» (владелец 02.12.2026).
 *
 * Проверяем именно тот случай, из-за которого в ленту ушла чужая старая
 * реплика: модель упала (410), свежего текста нет, а последняя реплика сессии
 * трёхдневной давности выглядит как ответ на новый вопрос.
 */
describe("turnAnswer", () => {
  it("ход с ошибкой модели ответа не даёт, даже если в сессии есть текст", () => {
    expect(
      turnAnswer({
        answeredText: "Сервер ещё не поднят — подожду и повторю отправку.",
        fresh: true,
        modelError: true,
        compactOnly: false,
      })
    ).toBe("");
  });

  it("без свежей реплики ответа нет", () => {
    expect(
      turnAnswer({
        answeredText: "старый текст из прошлых ходов",
        fresh: false,
        modelError: false,
        compactOnly: false,
      })
    ).toBe("");
  });

  it("ручное сжатие ответа не даёт", () => {
    expect(
      turnAnswer({ answeredText: "текст", fresh: true, modelError: false, compactOnly: true })
    ).toBe("");
  });

  it("свежий ход без ошибки — это ответ, склейка вызывается", () => {
    const merge = vi.fn((left: string, right: string) => `${left}|${right}`);
    expect(
      turnAnswer({ answeredText: " на связи ", fresh: true, modelError: false, compactOnly: false, merge })
    ).toBe("на связи|на связи");
    expect(merge).toHaveBeenCalledTimes(1);
  });

  it("пустой текст ответом не считается", () => {
    expect(
      turnAnswer({ answeredText: "   ", fresh: true, modelError: false, compactOnly: false })
    ).toBe("");
  });
});
