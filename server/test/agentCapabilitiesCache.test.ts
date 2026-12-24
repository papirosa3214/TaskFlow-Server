// Возможности внешнего агента (модели, уровни) — в БД, а не в памяти процесса.
//
// Владелец 02.12.2026: «чтобы у Гермеса не появлялись пустые сессии». Опрос
// агента поднимает процесс и открывает ACP-сессию — после неё в приложении
// агента остаётся пустая карточка. Поэтому показ пикера берёт ответ из БД, а
// опрос идёт только по явному refresh или когда сохраняют модель.
import { beforeAll, describe, expect, it } from "vitest";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import {
  externalAgentCatalog,
  readAgentCapabilities,
  saveAgentCapabilities,
} from "../src/runtime/externalAgentSession.js";

const RUNTIME = "hermes";

beforeAll(() => {
  migrate();
  runMigrations();
  db.prepare("DELETE FROM agent_capabilities WHERE runtime_key = ?").run(RUNTIME);
});

describe("agent_capabilities", () => {
  it("сохраняет и читает ответ агента", () => {
    saveAgentCapabilities(
      RUNTIME,
      {
        models: [{ id: "custom:modelgo:deepseek-v4.1-flash", title: "ModelGO · deepseek-v4.1-flash" }],
        thinkingLevels: ["off", "low", "high"],
        currentModel: "custom:modelgo:deepseek-v4.1-flash",
        currentThinkingLevel: "high",
      },
      null,
    );
    const stored = readAgentCapabilities(RUNTIME);
    expect(stored?.models).toHaveLength(1);
    expect(stored?.models[0].id).toBe("custom:modelgo:deepseek-v4.1-flash");
    expect(stored?.thinkingLevels).toEqual(["off", "low", "high"]);
    expect(stored?.currentThinkingLevel).toBe("high");
  });

  it("пикер получает модели из БД, не поднимая агента", async () => {
    // Процесс агента не запускается: ответ есть в таблице, значит ранний выход.
    const catalog = await externalAgentCatalog(RUNTIME);
    expect(catalog.models.map((m) => m.id)).toEqual(["custom:modelgo:deepseek-v4.1-flash"]);
  });

  it("пустой прошлый ответ не превращается в пустой каталог навсегда", () => {
    saveAgentCapabilities(
      "claude_code",
      { models: [], thinkingLevels: [], currentModel: null, currentThinkingLevel: null },
      "агент не ответил",
    );
    expect(readAgentCapabilities("claude_code")).toBeNull();
  });
});
