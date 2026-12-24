// Живое размышление как отдельный блок v1: дельты в моменте, закрытие,
// замена текста переводом и защита от повторов. Тесты идут на настоящие
// validateMessage и makeMessageEvent — проверяется поведение ядра и wire-форма.

import { describe, expect, it } from "vitest";
import type { BlockV1, ThinkingBlockV1 } from "../src/lib/chatV1/blockTypes.js";
import type { MessageEventTypeV1, MessageEventV1 } from "../src/lib/chatV1/eventTypes.js";
import type { MessageOrigin } from "../src/lib/chatV1/originTypes.js";
import { TextMessageStreamV1 } from "../src/lib/chatV1/TextMessageStreamV1.js";
import { validateMessage } from "../src/lib/chatV1/validateMessage.js";

type EventOf<T extends MessageEventTypeV1> = Extract<MessageEventV1, { type: T }>;

const ASSISTANT: MessageOrigin = { kind: "assistant", run_id: "run-think", input_message_id: "in-1" };

function stream(): TextMessageStreamV1 {
  return new TextMessageStreamV1({
    conversation_id: "conv-think",
    message_id: "msg-think",
    role: "assistant",
    origin: ASSISTANT,
  });
}

function eventOf<T extends MessageEventTypeV1>(event: MessageEventV1, type: T): EventOf<T> {
  expect(event.type).toBe(type);
  return event as EventOf<T>;
}

function blockOf(event: MessageEventV1): ThinkingBlockV1 {
  if (event.type !== "block.start" && event.type !== "block.complete") {
    throw new Error(`ожидался блок, получено ${event.type}`);
  }
  const block = event.payload.block;
  expect(block.type).toBe("thinking");
  return block as ThinkingBlockV1;
}

function expectValidBlock(block: BlockV1): void {
  const result = validateMessage({
    schema_version: 1,
    conversation_id: "conv-think",
    message_id: "msg-think",
    revision: 1,
    event_seq: 1,
    role: "assistant",
    status: "streaming",
    origin: ASSISTANT,
    blocks: [block],
  });
  if (!result.ok) throw new Error(`блок не прошёл validateMessage: ${result.issues.join("; ")}`);
}

function expectReject(actor: () => unknown, field: string): void {
  let caught: unknown;
  try {
    actor();
  } catch (error) {
    caught = error;
  }
  expect(caught, `ожидался TypeError по полю ${field}`).toBeInstanceOf(TypeError);
  expect((caught as Error).message.split(":")[0]).toBe(field);
}

describe("TextMessageStreamV1 — живое размышление", () => {
  it("start → delta → delta → complete: текст растёт, блок один, ревизии растут", () => {
    const s = stream();
    s.start();

    const opened = s.startThinking("th-1");
    expect(opened.map((event) => event.type)).toEqual(["block.start"]);
    const first = blockOf(opened[0]);
    expect(first).toMatchObject({
      block_id: "th-1", type: "thinking", status: "streaming",
      revision: 1, content: "", collapsed: false,
    });
    expectValidBlock(first);

    const firstDelta = s.appendThinking("th-1", "Смотрю ");
    expect(firstDelta.map((event) => event.type)).toEqual(["block.delta"]);
    expect(eventOf(firstDelta[0], "block.delta").payload).toMatchObject({
      block_id: "th-1", block_type: "thinking", append_text: "Смотрю ", revision: 2,
    });

    const secondDelta = s.appendThinking("th-1", "файлы.");
    expect(eventOf(secondDelta[0], "block.delta").payload).toMatchObject({
      block_id: "th-1", block_type: "thinking", append_text: "файлы.", revision: 3,
    });

    const closed = s.completeThinking("th-1");
    expect(closed.map((event) => event.type)).toEqual(["block.complete"]);
    expect(blockOf(closed[0])).toMatchObject({
      block_id: "th-1", type: "thinking", status: "complete",
      revision: 4, content: "Смотрю файлы.",
    });

    const blocks = s.snapshot().blocks;
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ type: "thinking", content: "Смотрю файлы." });
  });

  it("completeThinking заменяет текст итогом, replaceThinking — переводом после закрытия", () => {
    const s = stream();
    s.start();
    s.startThinking("th-2");
    s.appendThinking("th-2", "Черновик");
    s.completeThinking("th-2", "Итог");
    expect(s.snapshot().blocks[0]).toMatchObject({ content: "Итог", status: "complete" });

    const replaced = s.replaceThinking("th-2", "Перевод");
    expect(replaced.map((event) => event.type)).toEqual(["block.complete"]);
    const block = blockOf(replaced[0]);
    expect(block).toMatchObject({ content: "Перевод", status: "complete", revision: 4 });
    expectValidBlock(block);
    expect(s.snapshot().blocks).toHaveLength(1);
    expect(s.snapshot().blocks[0]).toMatchObject({ content: "Перевод" });
  });

  it("повторный start/complete не плодит кадры; дописывать в закрытый блок нельзя", () => {
    const s = stream();
    s.start();
    expect(s.startThinking("th-3")).toHaveLength(1);
    expect(s.startThinking("th-3")).toEqual([]);
    expect(s.appendThinking("th-3", "мысль")).toHaveLength(1);
    expect(s.completeThinking("th-3")).toHaveLength(1);
    expect(s.completeThinking("th-3")).toEqual([]);
    expect(() => s.appendThinking("th-3", "ещё")).toThrow(/already complete/);
    expect(() => s.appendThinking("missing", "текст")).toThrow(/not in the message/);
    expectReject(() => s.startThinking(""), "block_id");
    expectReject(() => s.appendThinking("th-3", 42 as unknown as string), "delta");
  });

  it("текстовые дельты не принимаются в размышление и наоборот", () => {
    const s = stream();
    s.start();
    s.startThinking("th-4");
    expect(() => s.appendText("th-4", "текст")).toThrow(/not a text block/);
    s.appendText("text-1", "обычный текст");
    expect(() => s.appendThinking("text-1", "мысль")).toThrow(/not a thinking block/);
  });
});
