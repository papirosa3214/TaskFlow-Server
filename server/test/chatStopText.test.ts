import { describe, expect, it } from "vitest";
import { cancelledReplyText } from "../src/lib/chatStopText.js";

describe("текст остановленного ответа роли", () => {
  it("написанное остаётся без приписки и без сырой разметки", () => {
    expect(cancelledReplyText("Начал разбирать конфиг")).toBe("Начал разбирать конфиг");
    expect(cancelledReplyText("Начал разбирать конфиг")).not.toContain("_");
  });
  it("пустой или пробельный ответ — просто «Остановлено.»", () => {
    expect(cancelledReplyText("")).toBe("Остановлено.");
    expect(cancelledReplyText("  \n ")).toBe("Остановлено.");
  });
});
