// Контроллер нового ядра чата v1: живой текстовый поток одного сообщения.
//
// Тесты идут на настоящих validateMessage и makeMessageEvent: снимки и события
// собирает само ядро, поэтому проверяется поведение контроллера (порядок,
// ревизии, идемпотентность, отказы), а не повторная форма wire. Ни таймеров,
// ни ожидания в тестах: часов у контроллера нет.
//
// Проверяется ровно то, что обещано контрактом: шесть видов событий, строго
// растущие seq/message_revision, текст одной формой — markdown без второй
// разметки, авторитетный finalContent, терминальность, отсутствие порчи
// состояния входами и выходами, валидность каждого отданного события.

import { describe, expect, it } from "vitest";
import type { BlockV1, TextBlockV1 } from "../src/lib/chatV1/blockTypes.js";
import type { MessageEventTypeV1, MessageEventV1 } from "../src/lib/chatV1/eventTypes.js";
import type { ChatMessageV1, MessageRole } from "../src/lib/chatV1/messageTypes.js";
import type { MessageOrigin } from "../src/lib/chatV1/originTypes.js";
import { TextMessageStreamV1 } from "../src/lib/chatV1/TextMessageStreamV1.js";
import { validateMessage } from "../src/lib/chatV1/validateMessage.js";
import { expectNoRenderBlocks } from "./chatV1.wireShape.js";

type EventOf<T extends MessageEventTypeV1> = Extract<MessageEventV1, { type: T }>;

const ASSISTANT: MessageOrigin = { kind: "assistant", run_id: "run-1", input_message_id: "in-1" };

function streamWithClock(over: Record<string, unknown> = {}): TextMessageStreamV1 {
  return new TextMessageStreamV1({
    conversation_id: "conv-1",
    message_id: "msg-1",
    role: "assistant",
    origin: ASSISTANT,
    ...over,
  });
}

/** Событие с проверкой вида: дальше payload сужен до одного вида. */
function eventOf<T extends MessageEventTypeV1>(event: MessageEventV1, type: T): EventOf<T> {
  expect(event.type).toBe(type);
  return event as EventOf<T>;
}

/** Отказ формы: TypeError, имя поля в начале сообщения. */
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

/** Сообщение из одного блока — чтобы проверить блок события валидатором формы. */
function messageAroundBlock(event: MessageEventV1, block: BlockV1): ChatMessageV1 {
  const result = validateMessage({
    schema_version: 1,
    conversation_id: event.conversation_id,
    message_id: event.message_id,
    revision: event.message_revision,
    event_seq: event.seq,
    role: "assistant",
    status: "streaming",
    origin: ASSISTANT,
    blocks: [block],
  });
  if (!result.ok) throw new Error(`блок не прошёл validateMessage: ${result.issues.join("; ")}`);
  return result.value;
}

/** Каждое отданное событие должно быть совместимо с формой wire. */
function expectValidEvents(events: MessageEventV1[]): void {
  for (const event of events) {
    expect(event.schema_version).toBe(1);
    expect(event.event_id.length).toBeGreaterThan(0);
    expect(Number.isSafeInteger(event.seq)).toBe(true);
    expect(Number.isSafeInteger(event.message_revision)).toBe(true);
    if (event.type === "block.start" || event.type === "block.complete") {
      messageAroundBlock(event, event.payload.block);
      expect(event.payload.block).toEqual(expect.objectContaining({ block_id: expect.any(String) }));
      continue;
    }
    if (event.type === "block.delta") {
      expect(typeof event.payload.block_id).toBe("string");
      expect(typeof event.payload.append_text).toBe("string");
      continue;
    }
    const result = validateMessage(event.payload.message);
    if (!result.ok) throw new Error(`снимок события не прошёл validateMessage: ${result.issues.join("; ")}`);
  }
}

function textOf(block: BlockV1): string {
  return (block as TextBlockV1).content;
}

