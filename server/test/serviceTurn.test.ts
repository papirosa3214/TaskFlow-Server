import {expect,it} from "vitest";
import {ServiceTurnTracker} from "../src/runtime/serviceTurn.js";

it("ответ на вопрос владельца не становится служебным, если подсказка пришла позже", () => {
  const t = new ServiceTurnTracker();
  t.observe("read", null);
  t.observe("bash", null);
  t.nudge(); // statusRhythm после работы
  expect(t.serviceTurn).toBe(false);
});

it("хвост после собственного ответа роли — служебный", () => {
  const t = new ServiceTurnTracker();
  t.observe("taskflow_thread_send", "thread_send");
  t.nudge();
  expect(t.serviceTurn).toBe(true);
});

it("работа после подсказки снимает метку", () => {
  const t = new ServiceTurnTracker();
  t.observe("taskflow_thread_send", "thread_send");
  t.nudge();
  t.observe("edit", null);
  expect(t.serviceTurn).toBe(false);
});

it("подсказка в живом вызове группы taskflow_chats тоже видна", () => {
  const t = new ServiceTurnTracker();
  t.observe("taskflow_chats", "thread_send");
  t.nudge();
  expect(t.serviceTurn).toBe(true);
});
