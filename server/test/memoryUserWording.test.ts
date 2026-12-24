import { describe, expect, it } from "vitest";

// Название технического движка — внутренняя диагностика, а не часть ответа роли.
// Пользователь работает с «памятью TaskFlow»; имя не должно просачиваться в чат,
// Live Activity или подсказки инструментов.
const ENGINE_NAME = /mnemosyne|мнемосин/i;

describe("пользовательские строки памяти TaskFlow", () => {
  it("не называют движок в инструкциях и описании инструмента", async () => {
    const { INSTRUCTION_DEFAULTS } = await import("../src/runtime/instructionDefaults.js");
    expect(ENGINE_NAME.test(String(INSTRUCTION_DEFAULTS["tool.mcp.taskflow_remember"]))).toBe(false);
  });

  it("не называют движок в контексте роли", async () => {
    const { roleProjectContext } = await import("../src/runtime/roleProjectContext.js");
    const context = await roleProjectContext({ role: "secretary", query: "проверка памяти" });
    expect(context).toContain("taskflow_recall");
    expect(context).toContain("taskflow_remember");
    expect(ENGINE_NAME.test(context)).toBe(false);
  });

  it("не называют движок в статусе поиска по памяти", async () => {
    const { roomActivity } = await import("../src/runtime/chatLiveActivity.js");
    const activity = roomActivity(
      "Чат",
      [{
        turn_id: "memory-turn",
        user_id: "role_secretary",
        started_at: "2026-11-25T12:00:00.000Z",
        items: [{ kind: "step", tool: "taskflow_recall", status: "running" }],
      }],
      { running: [], queued: [] },
      [],
    );
    expect(activity.actionTitle).toBe("Поиск в памяти");
    expect(ENGINE_NAME.test(activity.actionTitle)).toBe(false);
  });

  it("ошибка записи объясняет недоступность памяти без имени движка", async () => {
    const { remember } = await import("../src/lib/memory.js");
    const previousRolesDir = process.env.TASKFLOW_ROLES_DIR;
    process.env.TASKFLOW_ROLES_DIR = "/dev/null/taskflow-memory-unwritable";
    try {
      await expect(remember(
        { text: "Проверка пользовательского текста ошибки памяти", kind: "fact", scope: "team" },
        { id: "owner-test", kind: "owner" } as never,
      )).rejects.toThrow(/^память TaskFlow недоступна: запись не сохранена/);
    } finally {
      if (previousRolesDir === undefined) delete process.env.TASKFLOW_ROLES_DIR;
      else process.env.TASKFLOW_ROLES_DIR = previousRolesDir;
    }
  });
});
