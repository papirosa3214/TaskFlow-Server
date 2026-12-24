// Связи задач в Linear (30.11.2026): проверки входа не ходят в сеть и не
// требуют токена, поэтому договор связи держится без учётных данных.
//
// Зачем операция: стандарт задач (docs/linear-issue-standard.md) требует ставить
// «блокирует» сразу, иначе после импорта теряется порядок работ. До этого
// транспорт записи отдавал пять фиксированных операций, и связи приходилось
// ставить одноразовым скриптом в обход контракта.
import { describe, expect, it } from "vitest";
import { assertRelationInput, createIssueRelation, LinearWriteError } from "../src/runtime/linearWrite.js";

const issue = "b365d0a6-e70c-4886-874c-26eaf3190650";
const other = "0f7198c5-7aee-4791-afd2-f094e5c3bab3";

describe("Linear: связи задач", () => {
  it("проверка не меняет валидный ввод", () => {
    const input = { issueId: issue, relatedIssueId: other, type: "blocks" as const };
    expect(assertRelationInput(input)).toEqual(input);
  });

  it("отклоняет плохие входные данные до сети", async () => {
    await expect(createIssueRelation({ issueId: "не-uuid", relatedIssueId: other, type: "blocks" })).rejects.toBeInstanceOf(
      LinearWriteError,
    );
    await expect(createIssueRelation({ issueId: issue, relatedIssueId: "связь", type: "blocks" })).rejects.toThrow(/связанной/);
    await expect(
      createIssueRelation({ issueId: issue, relatedIssueId: other, type: "зависит" as any }),
    ).rejects.toThrow(/тип связи/);
  });

  it("не даёт связать задачу саму с собой", async () => {
    await expect(createIssueRelation({ issueId: issue, relatedIssueId: issue, type: "blocks" })).rejects.toThrow(/саму с собой/);
  });
});
