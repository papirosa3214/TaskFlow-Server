import { describe, it, expect } from "vitest";
import {
  assembleChatFacts,
  assembleTopicFacts,
  decideDelivery,
  saturated,
} from "./deliveryDecision.js";
import type { DeliveryFacts, DeliveryTrigger } from "../ports/delivery.js";

/**
 * Правило доставки — проверяем поведение (решение + план действий), а не
 * порядок строк. Каждая клетка таблицы из шапки `deliveryDecision.ts` имеет
 * свой тест: 56 «reject» в истории были именно про непроверенные клетки.
 */
describe("deliveryDecision", () => {
  const chatTrigger: DeliveryTrigger = {
    entry: "chat",
    messageId: "msg-1",
    chatId: "dm:chat-1",
    roleId: "secretary",
    text: "привет",
  };
  const topicTrigger: DeliveryTrigger = { ...chatTrigger, entry: "topic", chatId: "task-1" };

  const facts = (patch: Partial<DeliveryFacts> = {}): DeliveryFacts => ({
    runs: 0,
    run: null,
    alreadyInRun: false,
    startingSlots: 0,
    startingSlot: null,
    ...patch,
  });

  const run = { runId: "run-1", taskId: "task-1", subtaskId: "sub-1" };
  const slot = { subtaskId: "sub-start", taskId: "task-1" };

  it("насыщает счётчик на двух и больше", () => {
    expect(saturated(0)).toBe(0);
    expect(saturated(1)).toBe(1);
    expect(saturated(2)).toBe(2);
    expect(saturated(9)).toBe(2);
  });

  it("два и больше ходов — busy без действий, что бы ещё ни было известно", () => {
    const result = decideDelivery(
      chatTrigger,
      facts({ runs: 2, alreadyInRun: true, startingSlots: 1, startingSlot: slot })
    );

    expect(result).toEqual({ decision: "busy", effects: [] });
  });

  it("свободная роль без слота в старте — idle, очередь решает маршрут", () => {
    expect(decideDelivery(chatTrigger, facts({ runs: 0 }))).toEqual({ decision: "idle", effects: [] });
    expect(decideDelivery(topicTrigger, facts({ runs: 0 }))).toEqual({ decision: "idle", effects: [] });
  });

  it("чат: один слот в старте — queued, сообщение в инбокс и в координацию", () => {
    const result = decideDelivery(chatTrigger, facts({ startingSlots: 1, startingSlot: slot }));

    expect(result.decision).toBe("queued");
    expect(result.effects).toEqual([
      { kind: "inbox", subtaskId: "sub-start" },
      { kind: "coordination", taskId: "task-1", subtaskId: "sub-start" },
    ]);
  });

  it("чат: несколько слотов в старте — busy, гадать нельзя", () => {
    const result = decideDelivery(chatTrigger, facts({ startingSlots: 2, startingSlot: null }));

    expect(result).toEqual({ decision: "busy", effects: [] });
  });

  it("тема: старт слота — busy и только инбокс, без координации", () => {
    const result = decideDelivery(topicTrigger, facts({ startingSlots: 1, startingSlot: slot }));

    expect(result.decision).toBe("busy");
    expect(result.effects).toEqual([{ kind: "inbox", subtaskId: "sub-start" }]);
  });

  it("тема: старт есть, слот не разрешился — busy без действий", () => {
    const result = decideDelivery(topicTrigger, facts({ startingSlots: 1, startingSlot: null }));

    expect(result).toEqual({ decision: "busy", effects: [] });
  });

  it("роль в ходе: сообщение уже подмешано — queued, второго steer нет", () => {
    const result = decideDelivery(chatTrigger, facts({ runs: 1, run, alreadyInRun: true }));

    expect(result).toEqual({ decision: "queued", effects: [] });
  });

  it("роль в ходе со слотом — working, полный план в старом порядке", () => {
    const result = decideDelivery(chatTrigger, facts({ runs: 1, run }));

    expect(result.decision).toBe("working");
    expect(result.effects).toEqual([
      { kind: "retagQueue", subtaskId: "sub-1" },
      { kind: "inbox", subtaskId: "sub-1" },
      { kind: "ack" },
      { kind: "coordination", taskId: "task-1", subtaskId: "sub-1" },
      { kind: "steer" },
      { kind: "log", taskId: "task-1", runId: "run-1" },
    ]);
  });

  it("роль в ходе без слота — working без перестановки в очереди и инбокса", () => {
    const result = decideDelivery(chatTrigger, facts({ runs: 1, run: { ...run, subtaskId: undefined } }));

    expect(result.decision).toBe("working");
    expect(result.effects.map((effect) => effect.kind)).toEqual([
      "ack",
      "coordination",
      "steer",
      "log",
    ]);
  });

  it("роль в ходе, но факты неполные — idle, а не падение", () => {
    expect(decideDelivery(chatTrigger, facts({ runs: 1, run: null }))).toEqual({
      decision: "idle",
      effects: [],
    });
  });

  it("тема: факты собираются из проверки существования и резолвера слота", () => {
    expect(assembleTopicFacts({ runs: [], alreadyInRun: false, starting: false, slot: null })).toEqual({
      runs: 0,
      run: null,
      alreadyInRun: false,
      startingSlots: 0,
      startingSlot: null,
    });
    expect(assembleTopicFacts({ runs: [], alreadyInRun: false, starting: true, slot })).toMatchObject({
      startingSlots: 1,
      startingSlot: slot,
    });
    expect(assembleTopicFacts({ runs: [], alreadyInRun: false, starting: true, slot: null })).toMatchObject({
      startingSlots: 1,
      startingSlot: null,
    });
  });

  it("чат: факты берут число слотов старта из запроса и ссылку только при одном", () => {
    expect(
      assembleChatFacts({ runs: [], alreadyInRun: false, starting: { count: 2, slot } })
    ).toMatchObject({ startingSlots: 2, startingSlot: null });
    expect(
      assembleChatFacts({ runs: [], alreadyInRun: false, starting: { count: 1, slot } })
    ).toMatchObject({ startingSlots: 1, startingSlot: slot });
  });
});
