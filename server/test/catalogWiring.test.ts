// Подключение подсказок в каталоге ролей: срабатывает только в чате Помощника.
import { beforeAll, describe, expect, it } from "vitest";
import db, { migrate } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { buildRoleToolCatalog } from "../src/runtime/roleToolCatalog.js";
import { seedRoleAccounts } from "./helpers/seedOwner.js";

beforeAll(() => {
  migrate();
  runMigrations();
  seedRoleAccounts(db);
});

describe("подключение подсказок в каталоге ролей", () => {
  it("чат Помощника: отказ инструмента получает подсказку в тексте результата", async () => {
    const catalog = buildRoleToolCatalog({ role: "secretary", mode: "work", runId: "hint-test", chatId: "chat-hint", messageId: "m1" });
    await catalog.onAgentEvent({ type: "tool_execution_start", toolCallId: "call-1", toolName: "taskflow_host_bash", args: {} });
    const result = { content: [{ type: "text", text: "машина «server-110» сейчас офлайн" }] };
    await catalog.onAgentEvent({ type: "tool_execution_end", toolCallId: "call-1", toolName: "taskflow_host_bash", isError: true, result });
    expect(result.content[0].text).toContain("Что делать:");
    expect(result.content[0].text).toContain("taskflow_hosts");
  });

  it("чат другой роли: текст отказа не меняется", async () => {
    const catalog = buildRoleToolCatalog({ role: "researcher", mode: "work", runId: "hint-test-2", chatId: "chat-hint", messageId: "m2" });
    await catalog.onAgentEvent({ type: "tool_execution_start", toolCallId: "call-2", toolName: "taskflow_host_bash", args: {} });
    const result = { content: [{ type: "text", text: "машина «server-110» сейчас офлайн" }] };
    await catalog.onAgentEvent({ type: "tool_execution_end", toolCallId: "call-2", toolName: "taskflow_host_bash", isError: true, result });
    expect(result.content[0].text).toBe("машина «server-110» сейчас офлайн");
  });
});