describe("TextMessageStreamV1 — начальное состояние и start", () => {
  it("снимок до start валиден: revision 1, event_seq 0, streaming, пустые блоки", () => {
    const stream = streamWithClock();
    const snapshot = stream.snapshot();

    const result = validateMessage(snapshot);
    expect(result.ok).toBe(true);
    expect(snapshot.schema_version).toBe(1);
    expect(snapshot.conversation_id).toBe("conv-1");
    expect(snapshot.message_id).toBe("msg-1");
    expect(snapshot.role).toBe("assistant");
    expect(snapshot.status).toBe("streaming");
    expect(snapshot.revision).toBe(1);
    expect(snapshot.event_seq).toBe(0);
    expect(snapshot.blocks).toEqual([]);
    expect(snapshot.origin).toEqual(ASSISTANT);
  });

  it("start выдаёт message.start один раз: seq 1, revision 1", () => {
    const stream = streamWithClock();
    const events = stream.start();

    expect(events).toHaveLength(1);
    const start = eventOf(events[0], "message.start");
    expect(start.seq).toBe(1);
    expect(start.message_revision).toBe(1);
    expect(start.conversation_id).toBe("conv-1");
    expect(start.message_id).toBe("msg-1");
    expect(start.payload.message.status).toBe("streaming");
    expect(start.payload.message.event_seq).toBe(1);
    expect(start.payload.message.blocks).toEqual([]);

    expect(stream.start()).toEqual([]);
    expect(stream.snapshot().event_seq).toBe(1);
  });

  it("append до start — TypeError, снимок не меняется", () => {
    const stream = streamWithClock();
    const before = stream.snapshot();

    expectReject(() => stream.appendText("b-1", "текст"), "start");
    expect(stream.snapshot()).toEqual(before);
  });

  it("конструктор принимает только валидную пару роль/происхождение", () => {
    // internal → system допустим.
    const internal = new TextMessageStreamV1({
      conversation_id: "conv-1",
      message_id: "msg-1",
      role: "system",
      origin: { kind: "internal", run_id: null, input_message_id: null },
    });
    expect(internal.snapshot().role).toBe("system");

    // owner → assistant невалиден.
    expectReject(
      () =>
        new TextMessageStreamV1({
          conversation_id: "conv-1",
          message_id: "msg-1",
          role: "assistant" as MessageRole,
          origin: { kind: "owner", run_id: null, input_message_id: null },
        }),
      "options",
    );

    expectReject(
      () =>
        new TextMessageStreamV1({
          conversation_id: "",
          message_id: "msg-1",
          role: "assistant",
          origin: ASSISTANT,
        }),
      "options",
    );
  });

  it("origin из конструктора копируется: мутация входа не меняет состояние", () => {
    const origin: MessageOrigin = { kind: "assistant", run_id: "run-1", input_message_id: "in-1" };
    const stream = new TextMessageStreamV1({
      conversation_id: "conv-1",
      message_id: "msg-1",
      role: "assistant",
      origin,
    });
    origin.run_id = "подменён";

    expect(stream.snapshot().origin.run_id).toBe("run-1");
  });
});

