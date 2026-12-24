import { describe, expect, it } from "vitest";
import { restartRefusal } from "./restartGate.js";

describe("restartRefusal — можно ли перезапускать сервер", () => {
  it("простой: все счётчики пусты", () => {
    expect(restartRefusal({}).ok).toBe(true);
    expect(restartRefusal({ attempts: 0, jobs: 0, queue: 0, chat_turns: 0, steps: 0 }).ok).toBe(true);
  });

  it("живой ход роли в чате запрещает перезапуск", () => {
    // Владелец 15.11.2026: «если идёт роль, чисто физически не было
    // возможности рестартануть сервер».
    const verdict = restartRefusal({ chat_turns: 1 });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.counts).toEqual({ chat_turns: 1 });
      expect(verdict.reason).toContain("ход");
    }
  });

  it("шаг карточки в работе тоже запрещает", () => {
    const verdict = restartRefusal({ steps: 2 });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.reason).toContain("шаг");
  });

  it("нулевые значения не считаются работой", () => {
    expect(restartRefusal({ chat_turns: 0, steps: 0, attempts: 0, jobs: 0, queue: 0 }).ok).toBe(true);
  });
});
