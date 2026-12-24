import { describe, expect, it } from "vitest";
import { replyTarget } from "./replyTarget.js";

describe("привязка ответа к поводу", () => {
  it("повод из этой комнаты — ответ ссылается на него", () => {
    expect(replyTarget("c1", { id: "m1", chatId: "c1" })).toBe("m1");
  });

  it("повод из другой комнаты — ответ без привязки", () => {
    // Живой случай 30.11.2026: ответ в чате 8b8c2624 ссылался на сообщение
    // из треда ролей dm:2a6f10b7… — клиент такой ленты не видит.
    expect(replyTarget("8b8c2624", { id: "8c55ba57", chatId: "dm:2a6f10b7" })).toBeNull();
  });

  it("один и тот же id в другой комнате — не считается своим", () => {
    expect(replyTarget("c1", { id: "m1", chatId: "c2" })).toBeNull();
  });
});