describe("TextMessageStreamV1 — полный текстовый путь", () => {
  it("start → block.start → block.delta → block.complete → message.complete", () => {
    const stream = streamWithClock();
    const events: MessageEventV1[] = [];

    events.push(...stream.start());
    events.push(...stream.appendText("b-1", "Привет, **мир**"));
    events.push(...stream.completeBlock("b-1"));
    events.push(...stream.complete());

    expect(events.map((event) => event.type)).toEqual([
      "message.start",
      "block.start",
      "block.delta",
      "block.complete",
      "message.complete",
    ]);

    const start = eventOf(events[0], "message.start");
    expect(start.payload.message.blocks).toEqual([]);

    const blockStart = eventOf(events[1], "block.start");
    expect(blockStart.payload.block.block_id).toBe("b-1");
    expect(textOf(blockStart.payload.block)).toBe("");
    expect(blockStart.payload.block.revision).toBe(1);
    expect(blockStart.payload.block.status).toBe("streaming");
    expect(blockStart.payload.block.type).toBe("text");
    expect((blockStart.payload.block as TextBlockV1).format).toBe("markdown");

    const delta = eventOf(events[2], "block.delta");
    expect(delta.payload.block_id).toBe("b-1");
    expect(delta.payload.append_text).toBe("Привет, **мир**");
    expect(delta.payload.revision).toBe(2);
    expect(Object.keys(delta.payload).sort()).toEqual(["append_text", "block_id", "block_type", "revision"]);
    expect(delta.payload).not.toHaveProperty("content");
    expect(delta.payload).not.toHaveProperty("message");
    expect(delta.payload).not.toHaveProperty("render_blocks");

    const blockComplete = eventOf(events[3], "block.complete");
    expect(textOf(blockComplete.payload.block)).toBe("Привет, **мир**");
    expect(blockComplete.payload.block.status).toBe("complete");
    expect(blockComplete.payload.block.revision).toBe(3);
    expect(blockComplete.payload.block).not.toHaveProperty("render_blocks");

    const done = eventOf(events[4], "message.complete");
    expect(done.payload.message.status).toBe("complete");
    expect(done.payload.message.blocks).toHaveLength(1);
    expect(textOf(done.payload.message.blocks[0])).toBe("Привет, **мир**");
    expect(done.payload.message.blocks[0].block_id).toBe("b-1");

    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(events.map((event) => event.message_revision)).toEqual([1, 2, 3, 4, 5]);
    expectValidEvents(events);
    expectNoRenderBlocks(events, "полный текстовый путь");

    const snapshot = stream.snapshot();
    expect(snapshot.status).toBe("complete");
    expect(snapshot.blocks).toHaveLength(1);
    const result = validateMessage(snapshot);
    expect(result.ok).toBe(true);
  });

  it("все шесть видов событий достижимы, включая message.error", () => {
    const stream = streamWithClock();
    const seen = new Set<MessageEventTypeV1>();

    for (const event of stream.start()) seen.add(event.type);
    for (const event of stream.appendText("b-1", "Текст")) seen.add(event.type);
    for (const event of stream.completeBlock("b-1")) seen.add(event.type);
    const failed = new TextMessageStreamV1({
      conversation_id: "conv-2",
      message_id: "msg-2",
      role: "assistant",
      origin: ASSISTANT,
    });
    failed.start();
    failed.appendText("b-1", "Половина");
    for (const event of failed.fail("model_unavailable", true)) seen.add(event.type);
    for (const event of stream.complete()) seen.add(event.type);

    expect([...seen].sort()).toEqual([
      "block.complete",
      "block.delta",
      "block.start",
      "message.complete",
      "message.error",
      "message.start",
    ]);
  });

  it("event_id детерминирован от conversation+message+seq и различается по ним", () => {
    const stream = streamWithClock();
    const first = stream.start()[0];
    const second = stream.appendText("b-1", "а")[0];

    expect(first.event_id).not.toBe(second.event_id);

    const twin = streamWithClock();
    expect(twin.start()[0].event_id).toBe(first.event_id);

    const other = new TextMessageStreamV1({
      conversation_id: "conv-1",
      message_id: "msg-2",
      role: "assistant",
      origin: ASSISTANT,
    });
    expect(other.start()[0].event_id).not.toBe(first.event_id);

    // Тот же номер события в другом сообщении — другой идентификатор.
    const twinSecond = twin.appendText("b-1", "а")[0];
    expect(twinSecond.event_id).toBe(second.event_id);
    expect(other.appendText("b-1", "а")[0].event_id).not.toBe(second.event_id);

    // Идентификатор не хеш и не UUID: он собирается из самой тройки, поэтому
    // в нём видны разговор, сообщение и номер события.
    expect(first.event_id).toContain("conv-1");
    expect(first.event_id).toContain("msg-1");
    expect(first.event_id).toContain("1");
    expect(first.event_id).not.toBe(second.event_id);
  });
});

