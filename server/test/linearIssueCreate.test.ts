// Создание задачи в Linear (29.11.2026): проверки входа не ходят в сеть и не
// требуют токена, поэтому тест держит договор создания без учётных данных.
import { describe, expect, it } from "vitest";
import { assertIssueInput, createIssue, LinearWriteError } from "../src/runtime/linearWrite.js";

const team = "fb8ec31f-ac74-4832-9f75-b45e00715aee";

describe("Linear issue create", () => {
  it("обрезает заголовок и выбрасывает пустое описание", () => {
    const r = assertIssueInput({ teamId: team, title: "  Долг по Composio  ", description: "   " });
    expect(r.title).toBe("Долг по Composio");
    expect(r.description).toBeUndefined();
  });

  it("отклоняет плохие входные данные до сети", async () => {
    await expect(createIssue({ teamId: "не-uuid", title: "x" })).rejects.toBeInstanceOf(LinearWriteError);
    await expect(createIssue({ teamId: team, title: "   " })).rejects.toThrow(/заголовок/);
    await expect(createIssue({ teamId: team, title: "x", priority: 7 })).rejects.toThrow(/приоритет/);
    await expect(createIssue({ teamId: team, title: "x", stateId: "backlog" })).rejects.toThrow(/статуса/);
    await expect(createIssue({ teamId: team, title: "x", description: "a".repeat(50_001) })).rejects.toThrow(/описание/);
  });

  it("проверка не меняет валидный ввод", () => {
    const input = { teamId: team, title: "Долг", description: "тело", priority: 3 };
    expect(assertIssueInput(input)).toEqual(input);
  });
});
