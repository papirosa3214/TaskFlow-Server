// Навыки по требованию (решение владельца 19.11.2026): в чате роли списка
// навыков в системном промпте нет — вместо него инструмент taskflow_skills с
// одной строкой-подсказкой. Карточный путь не меняется: индекс навыков остаётся.
// Позже, тем же решением владельца 19.11.2026, карточный ход приведён к чату:
// индекса навыков в промпте карточки тоже нет, вместо него taskflow_skills в
// стартовом наборе. 20.11.2026: подобранные к ходу навыки называются строкой
// имён, без описаний — и в чате, и в карточке.
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatSkillsForPrompt } from "@earendil-works/pi-coding-agent";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { CARD_SKILLS_LOADER, chatSystemPrompt, createTaskResourceLoader, listRoleSkills } from "../src/runtime/instructionResources.js";
import { ensureRoleHome, roleHomeInstruction } from "../src/runtime/roleHome.js";
import { CARD_STARTER_TOOLS, CHAT_STARTER_TOOLS, buildRoleToolCatalog } from "../src/runtime/roleToolCatalog.js";
import { createRoleSkillUseTool } from "../src/runtime/roleSkillUse.js";
import { SKILL_BODY_LIMIT, createTaskflowSkillsTool } from "../src/runtime/roleSkillsTool.js";
import { cardStarterContext, chatStarterContext } from "../src/runtime/startContext.js";
import { CHAT_SKILLS_HINT, SKILL_LIST_DESCRIPTION_CHARS, SKILL_SUGGESTION_LIMIT } from "../src/lib/skillIndexHint.js";
import { selectSkillsByJev } from "../src/lib/memorySkillsJev.js";

migrate();
runMigrations();

// Отбор навыков JEV подменяем: тест смотрит на состав промпта, а не на
// ранжирование эмбеддингами (без Ollama в прогоне).
vi.mock("../src/lib/memorySkillsJev.js", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, selectSkillsByJev: vi.fn(async () => null) };
});

const BODY = "PROBE_SKILL_BODY: шаг 1, шаг 2.";