describe("TextMessageStreamV1 — содержимое, Unicode и несколько блоков", () => {
  it("дробные куски Unicode складываются без потерь", () => {
    const stream = streamWithClock();
    stream.start();

    const chunks = ["При", "вет", ", ", "🌍", " — ", "ёлка", "\u0301", " конец"];
    for (const chunk of chunks) stream.appendText("b-1", chunk);

    const text = chunks.join("");
    expect(textOf(stream.snapshot().blocks[0])).toBe(text);

    const events = stream.complete();
    const done = eventOf(events[events.length - 1], "message.complete");
    expect(textOf(done.payload.message.blocks[0])).toBe(text);
  });

  it("несколько block_id живут одним start и разными delta, текст не смешивается", () => {
    const stream = streamWithClock();
    stream.start();

    const first = stream.appendText("b-1", "Первый");
    expect(first.map((event) => event.type)).toEqual(["block.start", "block.delta"]);

    const second = stream.appendText("b-2", "Второй");
    expect(second.map((event) => event.type)).toEqual(["block.start", "block.delta"]);
    expect(eventOf(second[0], "block.start").payload.block.revision).toBe(1);

    stream.appendText("b-1", " блок");

    const snapshot = stream.snapshot();
    expect(snapshot.blocks.map((block) => block.block_id)).toEqual(["b-1", "b-2"]);
    expect(snapshot.blocks.map(textOf)).toEqual(["Первый блок", "Второй"]);
    expect(snapshot.blocks[0].revision).toBeGreaterThan(snapshot.blocks[1].revision);

    const done = stream.complete();
    const completed = eventOf(done[done.length - 1], "message.complete");
    expect(completed.payload.message.blocks.map(textOf)).toEqual(["Первый блок", "Второй"]);
    expect(done.slice(0, -1).map((event) => event.type)).toEqual(["block.complete", "block.complete"]);
  });

  it("одинаковый текст в разных block_id не смешивается и не переиспользует ID", () => {
    const stream = streamWithClock();
    stream.start();

    const left = stream.appendText("b-1", "Одинаково");
    const right = stream.appendText("b-2", "Одинаково");

    expect(eventOf(left[1], "block.delta").payload.block_id).toBe("b-1");
    expect(eventOf(right[1], "block.delta").payload.block_id).toBe("b-2");
    expect(new Set(stream.snapshot().blocks.map((block) => block.block_id)).size).toBe(2);
  });
});

describe("TextMessageStreamV1 — текст одной формой, без второй разметки", () => {
  it("первый непустой текст даёт дельту только с приращением", () => {
    const stream = streamWithClock();
    stream.start();

    const events = stream.appendText("b-1", "Первый текст");
    const delta = eventOf(events[1], "block.delta");
    expect(delta.payload.append_text).toBe("Первый текст");
    expect(Object.keys(delta.payload).sort()).toEqual(["append_text", "block_id", "block_type", "revision"]);
    expectNoRenderBlocks(events, "первая дельта");
  });

  it("куски подряд не ждут никакого порога и не несут разметки", () => {
    const stream = streamWithClock();
    stream.start();

    const first = eventOf(stream.appendText("b-1", "Первый")[1], "block.delta");
    const second = eventOf(stream.appendText("b-1", ", кусок")[0], "block.delta");
    const paragraph = eventOf(stream.appendText("b-1", "\n\nНовый абзац")[0], "block.delta");

    for (const delta of [first, second, paragraph]) {
      expect(Object.keys(delta.payload).sort()).toEqual(["append_text", "block_id", "block_type", "revision"]);
      expect(delta.payload).not.toHaveProperty("render_blocks");
    }
    expect(second.payload.revision).toBeGreaterThan(first.payload.revision);
    expect(textOf(stream.snapshot().blocks[0])).toBe("Первый, кусок\n\nНовый абзац");

    const block = stream.snapshot().blocks[0] as TextBlockV1;
    expect(block.format).toBe("markdown");
    expect(block).not.toHaveProperty("render_blocks");
    expectValidEvents(stream.complete());
  });

  it("completeBlock финализирует markdown-текст как есть", () => {
    const stream = streamWithClock();
    stream.start();
    stream.appendText("b-1", "Начало");
    const events = stream.completeBlock("b-1");

    const block = eventOf(events[0], "block.complete").payload.block as TextBlockV1;
    expect(block.status).toBe("complete");
    expect(block.content).toBe("Начало");
    expect(block).not.toHaveProperty("render_blocks");
    expectNoRenderBlocks(events, "block.complete");
    // Снимок после completeBlock — готовый блок, не поток.
    expect(stream.snapshot().blocks[0].status).toBe("complete");
  });
});

