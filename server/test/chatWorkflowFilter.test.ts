import { describe, expect, it } from "vitest";
import db from "../src/db.js";
import fs from "node:fs";
import { enabledWorkflowPrompt, listChatWorkflows, loadWorkflowDefinitions, setChatWorkflowEnabled } from "../src/lib/chatWorkflows.js";

describe("background behavior preferences", () => {
  it("preserves the three legacy IDs and exposes the approved names, no stages", () => {
    const approaches = loadWorkflowDefinitions();
    expect(approaches.map(w => [w.id,w.title])).toEqual([
      ["sequential-verification", "Последовательно с проверкой"],
      ["self-improvement-cycle", "Обучение на опыте"],
      ["learning-forward", "Освоение нового"],
    ]);
    for (const w of approaches) {
      expect(w.instruction).toBeTruthy();
      expect(w).not.toHaveProperty("stages");
    }
  });

  it("selects just one, keeps the same prompt across turns, and removes it when off", () => {
    const chat = "test-behavior-selection";
    expect(enabledWorkflowPrompt(chat)).toBeNull();
    setChatWorkflowEnabled(chat,"sequential-verification",true);
    const before = enabledWorkflowPrompt(chat);
    expect(before).toContain("фактические ответы инструментов");
    expect(before).toContain("Текущий режим, цель, план и ограничения владельца сохраняются");
    expect(enabledWorkflowPrompt(chat)).toBe(before);
    setChatWorkflowEnabled(chat,"self-improvement-cycle",true);
    expect(listChatWorkflows(chat).filter(w => w.enabled).map(w => w.id)).toEqual(["self-improvement-cycle"]);
    expect(enabledWorkflowPrompt(chat)).toContain("фактическая ошибка");
    setChatWorkflowEnabled(chat,"learning-forward",true);
    expect(enabledWorkflowPrompt(chat)).toContain("реальный пробел знаний");
    setChatWorkflowEnabled(chat,"learning-forward",false);
    expect(enabledWorkflowPrompt(chat)).toBeNull();
  });

  it("legacy stage data cannot advance or change the preference", () => {
    const chat = "test-behavior-legacy";
    setChatWorkflowEnabled(chat,"sequential-verification",true);
    db.exec("CREATE TABLE IF NOT EXISTS chat_workflow_progress (chat_id TEXT, workflow_id TEXT, stage_index INTEGER, updated_at TEXT, PRIMARY KEY(chat_id, workflow_id))");
    db.prepare("INSERT OR REPLACE INTO chat_workflow_progress(chat_id,workflow_id,stage_index,updated_at) VALUES(?,?,?,datetime('now'))").run(chat,"sequential-verification",3);
    const before = enabledWorkflowPrompt(chat);
    expect(before).not.toContain("Текущий этап");
    expect(enabledWorkflowPrompt(chat)).toBe(before);
    expect((db.prepare("SELECT stage_index FROM chat_workflow_progress WHERE chat_id=?").get(chat) as {stage_index:number}).stage_index).toBe(3);
  });

  it("adds the preference to the current system prompt for all modes, not a separate turn", () => {
    const src = fs.readFileSync(new URL("../src/runtime/PiRuntimeAdapter.ts",import.meta.url),"utf8");
    expect(src).toContain('input.chatId && !input.compactOnly ? enabledWorkflowPrompt');
    expect(src).toMatch(/const systemPrompt=roleFiles\.text\+scopedInstruction\+\(behaviorPrompt/);
    expect(src).not.toContain("advanceWorkflowStages");
    expect(src).not.toContain('source: "workflow_stage"');
  });
});
