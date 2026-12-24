import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import { withToolIntent, toolIntent, TOOL_INTENT_MARK } from "../src/runtime/toolIntent.js";
import { presentedToolCall, stepDetail } from "../src/runtime/chatLiveTurn.js";

// Владелец 20.11.2026: действие описывает сама роль, одной живой фразой по-русски.
describe("фраза действия от роли (intent)", () => {
  it("поле добавляется в схему и снимается перед исполнением", async () => {
    let received: any;
    const tool = {
      name: "bash",
      description: "x",
      parameters: Type.Object({ command: Type.String() }),
      execute: async (_id: string, args: any) => { received = args; return { content: [] }; },
    };
    const wrapped = withToolIntent(tool as any);
    expect(Object.keys((wrapped as any).parameters.properties)).toEqual(["command", "intent"]);
    await (wrapped as any).execute("1", { command: "ls", intent: "Смотрю, что лежит в папке" });
    expect(received).toEqual({ command: "ls" });
    expect(withToolIntent(wrapped as any)).toBe(wrapped);
  });

  it("фраза показывается в подписи шага с разделителем; без неё — как раньше", () => {
    expect(stepDetail("bash", { command: "git status", intent: "Проверяю, что осталось незакоммиченным" }))
      .toBe(TOOL_INTENT_MARK + "Проверяю, что осталось незакоммиченным");
    expect(stepDetail("bash", { command: "git status" })).toBe("git status");
    expect(toolIntent({ intent: "   " })).toBeNull();
  });

  it("фраза переживает раскрытие шлюза taskflow", () => {
    const presented = presentedToolCall("taskflow", {
      action: "invoke", operation: "taskflow_recall", arguments: { query: "лимиты" }, intent: "Ищу в памяти, что решали про лимиты",
    });
    expect(presented.tool).toBe("taskflow_recall");
    expect(stepDetail(presented.tool, presented.args)).toBe(TOOL_INTENT_MARK + "Ищу в памяти, что решали про лимиты");
  });
});