describe("TextMessageStreamV1 — finalContent авторитетен", () => {
  it("finalContent длиннее накопленного заменяет источником", () => {
    const stream = streamWithClock();
    stream.start();
    stream.appendText("b-1", "Черновик");

    const events = stream.completeBlock("b-1", "Черновик, исправленный и длиннее.");
    const block = eventOf(events[0], "block.complete").payload.block;

    expect(textOf(block)).toBe("Черновик, исправленный и длиннее.");
    expect(textOf(stream.snapshot().blocks[0])).toBe("Черновик, исправленный и длиннее.");
  });

  it("finalContent исправляет хвост-опечатку частичного текста", () => {
    const stream = streamWithClock();
    stream.start();
    stream.appendText("b-1", "Ответ: 41");

    stream.completeBlock("b-1", "Ответ: 42");

    expect(textOf(stream.snapshot().blocks[0])).toBe("Ответ: 42");
  });

  it("пустая строка как finalContent — законная замена", () => {
    const stream = streamWithClock();
    stream.start();
    stream.appendText("b-1", "Мусор");

    const events = stream.completeBlock("b-1", "");
    expect(events).toHaveLength(1);
    expect(textOf(stream.snapshot().blocks[0])).toBe("");
    expectValidEvents(events);
  });
});

describe("TextMessageStreamV1 — терминальность и идемпотентность", () => {
  it("повтор complete и любые методы после него новых событий не дают", () => {
    const stream = streamWithClock();
    stream.start();
    stream.appendText("b-1", "Готово");

    const first = stream.complete();
    expect(first.length).toBeGreaterThan(0);
    const after = stream.snapshot();

    expect(stream.complete()).toEqual([]);
    expect(stream.appendText("b-1", "поздно")).toEqual([]);
    expect(stream.appendText("b-9", "новый")).toEqual([]);
    expect(stream.completeBlock("b-1")).toEqual([]);
    expect(stream.completeBlock("b-9", "чужой")).toEqual([]);
    expect(stream.fail("late", true)).toEqual([]);
    expect(stream.snapshot()).toEqual(after);
  });

  it("после fail дополняющие методы молчат, состояние не меняется", () => {
    const stream = streamWithClock();
    stream.start();
    stream.appendText("b-1", "Половина");

    const events = stream.fail("model_error", true);
    expect(events.map((event) => event.type)).toEqual(["message.error"]);
    const after = stream.snapshot();

    expect(stream.appendText("b-1", "ещё")).toEqual([]);
    expect(stream.completeBlock("b-1")).toEqual([]);
    expect(stream.complete()).toEqual([]);
    expect(stream.fail("другой", false)).toEqual([]);
    expect(stream.snapshot()).toEqual(after);
  });

  it("повторный start после complete ничего не выдаёт", () => {
    const stream = streamWithClock();
    stream.start();
    stream.complete();

    expect(stream.start()).toEqual([]);
    expect(stream.snapshot().status).toBe("complete");
  });
});

