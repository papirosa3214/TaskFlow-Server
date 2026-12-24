import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listFactorySkills, loadFactorySkill } from "../src/runtime/factorySkills.js";

const created: string[] = [];
const saved = {
  library: process.env.TASKFLOW_SKILLS_LIBRARY_DIR,
  factory: process.env.TASKFLOW_FACTORY_SKILLS_DIR,
};

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tf-skills-"));
  created.push(dir);
  return dir;
}

function writeSkill(root: string, category: string, id: string, description: string, body: string): void {
  const dir = path.join(root, category, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${id}\ndescription: ${description}\n---\n\n${body}\n`);
}

afterEach(() => {
  for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  if (saved.library === undefined) delete process.env.TASKFLOW_SKILLS_LIBRARY_DIR;
  else process.env.TASKFLOW_SKILLS_LIBRARY_DIR = saved.library;
  if (saved.factory === undefined) delete process.env.TASKFLOW_FACTORY_SKILLS_DIR;
  else process.env.TASKFLOW_FACTORY_SKILLS_DIR = saved.factory;
});

describe("библиотека навыков фабрики", () => {
  it("загружает навык из библиотеки, когда JSON-пакета нет", () => {
    const library = tempDir();
    process.env.TASKFLOW_SKILLS_LIBRARY_DIR = library;
    writeSkill(library, "Разработка и код", "simplify-code", "Упростить код", "Инструкция навыка");

    const loaded = loadFactorySkill("simplify-code", 1);

    expect(loaded.skill?.instructions).toBe("Инструкция навыка");
    expect(loaded.skill?.title).toBe("simplify-code");
  });

  it("отдаёт список с разделом и русским описанием из sidecar", () => {
    const library = tempDir();
    process.env.TASKFLOW_SKILLS_LIBRARY_DIR = library;
    writeSkill(library, "Тесты", "some-skill", "English description", "body");
    fs.writeFileSync(path.join(library, "descriptions.ru.json"), JSON.stringify({ "some-skill": "Русское описание" }));

    const found = listFactorySkills().find((skill) => skill.id === "some-skill");

    expect(found?.category).toBe("Тесты");
    expect(found?.description).toBe("English description");
    expect(found?.description_ru).toBe("Русское описание");
  });

  it("нормализует имя папки библиотеки в допустимый skill_id", () => {
    const library = tempDir();
    process.env.TASKFLOW_SKILLS_LIBRARY_DIR = library;
    writeSkill(library, "iOS, Apple и Swift", "swiftui-pro — swiftui-pro", "Описание", "тело");

    const found = listFactorySkills().find((skill) => skill.id === "swiftui-pro-swiftui-pro");

    expect(found?.category).toBe("iOS, Apple и Swift");
    expect(loadFactorySkill("swiftui-pro-swiftui-pro", 1).skill?.instructions).toBe("тело");
  });

  it("JSON-пакет фабрики важнее одноимённого навыка библиотеки", () => {
    const library = tempDir();
    const factory = tempDir();
    process.env.TASKFLOW_SKILLS_LIBRARY_DIR = library;
    process.env.TASKFLOW_FACTORY_SKILLS_DIR = factory;
    writeSkill(library, "Разное", "task-execute", "Из библиотеки", "library body");
    fs.writeFileSync(
      path.join(factory, "task-execute.v1.json"),
      JSON.stringify({ id: "task-execute", version: 1, title: "Фабричный", instructions: "factory body" }),
    );

    const loaded = loadFactorySkill("task-execute", 1);

    expect(loaded.skill?.instructions).toBe("factory body");
  });
});
