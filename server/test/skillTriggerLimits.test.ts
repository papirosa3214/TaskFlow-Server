import { describe, expect, it, afterEach } from "vitest";
import { skillDescMinHits, triggerSkillLimit } from "../src/lib/skillTriggers.js";

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

describe("настройка подъёма навыков", () => {
  it("по умолчанию лимит 4 и порог 2", () => {
    delete process.env.TF_SKILL_LIMIT;
    delete process.env.TF_SKILL_DESC_MIN_HITS;
    expect(triggerSkillLimit()).toBe(4);
    expect(skillDescMinHits()).toBe(2);
  });

  it("читает окружение", () => {
    process.env.TF_SKILL_LIMIT = "7";
    process.env.TF_SKILL_DESC_MIN_HITS = "1";
    expect(triggerSkillLimit()).toBe(7);
    expect(skillDescMinHits()).toBe(1);
  });

  it("непустые значения не ломают границы", () => {
    process.env.TF_SKILL_LIMIT = "999";
    process.env.TF_SKILL_DESC_MIN_HITS = "abc";
    expect(triggerSkillLimit()).toBe(12);
    expect(skillDescMinHits()).toBe(2);
  });
});
