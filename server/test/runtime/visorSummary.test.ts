import { describe, it, expect } from "vitest";
import { formatVisorSummary, visorQuestionPayload, visorQuestionText } from "../../src/runtime/visorSummary.js";

const review = {
  summary: "Работа сдана без проверки",
  findings: [{
    severity: "warning" as const,
    problem: "Заявил об исправлении без теста",
    requirement: "Прогнать тесты",
    requirement_id: "owner-1",
    evidence_ids: ["a1"],
    uncertainty: "Лог теста не найден",
  }],
  rejected: [],
};
const snapshot = {
  context: { runId: "run-1", chatId: "", roleId: "role_builder", taskId: "task-1", subtaskId: "slot-1" },
  reason: "completion_claim",
  at_run_end: true,
  sequence: 3,
  coverageGap: 0,
  requirements: [{ id: "owner-1", text: "Прогнать тесты" }],
  actions: [],
  messages: [],
};

describe("сводка Visor в карточку", () => {
  it("показывает кто, что именно и на каком основании", () => {
    const text = formatVisorSummary(review, snapshot);
    expect(text).toContain("role_builder");
    expect(text).toContain("задача task-1, этап slot-1");
    expect(text).toContain("Заявил об исправлении без теста");
    expect(text).toContain("Основание: a1");
    expect(text).toContain("конец хода");
  });

  it("скрывает секреты, попавшие в текст проверки", () => {
    const text = formatVisorSummary({ ...review, summary: "token=secret123" }, snapshot);
    expect(text).not.toContain("secret123");
    expect(text).toContain("[REDACTED]");
  });

  it("карточка вопроса показывает предмет возражения, а не общий текст", () => {
    const payload = visorQuestionPayload(review, snapshot);
    expect(payload.questions[0].question).toContain("Заявил об исправлении без теста");
    expect(payload.questions[0].question).toContain("роль builder");
    expect(payload.questions[0].question).toContain("Нужно ваше решение");
    expect(payload.questions[0].question).not.toContain("Визор нашёл расхождение в ходе роли");
    expect(payload.questions[0].options.map((o) => o.label)).toEqual([
      "Пропустить", "Остановиться и разобрать",
    ]);
    expect(payload.note).toContain("Основание: a1");
    expect(visorQuestionText(review, snapshot)).toBe(payload.questions[0].question);
  });
});
