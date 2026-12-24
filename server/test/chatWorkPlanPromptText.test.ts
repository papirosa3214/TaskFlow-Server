// Текст подсказки чек-листа — чистая функция, без базы и приложения.
// Владелец 30.11.2026: роль должна знать правила публикации ДО отказа,
// а не узнавать лимит из 400 «Для сдачи нужен result…».
import { it, expect } from "vitest";
import { chatWorkPlanPromptText } from "../src/lib/subtaskWorkPlan.js";

const view = {
  chat_id: "c",
  role_id: "r",
  revision: 2,
  status: "active",
  current_item_id: "implement",
  items: [
    { id: "inspect", title: "Изучить контракт", state: "done" },
    { id: "implement", title: "Реализовать", state: "in_progress" },
  ],
} as any;

it("подсказка заранее говорит предел result — 400 символов", () => {
  const text = chatWorkPlanPromptText(view);
  expect(text).toContain("taskflow_work_item_submit с item_id implement");
  expect(text).toContain("400 символов");
  expect(text).toContain("taskflow_doc_write");
});
