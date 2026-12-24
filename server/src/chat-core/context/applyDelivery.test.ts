import { describe, it, expect, vi } from "vitest";
import { applyDelivery, deliverySteerText } from "./applyDelivery.js";
import { decideDelivery } from "./deliveryDecision.js";
import type { DeliverySink, DeliveryTrigger } from "../ports/delivery.js";

/**
 * Исполнитель плана: порядок действий, откат при сбое `steer`, отсутствие
 * самодеятельности. Реальный `db` не нужен — порт действий подменяется записью
 * вызовов, поэтому тут видно и «что сделали», и «в каком порядке».
 */
describe("applyDelivery", () => {
  const trigger: DeliveryTrigger = {
    entry: "chat",
    messageId: "msg-1",
    chatId: "dm:chat-1",
    roleId: "secretary",
    text: "привет",
  };

  function recordingSink(options: { steerFails?: boolean } = {}) {
    const calls: string[] = [];
    const sink: DeliverySink = {
      retagQueue: vi.fn((subtaskId: string) => calls.push(`retagQueue:${subtaskId}`)),
      insertInbox: vi.fn((subtaskId: string) => calls.push(`inbox:${subtaskId}`)),
      ack: vi.fn(() => calls.push("ack")),
      unack: vi.fn(() => calls.push("unack")),
      queueCoordination: vi.fn((taskId: string, subtaskId?: string) =>
        calls.push(`coordination:${taskId}:${subtaskId ?? "-"}`)
      ),
      steer: vi.fn(async (text: string) => {
        calls.push(`steer:${text}`);
        if (options.steerFails) throw new Error("SDK не принял сообщение");
      }),
      logDelivery: vi.fn((taskId: string, runId: string) => calls.push(`log:${taskId}:${runId}`)),
    };
    return { sink, calls };
  }

  it("выполняет план в порядке решения и пишет событие последним", async () => {
    const plan = decideDelivery(trigger, {
      runs: 1,
      run: { runId: "run-1", taskId: "task-1", subtaskId: "sub-1" },
      alreadyInRun: false,
      startingSlots: 0,
      startingSlot: null,
    });
    const { sink, calls } = recordingSink();

    await applyDelivery(trigger, plan, sink);

    expect(calls.map((call) => call.split(":")[0])).toEqual([
      "retagQueue",
      "inbox",
      "ack",
      "coordination",
      "steer",
      "log",
    ]);
    expect(calls.at(-1)).toBe("log:task-1:run-1");
  });

  it("при сбое steer снимает отметку принятия и пробрасывает ошибку", async () => {
    const plan = decideDelivery(trigger, {
      runs: 1,
      run: { runId: "run-1", taskId: "task-1", subtaskId: "sub-1" },
      alreadyInRun: false,
      startingSlots: 0,
      startingSlot: null,
    });
    const { sink, calls } = recordingSink({ steerFails: true });

    await expect(applyDelivery(trigger, plan, sink)).rejects.toThrow("SDK не принял сообщение");

    expect(calls).toContain("unack");
    expect(calls.some((call) => call.startsWith("log:"))).toBe(false);
  });

  it("на пустом плане не трогает ни один эффект", async () => {
    const plan = decideDelivery(trigger, {
      runs: 0,
      run: null,
      alreadyInRun: false,
      startingSlots: 0,
      startingSlot: null,
    });
    const { sink, calls } = recordingSink();

    await applyDelivery(trigger, plan, sink);

    expect(plan.decision).toBe("idle");
    expect(calls).toEqual([]);
  });

  it("текст для хода роли содержит чат, сообщение и данные сообщения", () => {
    const text = deliverySteerText(trigger);

    expect(text).toContain("Сообщение чата dm:chat-1, id msg-1");
    expect(text).toContain('Данные сообщения: "привет"');
    expect(text).toContain("taskflow_thread_send(reply_to=msg-1");
  });
});
