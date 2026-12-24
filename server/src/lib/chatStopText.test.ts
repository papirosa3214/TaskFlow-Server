import { describe, expect, it } from "vitest";
import { cancelledReplyText, failedReplyText } from "./chatStopText.js";

describe("failedReplyText", () => {
  it("не выбрасывает заключение: причина идёт под ним", () => {
    // Ответ 8d42c242: 8,5k символов шагов и 111 символов заглушки вместо итога.
    expect(failedReplyText("Заключение по задаче.", "Не смог ответить: сбой провайдера")).toBe(
      "Заключение по задаче.\n\nНе смог ответить: сбой провайдера",
    );
  });

  it("без заключения оставляет только причину", () => {
    expect(failedReplyText("", "Не смог ответить: сбой провайдера")).toBe(
      "Не смог ответить: сбой провайдера",
    );
  });

  it("без причины оставляет только заключение", () => {
    expect(failedReplyText("Заключение.", "  ")).toBe("Заключение.");
  });
});

describe("cancelledReplyText", () => {
  it("оставляет написанное как есть", () => {
    expect(cancelledReplyText("итог")).toBe("итог");
  });

  it("пустой ответ называет словом", () => {
    expect(cancelledReplyText("")).toBe("Остановлено.");
  });
});
