// Инструменты карточного хода (владелец 19.11.2026): узкий стартовый набор,
// ступенчатый загрузчик (категории → имена → схемы) и машины только с привязкой.
//
// Тест держит цену старта: схемы активных инструментов карточки укладываются в
// 17 000 символов. Разрастутся — тест скажет числом, а не «стало медленнее».
import { beforeAll, describe, expect, it } from "vitest";
import db, { migrate } from "../../src/db.js";
import { runMigrations } from "../../src/migrations.js";
import { seedRoleAccounts } from "../helpers/seedOwner.js";
import { buildRoleToolCatalog, cardStarterNames, cardHasHost, CARD_STARTER_TOOLS } from "../../src/runtime/roleToolCatalog.js";

const TASK_ID = "t-card-tools";
const SLOT_ID = "s-card-tools-builder";

function fakeSession() {
  let active: string[] = [];
  return {
    getActiveToolNames: () => active,
    setActiveToolsByName: (names: string[]) => { active = [...names]; },
  };
}

function schemaChars(catalog: ReturnType<typeof buildRoleToolCatalog>): number {
  const byName = new Map<string, any>();
  for (const tool of [...catalog.customTools, ...catalog.operations] as any[]) byName.set(tool.name, tool);
  return catalog.activeNames.reduce((sum, name) => sum + JSON.stringify(byName.get(name)?.parameters ?? {}).length, 0);
}

function cardCatalog(role: string) {
  return buildRoleToolCatalog({ role, mode: "work", runId: "card-tools", taskId: TASK_ID, subtaskId: SLOT_ID });
}

beforeAll(() => {
  migrate();
  runMigrations();
  seedRoleAccounts(db);
});

describe("инструменты карточки", () => {
  it("стартовые схемы карточки дешевле 17 000 символов", () => {
    for (const role of ["builder", "critic_verifier"]) {
      const catalog = cardCatalog(role);
      const chars = schemaChars(catalog);
      console.log(`${role}: активных ${catalog.activeNames.length}, схем ${chars} символов`);
      expect(chars, `${role}: схемы карточного старта`).toBeLessThan(17_000);
    }
  });

  it("в старте карточки только шаг, карточка, владелец, план, загрузчик, пакет и веб-поиск", () => {
    const names = new Set(cardCatalog("builder").activeNames);
    for (const name of ["taskflow_step", "taskflow_work_plan", "taskflow_ask_owner", "taskflow_tools", "taskflow_batch"]) {
      expect(names.has(name), name).toBe(true);
    }
    // Чужие наборы в карточку не подмешиваются: чат, память, машины без привязки.
    for (const name of ["taskflow_chats", "taskflow_memory", "taskflow_host", "taskflow_hosts", "taskflow_knowledge"]) {
      expect(names.has(name), name).toBe(false);
    }
  });

  it("машины и база знаний — только по адресу", () => {
    // Без привязки к машине команд на хосте нет, с привязкой — есть.
    expect(cardHasHost({ taskId: TASK_ID, subtaskId: SLOT_ID, role: "builder" })).toBe(false);
    expect(cardStarterNames("builder").has("taskflow_host")).toBe(false);
    expect(cardStarterNames("builder").has("taskflow_chats")).toBe(false);
    const withHost = cardStarterNames("builder", { hasHost: true });
    expect(withHost.has("taskflow_host")).toBe(true);
    expect(withHost.has("taskflow_hosts")).toBe(true);
    // База знаний в старте — только у секретаря.
    expect(cardStarterNames("builder").has("taskflow_knowledge")).toBe(false);
    expect(cardStarterNames("secretary").has("taskflow_knowledge")).toBe(true);
    // Базовый набор не зависит от роли.
    for (const name of CARD_STARTER_TOOLS) expect(cardStarterNames("builder").has(name), name).toBe(true);
  });

  it("без аргументов загрузчик показывает только категории", async () => {
    const catalog = cardCatalog("builder");
    catalog.attachSession(fakeSession());
    const result: any = await catalog.loader.tool.execute("call-1", {});
    const text = String(result?.content?.[0]?.text ?? "");
    const payload = JSON.parse(text);
    expect(Array.isArray(payload.categories)).toBe(true);
    expect(payload.categories.length).toBeLessThanOrEqual(10);
    expect(payload.categories.length).toBeGreaterThan(0);
    for (const item of payload.categories) {
      expect(Object.keys(item).sort()).toEqual(["count", "id", "title"]);
      expect(item.count).toBeGreaterThan(0);
      expect(item.title).toMatch(/[А-Яа-яЁё]/);
    }
    // Ни имён, ни описаний: следующая ступень открывает их отдельно.
    expect(text).not.toContain("taskflow_");
  });

  it("category отдаёт имена с полями, names подключает схемы", async () => {
    const catalog = cardCatalog("builder");
    const session = fakeSession();
    catalog.attachSession(session);
    const categories = JSON.parse(String((await catalog.loader.tool.execute("call-2", {}) as any)?.content?.[0]?.text ?? "{}")).categories;
    const id = categories[0].id;
    const second: any = await catalog.loader.tool.execute("call-3", { category: id });
    const step = JSON.parse(String(second?.content?.[0]?.text ?? "{}"));
    expect(step.category).toBe(id);
    expect(step.tools.length).toBeGreaterThan(0);
    for (const name of step.tools) expect(typeof step.fields[name]).toBe("string");
    expect(step.fields[step.tools[0]]).not.toBe("");
    // Схемы приходят только на третьей ступени — после подключения по именам.
    const name = step.tools[0];
    await catalog.loader.tool.execute("call-4", { names: [name] });
    expect(session.getActiveToolNames()).toContain(name);
  });
});
