// Категории навыков и признак уверенности (владелец 29.11.2026): роль должна
// видеть группы и не вскрывать чужие, а строка-подсказка — где выбор точный.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SKILL_CATEGORIES, categoryFromFrontmatter, groupSkillsByCategory } from "../src/lib/skillCategories.js";
import { skillSuggestionLine, confidenceLabel } from "../src/lib/skillIndexHint.js";

describe("категории навыков", () => {
  it("читает metadata.category из шапки и знает плоский category", () => {
    expect(categoryFromFrontmatter("---\nname: a\ndescription: b\nmetadata:\n  category: design\n---\n\n# A\n")).toBe("design");
    expect(categoryFromFrontmatter("---\nname: a\ncategory: research\n---\n")).toBe("research");
  });

  it("незнакомую и отсутствующую категорию относит к «Прочее», а не теряет", () => {
    expect(categoryFromFrontmatter("---\nname: a\ndescription: b\n---\n")).toBeNull();
    expect(categoryFromFrontmatter("---\nname: a\nmetadata:\n  category: космос\n---\n")).toBeNull();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "taskflow-skill-cat-"));
    try {
      const plain = path.join(dir, "plain", "SKILL.md");
      fs.mkdirSync(path.dirname(plain), { recursive: true });
      fs.writeFileSync(plain, "---\nname: plain\ndescription: без категории\n---\n");
      const groups = groupSkillsByCategory([
        { name: "plain", filePath: plain },
        { name: "design-skill", filePath: null },
      ], (skill) => (skill.name === "design-skill" ? "design" : "other"));
      const ids = groups.map((group) => group.id);
      expect(ids).toContain("other");
      expect(ids).toContain("design");
      expect(groups.find((group) => group.id === "other")?.skills.map((s) => s.name)).toEqual(["plain"]);
      // Пустые группы в каталог не попадают.
      expect(groups.length).toBeLessThan(SKILL_CATEGORIES.length);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("порядок групп фиксирован, «Прочее» последнее", () => {
    expect(SKILL_CATEGORIES[0].id).toBe("work");
    expect(SKILL_CATEGORIES[SKILL_CATEGORIES.length - 1].id).toBe("other");
    for (const group of SKILL_CATEGORIES) expect(group.when.length).toBeGreaterThan(10);
  });
});

describe("признак уверенности в строке подсказки", () => {
  it("помечает этап и совпадение, обычный смысловой выбор оставляет без подписи", () => {
    expect(confidenceLabel("required")).toBe("этап");
    expect(confidenceLabel("exact")).toBe("совпало");
    expect(confidenceLabel("likely")).toBeNull();
  });

  it("строка читается и с именами, и с пометками", () => {
    expect(skillSuggestionLine(["ask-owner"])).toBe("Похоже, пригодятся: ask-owner.");
    expect(skillSuggestionLine([
      { name: "repo-delivery", confidence: "required" },
      { name: "tool-call-hygiene", confidence: "exact" },
      { name: "chat-report-format", confidence: "likely" },
    ])).toBe("Похоже, пригодятся: repo-delivery (этап), tool-call-hygiene (совпало), chat-report-format.");
  });
});
