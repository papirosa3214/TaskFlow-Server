import {expect,it} from "vitest";
import {StatusRhythmGuard, STATUS_RHYTHM_TEXT, statusToolName} from "../src/runtime/statusRhythmGuard.js";

const step = (g: StatusRhythmGuard, n = 1) => {
  let last: string | null = null;
  for (let i = 0; i < n; i += 1) last = g.observe("read", { path: "src/index.ts" });
  return last;
};

it("дефолт — раз в 40 шагов и не больше двух подсказок за ход (29.11.2026)", () => {
  const g = new StatusRhythmGuard();
  expect(step(g, 39)).toBeNull();
  expect(step(g, 1)).toBe(STATUS_RHYTHM_TEXT);
  expect(g.firedCount).toBe(1);
  // Второе срабатывание — после паузы 40 шагов и ещё 40 без сообщения, дальше молчим.
  expect(step(g, 79)).toBeNull();
  expect(step(g, 1)).toBe(STATUS_RHYTHM_TEXT);
  expect(step(g, 200)).toBeNull();
  expect(g.firedCount).toBe(2);
});

it("молчит до N шагов и срабатывает на N-м", () => {
  const g = new StatusRhythmGuard({ stepsWithoutStatus: 5, cooldownSteps: 5 });
  expect(step(g, 4)).toBeNull();
  expect(g.firedCount).toBe(0);
  expect(step(g, 1)).toBe(STATUS_RHYTHM_TEXT);
  expect(g.firedCount).toBe(1);
});

it("сообщение роли в чат сбрасывает счётчик", () => {
  const g = new StatusRhythmGuard({ stepsWithoutStatus: 4, cooldownSteps: 4 });
  expect(step(g, 3)).toBeNull();
  expect(g.observe("taskflow_thread_send", { message_id: "m1", text: "пишу" })).toBeNull();
  expect(g.stepsSinceStatus).toBe(0);
  expect(step(g, 3)).toBeNull();
  expect(step(g, 1)).toBe(STATUS_RHYTHM_TEXT);
});

it("сообщение через шлюз taskflow тоже считается статусом", () => {
  const g = new StatusRhythmGuard({ stepsWithoutStatus: 3, cooldownSteps: 3 });
  step(g, 2);
  expect(g.observe("taskflow", { action: "thread_send", message_id: "m1", text: "готово" })).toBeNull();
  expect(g.stepsSinceStatus).toBe(0);
});

it("живая группа taskflow_chats с action=thread_send снимает счётчик", () => {
  const g = new StatusRhythmGuard({ stepsWithoutStatus: 4, cooldownSteps: 4 });
  expect(step(g, 3)).toBeNull();
  expect(g.observe("taskflow_chats", { action: "thread_send", args: { message_id: "m1", text: "пишу" } })).toBeNull();
  expect(g.stepsSinceStatus).toBe(0);
  expect(step(g, 3)).toBeNull();
  expect(step(g, 1)).toBe(STATUS_RHYTHM_TEXT);
});

it("группа с другим действием статусом не считается", () => {
  // порог выше проверяемого шага, чтобы изолировать «счётчик не сбрасывается»
  const g = new StatusRhythmGuard({ stepsWithoutStatus: 5, cooldownSteps: 5 });
  expect(step(g, 2)).toBeNull();
  expect(g.observe("taskflow_chats", { action: "chat_read" })).toBeNull();
  expect(g.stepsSinceStatus).toBe(3);
});

it("taskflow_batch со статусной операцией внутри снимает счётчик", () => {
  const g = new StatusRhythmGuard({ stepsWithoutStatus: 4, cooldownSteps: 4 });
  expect(step(g, 3)).toBeNull();
  expect(
    g.observe("taskflow_batch", {
      ops: [
        { action: "task", args: { id: "t1" } },
        { action: "thread_send", args: { to: "builder", text: "статус" } },
      ],
    }),
  ).toBeNull();
  expect(g.stepsSinceStatus).toBe(0);
});

it("taskflow_batch без сообщения в чат счётчик не снимает", () => {
  // порог выше проверяемого шага, чтобы изолировать «счётчик не сбрасывается»
  const g = new StatusRhythmGuard({ stepsWithoutStatus: 6, cooldownSteps: 6 });
  expect(step(g, 3)).toBeNull();
  expect(g.observe("taskflow_batch", { ops: [{ action: "recall", args: { query: "x" } }] })).toBeNull();
  expect(g.stepsSinceStatus).toBe(4);
});

it("после срабатывания молчит свой cooldown, потом снова срабатывает", () => {
  const g = new StatusRhythmGuard({ stepsWithoutStatus: 3, cooldownSteps: 4 });
  expect(step(g, 3)).toBe(STATUS_RHYTHM_TEXT);
  expect(step(g, 4)).toBeNull();
  expect(step(g, 3)).toBe(STATUS_RHYTHM_TEXT);
  expect(g.firedCount).toBe(2);
});

it("при выключенном гейте указание не выдаётся", () => {
  let enabled = false;
  const g = new StatusRhythmGuard({ stepsWithoutStatus: 2, enabled: () => enabled });
  expect(step(g, 20)).toBeNull();
  expect(g.firedCount).toBe(0);
  enabled = true;
  expect(step(g, 2)).toBe(STATUS_RHYTHM_TEXT);
});

it("статические инструменты статуса и их имена распознаются", () => {
  expect(statusToolName("TaskFlow_Thread_Send")).toBe("taskflow_thread_send");
  expect(statusToolName("taskflow_chats", { action: "thread_send" })).toBe("taskflow_thread_send");
  expect(statusToolName("taskflow_chats", { action: "chat_read" })).toBe("taskflow_chat_read");
  expect(statusToolName("read", { path: "a" })).toBe("read");
});

it("живой двойной префикс pi (taskflow_taskflow_thread_send) снимает счётчик", () => {
  // реальное имя инструмента в живых сессиях: pi ставит имя MCP-сервера перед
  // именем операции, получается taskflow_taskflow_thread_send (логи 2026-11-14)
  expect(statusToolName("taskflow_taskflow_thread_send")).toBe("taskflow_thread_send");
  expect(statusToolName("taskflow_taskflow_thread_send")).toBe("taskflow_thread_send");
  const g = new StatusRhythmGuard({ stepsWithoutStatus: 4, cooldownSteps: 4 });
  expect(step(g, 3)).toBeNull();
  expect(g.observe("taskflow_taskflow_thread_send", { to: "builder", text: "статус" })).toBeNull();
  expect(g.stepsSinceStatus).toBe(0);
});

it("в указании сказано, что делать: фраза в чат и вопрос на развилке", () => {
  expect(STATUS_RHYTHM_TEXT).toContain("taskflow_thread_send");
  expect(STATUS_RHYTHM_TEXT).toContain("вопрос");
});
