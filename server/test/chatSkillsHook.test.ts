// Постоянный хук навыков (владелец 21.11.2026): строка-подсказка должна
// заставлять роль ОЦЕНИТЬ нужность навыка на поручение и вызывать
// taskflow_skills только при положительной оценке — не безусловно каждый ход.
import { describe, it, expect } from "vitest";
import { CHAT_SKILLS_HINT } from "../src/lib/skillIndexHint.js";

describe("CHAT_SKILLS_HINT — хук команды навыков", () => {
  it("называет инструмент taskflow_skills", () => {
    expect(CHAT_SKILLS_HINT).toContain("taskflow_skills");
  });

  it("требует оценки нужности, а не безусловного вызова", () => {
    expect(CHAT_SKILLS_HINT).toMatch(/оцен/i);
    expect(CHAT_SKILLS_HINT).toMatch(/если нужен/i);
  });
});
