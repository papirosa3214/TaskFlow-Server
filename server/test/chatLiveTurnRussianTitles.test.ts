import { describe, expect, it } from "vitest";
import { mcpToolTitle, stepDetail } from "../src/runtime/chatLiveTurn.js";

// Владелец 20.11.2026: «все на русском, никаких recall и call role».
describe("подписи шагов — по-русски", () => {
  it("англоязычные имена инструментов называются по-русски", () => {
    const cases: Record<string, string> = {
      taskflow_host_bash: "команда на MacBook",
      taskflow_work_item_submit: "сдача результата этапа",
      taskflow_recall: "поиск в памяти",
      taskflow_call_role: "вызов роли",
      taskflow_tools: "подключение инструментов",
    };
    for (const [tool, title] of Object.entries(cases)) expect(mcpToolTitle(tool)).toBe(title);
  });

  it("описание команды от роли показывается вместо самой команды", () => {
    expect(stepDetail("bash", { command: "git status", description: "Проверить состояние репозитория" })).toBe(
      "Проверить состояние репозитория",
    );
    expect(stepDetail("bash", { command: "git status" })).toBe("git status");
  });
});