function withRoleHome(fn: (home: ReturnType<typeof ensureRoleHome>) => Promise<void>) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "taskflow-skills-on-demand-"));
    const previous = process.env.TASKFLOW_ROLES_DIR;
    process.env.TASKFLOW_ROLES_DIR = dir;
    try {
      const home = ensureRoleHome("builder");
      fs.mkdirSync(path.join(home.skills, "probe-skill"), { recursive: true });
      fs.writeFileSync(
        path.join(home.skills, "probe-skill", "SKILL.md"),
        "---\nname: probe-skill\ndescription: Пробный навык для проверки списка навыков по запросу\n---\n\n" + BODY + "\n",
      );
      await fn(home);
    } finally {
      if (previous === undefined) delete process.env.TASKFLOW_ROLES_DIR;
      else process.env.TASKFLOW_ROLES_DIR = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

async function chatPrompt(role: string, cwd: string) {
  const systemPrompt = await chatSystemPrompt(role, "work", cwd, "chat-skills-probe");
  const loader = await createTaskResourceLoader(
    role, cwd, systemPrompt,
    { title: "Чат роли", description: "проверка навыков по запросу" },
    true, [], { skillIndex: false },
  );
  try {
    return { systemPrompt, text: loader.getSystemPrompt() ?? "", skills: loader.getSkills().skills };
  } finally {
    loader.disposeResources();
  }
}

describe("Навыки по требованию в чате роли", () => {
  it("в промпте чата нет индекса навыков, есть строка про taskflow_skills", withRoleHome(async (home) => {
    const { text, skills } = await chatPrompt("builder", home.workspace);
    expect(skills).toEqual([]);
    expect(formatSkillsForPrompt(skills as any)).toBe("");
    expect(text).not.toContain("<available_skills>");
    expect(text).not.toContain(BODY);
    expect(text).toContain(CHAT_SKILLS_HINT);
    // Подобранные к ходу навыки — строкой имён, без описаний (20.11.2026):
    // полный индекс с описаниями занимал до 15 тыс. знаков каждого запроса.
    expect(text).not.toContain("Пробный навык для проверки списка навыков");
    expect(text).not.toContain("Навыки роли. Задача подходит под описание");
  }));

  it("папка роли попадает в системный промпт хода один раз", withRoleHome(async (home) => {
    const { text } = await chatPrompt("builder", home.workspace);
    // Текст instructions-блока папки роли: до правки он лежал дважды —
    // в chatSystemPrompt и в загрузчике ресурсов.
    const block = roleHomeInstruction("builder");
    // Строка «Рабочие файлы чата храни в …» переписывается на папку чата —
    // это по-прежнему тот же блок, а не второй.
    const rebound = block.replace(
      `Рабочие файлы чата храни в ${home.workspace}.`,
      `Рабочие файлы этого чата храни в ${home.workspace}.`,
    );
    const mentions = [...new Set([block,rebound])].reduce((n, value)=>n+text.split(value).length-1,0);
    expect(mentions).toBe(1);
  }));

  it("в карточном ходе нет ни индекса, ни подсказки навыков", withRoleHome(async (home) => {
    // Карточка идёт тем же путём, что чат: загрузчик вызывается с
    // CARD_SKILLS_LOADER (skillIndex:false), индекс Pi в промпт не попадает.
    const loader = await createTaskResourceLoader("builder", home.workspace, "CARD_PROMPT", { title: "Карточка", description: "сборка" }, false, [], CARD_SKILLS_LOADER);
    try {
      const skills = loader.getSkills().skills;
      expect(skills).toEqual([]);
      expect(formatSkillsForPrompt(skills as any)).toBe("");
      const text = loader.getSystemPrompt() ?? "";
      expect(text).not.toContain("<available_skills>");
      expect(text).not.toContain(BODY);
      expect(text).not.toContain(CHAT_SKILLS_HINT);
      expect(text).not.toContain("Пробный навык для проверки списка навыков");
      expect(text).not.toContain("Похоже, пригодятся");
      expect(loader.turnSkillData()).toBe("");
    } finally {
      loader.disposeResources();
    }
  }));

  it("taskflow_skills: без аргументов каталог по категориям, с именем — тело навыка", withRoleHome(async (home) => {
    const tool = createTaskflowSkillsTool({ role: "builder" } as any);
    const list = JSON.parse((await tool.execute("1", {}) as any).content[0].text);
    // Категория из шапки (владелец 29.11.2026): у группы есть «когда открывать».
    const group = list.categories.find((c: any) => c.skills.some((s: any) => s.name === "probe-skill"));
    expect(group).toBeTruthy();
    expect(typeof group.when).toBe("string");
    expect(group.category).toBe("other");
    const entry = group.skills.find((s: any) => s.name === "probe-skill");
    expect(entry.description.length).toBeLessThanOrEqual(SKILL_LIST_DESCRIPTION_CHARS);

    const detail = JSON.parse((await tool.execute("2", { name: "probe-skill" }) as any).content[0].text);
    expect(detail.instructions).toContain(BODY);
    expect(detail.skill.category).toBe("other");
    expect(detail.skill.file.endsWith(path.join("probe-skill", "SKILL.md"))).toBe(true);
    expect((await listRoleSkills("builder")).map((s) => s.name)).toContain("probe-skill");
  }));

  it("навык читается один раз за ход: повтор с теми же аргументами — ошибка", withRoleHome(async () => {
    const seen = new Set<string>();
    const tool = createTaskflowSkillsTool({ role: "builder" } as any, seen);
    await tool.execute("1", { name: "probe-skill" });
    await expect(tool.execute("2", { name: "probe-skill" })).rejects.toThrow("уже прочитан");
    await expect(tool.execute("3", { name: "probe-skill", category: "other" })).resolves.toBeTruthy();
    const nextTurn = createTaskflowSkillsTool({ role: "builder" } as any, new Set<string>());
    await expect(nextTurn.execute("4", { name: "probe-skill" })).resolves.toBeTruthy();
  }));

  it("taskflow_use_skill: повтор того же навыка с теми же аргументами — ошибка", withRoleHome(async () => {
    const seen = new Set<string>();
    const tool = createRoleSkillUseTool({ role: "builder" } as any, seen);
    await tool.execute("1", { name: "probe-skill", task: "проверить список" });
    await expect(tool.execute("2", { name: "probe-skill", task: "проверить список" })).rejects.toThrow("уже применён");
    await expect(tool.execute("3", { name: "probe-skill", task: "другая работа" })).resolves.toBeTruthy();
  }));

  it("за ход: один каталог и не больше двух именованных навыков", withRoleHome(async (home) => {
    for (const name of ["limit-a", "limit-b", "limit-c"]) {
      const dir = path.join(home.skills, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Навык ${name}\n---\n\nBODY ${name}\n`);
    }
    const catalog = buildRoleToolCatalog({ role: "builder", mode: "work", runId: "skill-limit-probe", executionMode: "chat" } as any);
    const tool = (catalog.customTools as any[]).find((item) => item.name === "taskflow_skills");
    await expect(tool.execute("1", {})).resolves.toBeTruthy();
    await expect(tool.execute("2", {})).rejects.toThrow("Каталог навыков уже запрашивался");
    await expect(tool.execute("3", { name: "limit-a" })).resolves.toBeTruthy();
    await expect(tool.execute("4", { name: "limit-b" })).resolves.toBeTruthy();
    await expect(tool.execute("5", { name: "limit-c" })).rejects.toThrow("уже открыто навыков: 2 из 2");
  }));

  it("каталог роли связывает защиту от повтора для taskflow_skills", withRoleHome(async () => {
    const catalog = buildRoleToolCatalog({ role: "builder", mode: "work", runId: "skill-dup-probe", executionMode: "chat" } as any);
    const tool = (catalog.customTools as any[]).find((item) => item.name === "taskflow_skills");
    expect(tool).toBeTruthy();
    await tool.execute("1", { name: "probe-skill" });
    await expect(tool.execute("2", { name: "probe-skill" })).rejects.toThrow("уже прочитан");
  }));

  it("каталог навыков раскладывает по категориям шапки и фильтрует по группе", withRoleHome(async (home) => {
    const dir = path.join(home.skills, "design-skill");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "SKILL.md"),
      "---\nname: design-skill\ndescription: Макет экрана\nmetadata:\n  category: design\n---\n\nDESIGN_BODY\n",
    );
    const tool = createTaskflowSkillsTool({ role: "builder" } as any);
    const full = JSON.parse((await tool.execute("10", {}) as any).content[0].text);
    const design = full.categories.find((c: any) => c.category === "design");
    expect(design.skills.map((s: any) => s.name)).toContain("design-skill");

    const only = JSON.parse((await tool.execute("11", { category: "design" }) as any).content[0].text);
    expect(only.categories.length).toBe(1);
    expect(only.categories[0].category).toBe("design");
    expect(only.categories[0].skills.every((s: any) => s.name === "design-skill" || s.name !== "probe-skill")).toBe(true);
  }));

  it("taskflow_skills режет тело навыка до потолка с пометкой и полным путём (ревью 19.11.2026)", withRoleHome(async (home) => {
    const dir = path.join(home.skills, "long-skill");
    fs.mkdirSync(dir, { recursive: true });
    const body = "LONG_SKILL_LINE\n".repeat(2000);
    fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: long-skill\ndescription: Длинный навык для проверки потолка тела\n---\n\n" + body);
    const tool = createTaskflowSkillsTool({ role: "builder" } as any);
    const detail = JSON.parse((await tool.execute("3", { name: "long-skill" }) as any).content[0].text);
    expect(detail.instructions.length).toBeLessThan(body.length);
    expect(detail.instructions.length).toBeLessThanOrEqual(SKILL_BODY_LIMIT + 200);
    expect(detail.instructions).toContain("обрезано, полный файл: ");
    expect(detail.instructions).toContain(path.join("long-skill", "SKILL.md"));
  }));

  it("taskflow_skills есть в стартовом наборе карточки и в замере её контекста", withRoleHome(async (home) => {
    expect(CARD_STARTER_TOOLS).toContain("taskflow_skills");
    const context = await cardStarterContext({ role: "builder", taskId: "card-skills-probe", mode: "work" });
    const skills = context.parts.find((part) => part.name === "skills");
    expect(skills).toBeUndefined();
  }));

  it("taskflow_skills есть в стартовом наборе чата и в замере стартового контекста", withRoleHome(async (home) => {
    expect(CHAT_STARTER_TOOLS).toContain("taskflow_skills");
    const context = await chatStarterContext({ role: "builder", chatId: "chat-skills-probe", cwd: home.workspace });
    const skills = context.parts.find((part) => part.name === "skills");
    expect(skills).toBeUndefined();
  }));

  it("в чате навыки по смыслу не подбираются: название чата — не работа", withRoleHome(async (home) => {
    // Владелец 01.12.2026: на «Привет» отбор честно ничего не отсекал, но
    // каждый ход платил вызовом эмбеддингов. Слова-триггеры при этом живы —
    // они не требуют «работы» и работают по той же текстовке хода.
    const pick = vi.mocked(selectSkillsByJev);
    pick.mockClear();
    const chat = await createTaskResourceLoader("builder", home.workspace, "CHAT_PROMPT", { title: "Привет", description: "Привет" }, false, [], { skillIndex: false, selectByMeaning: false });
    chat.disposeResources();
    expect(pick).not.toHaveBeenCalled();

    pick.mockClear();
    const card = await createTaskResourceLoader("builder", home.workspace, "CARD_PROMPT", { title: "Карточка", description: "сборка" }, false, [], { skillIndex: false });
    card.disposeResources();
    expect(pick).toHaveBeenCalledTimes(1);
  }));
});