describe("TextMessageStreamV1 — ошибка и отмена", () => {
  it("fail финализирует частичный блок и отдаёт message.error", () => {
    const stream = streamWithClock();
    stream.start();
    stream.appendText("b-1", "Половина **отв");

    const events = stream.fail("model_error", true);
    expect(events).toHaveLength(1);
    const error = eventOf(events[0], "message.error");
    expect(error.payload.code).toBe("model_error");
    expect(error.payload.retryable).toBe(true);
    expect(error.payload.message.status).toBe("error");

    const block = error.payload.message.blocks[0] as TextBlockV1;
    expect(textOf(block)).toBe("Половина **отв");
    expect(block.status).toBe("complete");
    expect(block).not.toHaveProperty("render_blocks");
    expectValidEvents(events);
    expectNoRenderBlocks(events, "message.error");

    expect(stream.snapshot().status).toBe("error");
  });

  it("fail с cancelled даёт статус cancelled и retryable false", () => {
    const stream = streamWithClock();
    stream.start();
    stream.appendText("b-1", "Обрывок");

    const error = eventOf(stream.fail("owner_stop", false, true)[0], "message.error");
    expect(error.payload.message.status).toBe("cancelled");
    expect(error.payload.retryable).toBe(false);
    expect(stream.snapshot().status).toBe("cancelled");
  });

  it("fail без блоков отдаёт message.error с пустым списком блоков", () => {
    const stream = streamWithClock();
    stream.start();

    const events = stream.fail("no_blocks", false);
    const error = eventOf(events[0], "message.error");
    expect(error.payload.message.blocks).toEqual([]);
    expectValidEvents(events);
    expect(stream.fail("no_blocks", false)).toEqual([]);
  });
});

describe("TextMessageStreamV1 — некорректные аргументы не меняют состояние", () => {
  it("битые аргументы append/completeBlock/fail — TypeError без побочных эффектов", () => {
    const stream = streamWithClock();
    stream.start();
    stream.appendText("b-1", "Текст");
    const before = stream.snapshot();

    expectReject(() => stream.appendText("", "кусок"), "block_id");
    expectReject(() => stream.appendText("   ", "кусок"), "block_id");
    expectReject(() => stream.appendText(7 as unknown as string, "кусок"), "block_id");
    expectReject(() => stream.appendText("b-1", 5 as unknown as string), "delta");
    expectReject(() => stream.appendText("b-1", null as unknown as string), "delta");
    expectReject(() => stream.completeBlock(""), "block_id");
    expectReject(() => stream.completeBlock("b-1", 5 as unknown as string), "finalContent");
    expectReject(() => stream.fail("", true), "code");
    expectReject(() => stream.fail("code", "yes" as unknown as boolean), "retryable");
    expectReject(() => stream.fail("code", true, "no" as unknown as boolean), "cancelled");
    expectReject(() => stream.completeBlock("b-неизвестный"), "block_id");

    expect(stream.snapshot()).toEqual(before);
  });

  it("append в уже завершённый блок — TypeError, снимок не меняется", () => {
    const stream = streamWithClock();
    stream.start();
    stream.appendText("b-1", "Готово");
    stream.completeBlock("b-1");
    const before = stream.snapshot();

    expectReject(() => stream.appendText("b-1", "поздно"), "block_id");
    expect(stream.snapshot()).toEqual(before);
  });

  it("повтор completeBlock завершённого блока событий не даёт", () => {
    const stream = streamWithClock();
    stream.start();
    stream.appendText("b-1", "Раз");
    stream.completeBlock("b-1");
    const before = stream.snapshot();

    expect(stream.completeBlock("b-1")).toEqual([]);
    expect(stream.completeBlock("b-1", "Другое")).toEqual([]);
    expect(stream.snapshot()).toEqual(before);
  });
});

