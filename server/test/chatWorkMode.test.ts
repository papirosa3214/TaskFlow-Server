/**
 * Канон режимов чата (server/src/runtime/chatWorkMode.ts): парсинг, политика
 * инструментов, блок промпта, бюджет хода и минимум источников в «Исследовании».
 * Тест не поднимает сервер и не ходит в базу — только чистые функции.
 */
import { describe, expect, it } from "vitest";
import {
  CHAT_WORK_MODES,
  MODE_SPEC,
  modeAllowsTool,
  parseChatWorkMode,
  goalStatus,
  stripGoalMark,
} from "../src/runtime/chatWorkMode.js";
import { chatModePromptBlock } from "../src/runtime/instructionResources.js";
import { researchSources, RESEARCH_NO_SOURCES_WARNING } from "../src/runtime/chatResearchDocument.js";
import { chargeTurnBudget, isTurnBudgetErrorResult, isTurnBudgetExhaustedText, resetTurnBudget, turnBudgetNotice, turnBudgetUsed, withTurnBudget } from "../src/runtime/turnBudget.js";

describe("parseChatWorkMode", () => {
  it("принимает все пять режимов", () => {
    for (const mode of CHAT_WORK_MODES) expect(parseChatWorkMode(mode)).toBe(mode);
  });
  it("по умолчанию работа, чужое значение — ошибка", () => {
    expect(parseChatWorkMode(undefined)).toBe("work");
    expect(() => parseChatWorkMode("nonsense")).toThrow();
  });
});

describe("MODE_SPEC", () => {
  it("описан каждый режим с рамками и стопом", () => {
    for (const mode of CHAT_WORK_MODES) {
      const spec = MODE_SPEC[mode];
      expect(spec.title).toBeTruthy();
      expect(spec.responseFormat).toBeTruthy();
      expect(spec.stopWhen).toBeTruthy();
    }
  });
  it("исследование требует источников, план — только чтение", () => {
    expect(MODE_SPEC.deep_research.requiresSources).toBe(true);
    expect(MODE_SPEC.plan.allowedTools).toBe("read-only");
  });
});

describe("modeAllowsTool", () => {
  it("в плане режет запись и разрешает чтение", () => {
    expect(modeAllowsTool("plan", "read")).toBe(true);
    expect(modeAllowsTool("plan", "taskflow_doc_read")).toBe(true);
    expect(modeAllowsTool("plan", "write")).toBe(false);
    expect(modeAllowsTool("plan", "taskflow_work_plan")).toBe(false);
    expect(modeAllowsTool("plan", "mcp__taskflow__read")).toBe(true);
    expect(modeAllowsTool("plan", "things_today")).toBe(true);
  });
  it("в работе не ограничивает", () => {
    expect(modeAllowsTool("work", "write")).toBe(true);
    expect(modeAllowsTool("work", "bash")).toBe(true);
  });
});

describe("chatModePromptBlock", () => {
  it("режим доходит до промпта с целью и рамками", () => {
    const block = chatModePromptBlock("plan");
    expect(block).toContain("Режим работы");
    expect(block).toContain("Цель режима");
    expect(block).toContain("Остановиться");
  });
  it("у исследования называет обязательные источники", () => {
    expect(chatModePromptBlock("deep_research")).toContain("источники");
  });
});

describe("turnBudget", () => {
  it("работа упирается в потолок, после — отказ", () => {
    const run = "test-run-work";
    resetTurnBudget(run);
    let refusal: string | null = null;
    for (let i = 0; i < 500 && !refusal; i++) refusal = chargeTurnBudget(run, "work");
    expect(refusal).toBeTruthy();
    expect(refusal).toContain("бюджет");
  });
});

describe("researchSources", () => {
  it("менее трёх источников — неполный ответ", () => {
    expect(researchSources("см. https://a.example и всё").ok).toBe(false);
    expect(RESEARCH_NO_SOURCES_WARNING).toContain("трёх");
  });
  it("три ссылки и заметка — достаточно", () => {
    const text = "https://a.example https://b.example https://c.example note://1234abcd-1111-2222-3333-444455556666";
    expect(researchSources(text).ok).toBe(true);
  });
});

describe("goalStatus", () => {
  it("маркер читается из последней строки и вырезается из текста", () => {
    const text = "Сделал шаг.\nЦЕЛЬ: ДОСТИГНУТА";
    expect(goalStatus(text)).toBe("done");
    expect(stripGoalMark(text)).toBe("Сделал шаг.");
  });
});


describe("turnBudget notices and native wrapper", () => {
  it("предупреждает на 50/80/95/100% и отклоняет вызов сверх лимита", () => {
    const run = "test-run-notices";
    resetTurnBudget(run);
    const notices: Array<[number, string]> = [];
    for (let i = 1; i <= 20; i++) {
      expect(chargeTurnBudget(run, "work")).toBeNull();
      const notice = turnBudgetNotice(run, "work");
      if (notice) notices.push([i, notice]);
    }
    expect(notices.map(([n]) => n)).toEqual([10, 16, 19, 20]);
    expect(notices[0][1]).toContain("50%");
    expect(notices[1][1]).toContain("80%");
    expect(notices[2][1]).toContain("95%");
    expect(notices[3][1]).toContain("достигнут");
    expect(chargeTurnBudget(run, "work")).toContain("бюджет 20");
  });

  it("отказ по бюджету распознаётся в тексте ошибки и в результате tool-вызова", () => {
    expect(isTurnBudgetExhaustedText("Режим «Работа»: исчерпан бюджет 20 вызовов за ход. Дай итог — что сделано, что осталось — и остановись.")).toBe(true);
    expect(isTurnBudgetExhaustedText("обычная ошибка инструмента")).toBe(false);
    expect(isTurnBudgetErrorResult({ content: [{ type: "text", text: "Режим «Работа»: исчерпан бюджет 20 вызовов за ход. Дай итог." }] })).toBe(true);
    expect(isTurnBudgetErrorResult({ content: [{ type: "text", text: "другое" }] })).toBe(false);
  });

  it("withTurnBudget добавляет предупреждение в результат и не считает вложенный вызов дважды", async () => {
    const run = "test-run-wrapper";
    resetTurnBudget(run);
    const inner = { name: "inner", execute: async () => ({ content: [{ type: "text", text: "ok" }] }) };
    const outer = { name: "outer", execute: async () => {
      const res: any = await wrapped[0].execute("id", {});
      return res;
    }};
    const wrapped = withTurnBudget([inner, outer], run, "work");
    let last: any;
    for (let i = 1; i <= 9; i++) last = await wrapped[0].execute("id", {});
    expect((last.content as any[]).some((p) => /50%/.test(p.text ?? ""))).toBe(false);
    last = await wrapped[0].execute("id", {});
    expect((last.content as any[]).some((p) => /50%/.test(p.text ?? ""))).toBe(true);
    // Вызов outer внутри уже обёрнутого инструмента не должен тратить второй вызов.
    resetTurnBudget(run);
    await wrapped[1].execute("id", {});
    expect(turnBudgetUsed(run)).toBe(1);
  });
});
