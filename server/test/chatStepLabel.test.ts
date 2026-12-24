import { describe, it, expect } from "vitest";
import { chatStepLabel } from "../src/runtime/chatStepLabel.js";

describe("подпись шага хода роли для Telegram", () => {
  it("берёт имя инструмента с события запуска и добавляет главный аргумент", () => {
    expect(chatStepLabel({ type: "tool_execution_start", toolName: "bash", args: { command: "npm test" } })).toBe("bash — npm test");
    expect(chatStepLabel({ type: "tool_execution_start", toolName: "read_file", args: { path: "server/src/index.ts" } })).toBe("read_file — server/src/index.ts");
  });


  it("видит шаг и в потоке модели (toolcall_start)", () => {
    expect(chatStepLabel({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", toolName: "web_search", args: { query: "telegram sendMessageDraft" } } })).toBe("web_search — telegram sendMessageDraft");
  });

  it("без имени инструмента шага нет — пустая подпись не нужна", () => {
    expect(chatStepLabel({ type: "message_update", assistantMessageEvent: { type: "toolcall_start" } })).toBeNull();
    expect(chatStepLabel({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", toolName: "   " } })).toBeNull();
    expect(chatStepLabel({ type: "message_end", text: "готово" })).toBeNull();
    expect(chatStepLabel(null)).toBeNull();
  });

  it("длинный аргумент обрезается, многострочный схлопывается в одну строку", () => {
    const long = chatStepLabel({ type: "tool_execution_start", toolName: "bash", args: { command: `npm run build -- ${"x".repeat(80)}` } }) ?? "";
    expect(long.length).toBeLessThanOrEqual("bash — ".length + 61);
    expect(long.endsWith("…")).toBe(true);
    const multi = chatStepLabel({ type: "tool_execution_start", toolName: "bash", args: { command: "cd /home/taskflow\nnpm run deploy -- --force" } }) ?? "";
    expect(multi).toBe("bash — cd /home/taskflow");
    expect(multi).not.toContain("\n");
  });

  it("незнакомые аргументы не мешают: остаётся только имя", () => {
    expect(chatStepLabel({ type: "tool_execution_start", toolName: "mcp__mnemosyne__recall", args: { depth: 3 } })).toBe("mcp__mnemosyne__recall");
  });
});
