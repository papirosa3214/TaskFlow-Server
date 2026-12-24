// Automatic как отдельная политика выбора ролей (спека v1.2 §8).
// Проверяем порядок правил и границы: явный адресат сильнее смысла, себя не
// адресуем, чужой @роль не подменяется «ближайшей», сбой отбора не ломает ход.
import { describe, expect, it } from "vitest";
import { AUTOMATIC_MAX_TARGETS, decideAutomatic } from "../src/runtime/automaticPolicy.js";

const roles = ["secretary", "builder", "architect"];

describe("политика Automatic", () => {
  it("явный адресат сильнее смысла", async () => {
    const decision = await decideAutomatic({
      messageText: "почини сборку", candidates: roles, mentioned: ["architect"],
      pick: async () => "builder",
    });
    expect(decision).toMatchObject({ targets: ["architect"], reason: "mention" });
  });

  it("@роль вне треда не подменяется другой ролью", async () => {
    const decision = await decideAutomatic({
      messageText: "@qa проверь", candidates: roles, mentioned: ["qa"],
      pick: async () => "builder",
    });
    expect(decision.targets).toEqual([]);
    expect(decision.reason).toBe("mention");
    expect(decision.note).toContain("не участник");
  });

  it("без адресата выбирает по смыслу", async () => {
    const decision = await decideAutomatic({
      messageText: "нужна архитектура треда", candidates: roles,
      pick: async () => "architect",
    });
    expect(decision).toMatchObject({ targets: ["architect"], reason: "semantic" });
  });

  it("себя не адресует", async () => {
    const decision = await decideAutomatic({
      messageText: "продолжай", candidates: roles, sender: "builder",
      pick: async () => "builder",
    });
    expect(decision.targets).toEqual([]);
    expect(decision.reason).toBe("none");
  });

  it("единственная роль выбирается без обращения к модели", async () => {
    let asked = false;
    const decision = await decideAutomatic({
      messageText: "привет", candidates: ["secretary"],
      pick: async () => { asked = true; return null; },
    });
    expect(asked).toBe(false);
    expect(decision.targets).toEqual(["secretary"]);
  });

  it("сбой отбора — не сбой хода: сообщение остаётся контекстом", async () => {
    const decision = await decideAutomatic({
      messageText: "что-то", candidates: roles,
      pick: async () => { throw new Error("эмбеддинги недоступны"); },
    });
    expect(decision.targets).toEqual([]);
    expect(decision.note).toContain("контекстом");
  });

  it("пустой текст не запускает никого", async () => {
    const decision = await decideAutomatic({ messageText: "   ", candidates: roles, pick: async () => "builder" });
    expect(decision.targets).toEqual([]);
  });

  it("больше лимита ролей за раз не поднимает", async () => {
    const decision = await decideAutomatic({
      messageText: "всем", candidates: roles,
      mentioned: ["secretary", "builder", "architect"],
    });
    expect(decision.targets).toHaveLength(AUTOMATIC_MAX_TARGETS);
  });
});