describe("TextMessageStreamV1 — состояние и выходы не связаны ссылками", () => {
  it("мутация snapshot() не портит состояние и следующий снимок", () => {
    const stream = streamWithClock();
    stream.start();
    stream.appendText("b-1", "Привет, **мир**");

    const first = stream.snapshot();
    (first.blocks[0] as TextBlockV1).content = "подмена";
    first.blocks.push({ block_id: "чужой", type: "text", revision: 1, status: "streaming", format: "markdown", content: "" });
    first.origin.run_id = "подмена";

    const second = stream.snapshot();
    expect(textOf(second.blocks[0])).toBe("Привет, **мир**");
    expect(second.blocks).toHaveLength(1);
    expect(second.blocks[0]!.block_id).toBe("b-1");
    expect(second.origin.run_id).toBe("run-1");
    expectNoRenderBlocks(second, "снимок после чужой правки");
  });

  it("мутация отданного события не портит состояние", () => {
    const stream = streamWithClock();
    stream.start();
    const events = stream.appendText("b-1", "Текст **жирно**");

    const blockEvent = eventOf(events[0], "block.start");
    (blockEvent.payload.block as TextBlockV1).block_id = "подмена";
    (blockEvent.payload.block as TextBlockV1).content = "подмена";
    const delta = eventOf(events[1], "block.delta");
    delta.payload.append_text = "подмена";

    const snapshot = stream.snapshot();
    expect(snapshot.blocks[0].block_id).toBe("b-1");
    expect(textOf(snapshot.blocks[0])).toBe("Текст **жирно**");
    expectNoRenderBlocks(snapshot, "снимок после чужой правки события");
  });

  it("повторный snapshot равен по значению и не делит ссылки", () => {
    const stream = streamWithClock();
    stream.start();
    stream.appendText("b-1", "Одинаково");

    const left = stream.snapshot();
    const right = stream.snapshot();
    expect(left).toEqual(right);
    expect(left.blocks[0]).not.toBe(right.blocks[0]);
    expectNoRenderBlocks(left, "повторный снимок");
  });
});

describe("TextMessageStreamV1 — история событий не хранится", () => {
  it("сотня кусков даёт один блок, полный текст и последние метаданные", () => {
    const stream = streamWithClock();
    stream.start();

    const chunks: string[] = [];
    for (let index = 0; index < 100; index += 1) {
      const chunk = `кусок-${index} `;
      chunks.push(chunk);
      stream.appendText("b-1", chunk);
    }

    const snapshot = stream.snapshot();
    expect(snapshot.blocks).toHaveLength(1);
    expect(textOf(snapshot.blocks[0])).toBe(chunks.join(""));
    expect(snapshot.blocks[0].revision).toBe(1 + 100);

    const events = stream.complete();
    expectValidEvents(events);
    const final = eventOf(events[events.length - 1], "message.complete");
    expect(final.payload.message.blocks).toHaveLength(1);
    expect(textOf(final.payload.message.blocks[0])).toBe(chunks.join(""));
    expect(final.payload.message.event_seq).toBe(events[events.length - 1].seq);
    expect(stream.snapshot()).toEqual(final.payload.message);
  });
});


describe("TextMessageStreamV1 — границы текста без второй разметки", () => {
  it("абзац, разорванный между дельтами, остаётся одним текстом одной формы", () => {
    for (const [left, right] of [["text\n", "\n"], ["text\r\n", "\r\n"], ["text\n\r", "\n"]]) {
      const stream = streamWithClock();
      stream.start();
      stream.appendText("b", left!);
      const events = stream.appendText("b", right!);
      const delta = eventOf(events[events.length - 1]!, "block.delta");
      expect(Object.keys(delta.payload).sort()).toEqual(["append_text", "block_id", "block_type", "revision"]);
      expect(delta.payload).not.toHaveProperty("render_blocks");
      expect(textOf(stream.snapshot().blocks[0]!)).toBe(left! + right!);
      expectNoRenderBlocks(events, "дельта с разорванным абзацем");
    }
  });

  it("чередование блоков не ведёт общего счётчика разметки и не смешивает текст", () => {
    const stream = streamWithClock();
    stream.start();
    const first = stream.appendText("first", "a");
    const second = stream.appendText("second", "x");
    const more = stream.appendText("first", "b");

    for (const events of [first, second, more]) {
      expect(events.map((event) => event.type)).toContain("block.delta");
      expectNoRenderBlocks(events, "чередование блоков");
    }
    expect(stream.snapshot().blocks.map(textOf)).toEqual(["ab", "x"]);
    expect((stream.snapshot().blocks[0] as TextBlockV1)).not.toHaveProperty("render_blocks");
  });
});
