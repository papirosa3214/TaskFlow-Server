// Чистое ядро событий чата v1: сборка одного события из проверенного снимка.
//
// Тесты идут на настоящем validateMessage: снимок сообщения приходит из
// фундамента, поэтому проверяется форма события, а не повторная проверка
// сообщения. Текст на проводе — только markdown в блоке; delta несёт
// приращение текста и никакой второй разметки. Сборки,
// порядка, дедупликации, сети и таймеров у фабрики нет: одно событие на один
// вызов, поля даёт вызывающая сторона.

import { describe, expect, it } from "vitest";
import type { BlockV1 } from "../src/lib/chatV1/blockTypes.js";
import type {
  MakeMessageEventInput,
  MessageEventTypeV1,
  MessageEventV1,
} from "../src/lib/chatV1/eventTypes.js";
import { makeMessageEvent } from "../src/lib/chatV1/makeMessageEvent.js";
import type { ChatMessageV1 } from "../src/lib/chatV1/messageTypes.js";
import { validateMessage } from "../src/lib/chatV1/validateMessage.js";
import { expectNoRenderBlocks } from "./chatV1.wireShape.js";

type Json = Record<string, unknown>;
type EventOf<T extends MessageEventTypeV1> = Extract<MessageEventV1, { type: T }>;

function textBlock(
  id: string,
  content: string,
  status: "streaming" | "complete" = "streaming",
): BlockV1 {
  return { block_id: id, type: "text", revision: 1, status, format: "markdown", content };
}

function rawMessage(over: Json = {}): Json {
  return {
    schema_version: 1,
    conversation_id: "conv-1",
    message_id: "msg-1",
    revision: 1,
    event_seq: 1,
    role: "assistant",
    status: "streaming",
    origin: { kind: "assistant", run_id: null, input_message_id: null },
    blocks: [textBlock("b-1", "Привет, **мир**")],
    ...over,
  };
}

function snapshot(over: Json = {}): ChatMessageV1 {
  const result = validateMessage(rawMessage(over));
  if (!result.ok) throw new Error(`снимок не прошёл validateMessage: ${result.issues.join("; ")}`);
  return result.value;
}

function completeSnapshot(over: Json = {}): ChatMessageV1 {
  return snapshot({
    revision: 2,
    status: "complete",
    blocks: [textBlock("b-1", "Привет, **мир**", "complete")],
    ...over,
  });
}

function baseInput(
  message: ChatMessageV1,
  type: MessageEventTypeV1,
  over: Partial<MakeMessageEventInput> = {},
): MakeMessageEventInput {
  return { message, event_id: "evt-1", seq: message.event_seq, type, ...over };
}

/** Сборка события с проверкой вида: дальше payload сужен до одного вида. */
function eventOf<T extends MessageEventTypeV1>(
  event: MessageEventV1,
  type: T,
): EventOf<T> {
  expect(event.type).toBe(type);
  return event as EventOf<T>;
}

/** Сборка с заведомо битым входом: проверяется отказ, а не типы. */
function run(input: unknown): unknown {
  return makeMessageEvent(input as MakeMessageEventInput);
}

/** Ошибка формы: TypeError с именем поля в начале сообщения. */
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

describe("makeMessageEvent v1 — шесть видов событий", () => {
  it("message.start несёт streaming-снимок и поля конверта как есть", () => {
    const message = snapshot();
    const event = eventOf(makeMessageEvent(baseInput(message, "message.start")), "message.start");

    expect(event.schema_version).toBe(1);
    expect(event.event_id).toBe("evt-1");
    expect(event.conversation_id).toBe("conv-1");
    expect(event.message_id).toBe("msg-1");
    expect(event.seq).toBe(1);
    expect(event.message_revision).toBe(1);
    expect(Object.keys(event.payload)).toEqual(["message"]);
    expectNoRenderBlocks(event, "message.start");
    expect(event.payload.message.status).toBe("streaming");
    expect(event.payload.message.event_seq).toBe(1);
    expect(event.payload.message.revision).toBe(1);
    expect(event.payload.message.conversation_id).toBe(event.conversation_id);
    expect(event.payload.message.message_id).toBe(event.message_id);
  });

  it("block.start отдаёт блок из снимка со статусом streaming", () => {
    const message = snapshot();
    const event = eventOf(
      makeMessageEvent(baseInput(message, "block.start", { block_id: "b-1" })),
      "block.start",
    );

    expect(Object.keys(event.payload)).toEqual(["block"]);
    expect(event.payload.block.block_id).toBe("b-1");
    expect(event.payload.block.status).toBe("streaming");
    expect(event.payload.block.revision).toBe(1);
    expect(event.payload.block.type).toBe("text");
    expect(event.message_revision).toBe(message.revision);
  });

  it("block.delta несёт только текст дельты, без полного сообщения и content", () => {
    const message = snapshot();
    const event = eventOf(
      makeMessageEvent(baseInput(message, "block.delta", { block_id: "b-1", append_text: "ещё " })),
      "block.delta",
    );

    expect(event.payload.block_id).toBe("b-1");
    expect(event.payload.revision).toBe(1);
    expect(event.payload.append_text).toBe("ещё ");
    expect(event.payload.block_type).toBe("text");
    expect(Object.keys(event.payload).sort()).toEqual(["append_text", "block_id", "block_type", "revision"]);
    expect(event.payload).not.toHaveProperty("message");
    expect(event.payload).not.toHaveProperty("content");
    expect(event.payload).not.toHaveProperty("render_blocks");
    expectNoRenderBlocks(event, "block.delta");
  });

  it("флаги вызывающей стороны не добавляют второй формы текста в delta", () => {
    const message = snapshot();
    const event = eventOf(
      makeMessageEvent(
        baseInput(message, "block.delta", {
          block_id: "b-1",
          append_text: "",
          include_render: true,
        } as unknown as Partial<MakeMessageEventInput>),
      ),
      "block.delta",
    );

    expect(event.payload.append_text).toBe("");
    expect(Object.keys(event.payload).sort()).toEqual(["append_text", "block_id", "block_type", "revision"]);
    expect(event.payload).not.toHaveProperty("render_blocks");
    expectNoRenderBlocks(event, "block.delta с чужим флагом");
  });

  it("block.complete отдаёт готовый блок целиком, сообщение ещё streaming", () => {
    const message = snapshot({ blocks: [textBlock("b-1", "Привет, **мир**", "complete")] });
    const event = eventOf(
      makeMessageEvent(baseInput(message, "block.complete", { block_id: "b-1" })),
      "block.complete",
    );

    expect(Object.keys(event.payload)).toEqual(["block"]);
    expect(event.payload.block.status).toBe("complete");
    expect(event.payload.block.block_id).toBe("b-1");
    expect(event.payload.block.type).toBe("text");
  });

  it("message.complete несёт полный снимок и revisions из снимка", () => {
    const message = completeSnapshot();
    const event = eventOf(
      makeMessageEvent(baseInput(message, "message.complete")),
      "message.complete",
    );

    expect(event.message_revision).toBe(2);
    expect(Object.keys(event.payload)).toEqual(["message"]);
    expect(event.payload.message.status).toBe("complete");
    expect(event.payload.message.revision).toBe(2);
    expect(event.payload.message.conversation_id).toBe(event.conversation_id);
    expect(event.payload.message.message_id).toBe(event.message_id);
    expect(event.payload.message.event_seq).toBe(event.seq);
    expectNoRenderBlocks(event, "message.complete");
  });

  it("message.error: ошибка и отмена, код непустой, признак повтора логический", () => {
    const failed = snapshot({ status: "error" });
    const errorEvent = eventOf(
      makeMessageEvent(
        baseInput(failed, "message.error", {
          error: { code: "provider_timeout", retryable: true },
        }),
      ),
      "message.error",
    );

    expect(Object.keys(errorEvent.payload).sort()).toEqual(["code", "message", "retryable"]);
    expect(errorEvent.payload.code).toBe("provider_timeout");
    expect(errorEvent.payload.retryable).toBe(true);
    expect(errorEvent.payload.message.status).toBe("error");

    const cancelled = eventOf(
      makeMessageEvent(
        baseInput(snapshot({ status: "cancelled" }), "message.error", {
          error: { code: "owner_stopped", retryable: false },
        }),
      ),
      "message.error",
    );
    expect(cancelled.payload.code).toBe("owner_stopped");
    expect(cancelled.payload.retryable).toBe(false);
    expect(cancelled.payload.message.status).toBe("cancelled");
  });

  it("незнакомый блок проходит start/complete без изменения data", () => {
    const data = { spec: { mark: "bar", values: [{ x: "A", y: 3 }] }, title: null };
    const started = eventOf(
      makeMessageEvent(
        baseInput(
          snapshot({
            blocks: [{ block_id: "b-chart", type: "chart", revision: 4, status: "streaming", data }],
          }),
          "block.start",
          { block_id: "b-chart" },
        ),
      ),
      "block.start",
    );
    expect(started.payload.block.type).toBe("chart");
    expect(started.payload.block).toMatchObject({ data });

    const complete = eventOf(
      makeMessageEvent(
        baseInput(
          snapshot({
            blocks: [{ block_id: "b-chart", type: "chart", revision: 5, status: "complete", data }],
          }),
          "block.complete",
          { block_id: "b-chart" },
        ),
      ),
      "block.complete",
    );
    expect(complete.payload.block).toMatchObject({ data, revision: 5, status: "complete" });
    expect(data).toEqual({ spec: { mark: "bar", values: [{ x: "A", y: 3 }] }, title: null });
  });

  it("идентификаторы сохраняются без нормализации", () => {
    const message = snapshot({ conversation_id: " Conv 1 ", message_id: "Msg\\1" });
    const event = eventOf(
      makeMessageEvent(baseInput(message, "message.start", { event_id: " Evt 1 " })),
      "message.start",
    );

    expect(event.event_id).toBe(" Evt 1 ");
    expect(event.conversation_id).toBe(" Conv 1 ");
    expect(event.message_id).toBe("Msg\\1");
    expect(event.payload.message.conversation_id).toBe(" Conv 1 ");
    expect(event.payload.message.message_id).toBe("Msg\\1");
  });
});

describe("makeMessageEvent v1 — отказы формы", () => {
  it("seq не совпадает с event_seq снимка — отказ по seq", () => {
    const message = snapshot({ event_seq: 7 });
    expectReject(
      () => run(baseInput(message, "block.start", { block_id: "b-1", seq: 8 })),
      "seq",
    );
  });

  it("message.start на не-streaming снимке или не на первом шаге — отказ", () => {
    const complete = completeSnapshot();
    expectReject(
      () =>
        run(
          baseInput(complete, "message.start", {
            seq: complete.event_seq,
          }),
        ),
      "message.status",
    );
    const later = snapshot({ event_seq: 2 });
    expectReject(() => run(baseInput(later, "message.start", { seq: 2 })), "message.event_seq");
  });

  it("message.complete на streaming-снимке и ошибка на complete — отказ по статусу", () => {
    expectReject(() => run(baseInput(snapshot(), "message.complete")), "message.status");
    expectReject(
      () =>
        run(
          baseInput(completeSnapshot(), "message.error", {
            error: { code: "boom", retryable: true },
          }),
        ),
      "message.status",
    );
  });

  it("block.start/complete без block_id и с чужим block_id — отказ", () => {
    const message = snapshot();
    expectReject(() => run(baseInput(message, "block.start")), "block_id");
    expectReject(
      () => run(baseInput(message, "block.start", { block_id: "nope" })),
      "block_id",
    );
    expectReject(
      () => run(baseInput(snapshot({ blocks: [textBlock("b-1", "done", "complete")] }), "block.complete", { block_id: "missing" })),
      "block_id",
    );
  });

  it("block.complete на streaming-блоке — отказ по статусу блока", () => {
    const message = snapshot();
    expectReject(
      () => run(baseInput(message, "block.complete", { block_id: "b-1" })),
      "block.status",
    );
  });

  it("block.start на готовом блоке и delta на готовом/незнакомом блоке — отказ", () => {
    const complete = snapshot({ blocks: [textBlock("b-1", "done", "complete")] });
    expectReject(
      () => run(baseInput(complete, "block.start", { block_id: "b-1" })),
      "block.status",
    );
    expectReject(
      () => run(baseInput(complete, "block.delta", { block_id: "b-1", append_text: "x" })),
      "block.status",
    );

    const unknown = snapshot({
      blocks: [
        { block_id: "b-chart", type: "chart", revision: 1, status: "streaming", data: {} },
      ],
    });
    expectReject(
      () => run(baseInput(unknown, "block.delta", { block_id: "b-chart", append_text: "x" })),
      "block.type",
    );
  });

  it("delta без append_text и с нестроковым append_text — отказ по append_text", () => {
    const message = snapshot();
    expectReject(
      () => run(baseInput(message, "block.delta", { block_id: "b-1" })),
      "append_text",
    );
    expectReject(
      () =>
        run(
          baseInput(message, "block.delta", {
            block_id: "b-1",
            append_text: 5 as unknown as string,
          }),
        ),
      "append_text",
    );
  });

  it("ошибка без кода, с пустым кодом или нестроковым retryable — отказ", () => {
    const failed = snapshot({ status: "error" });
    expectReject(() => run(baseInput(failed, "message.error")), "error");
    expectReject(
      () =>
        run(
          baseInput(failed, "message.error", {
            error: { retryable: true } as unknown as MakeMessageEventInput["error"],
          }),
        ),
      "error.code",
    );
    expectReject(
      () =>
        run(
          baseInput(failed, "message.error", {
            error: { code: "   ", retryable: true },
          }),
        ),
      "error.code",
    );
    expectReject(
      () =>
        run(
          baseInput(failed, "message.error", {
            error: { code: "boom", retryable: 1 } as unknown as MakeMessageEventInput["error"],
          }),
        ),
      "error.retryable",
    );
  });

  it("незнакомый вид события и нестроковый/пустой event_id — отказ", () => {
    const message = snapshot();
    expectReject(
      () => run(baseInput(message, "message.patch" as unknown as MessageEventTypeV1)),
      "type",
    );
    expectReject(() => run(baseInput(message, "message.start", { event_id: "" })), "event_id");
    expectReject(
      () => run(baseInput(message, "message.start", { event_id: 12 as unknown as string })),
      "event_id",
    );
  });

  it("seq вне безопасных целых и не число — отказ по seq", () => {
    const message = snapshot({ event_seq: 1 });
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, "1", null]) {
      expectReject(
        () => run(baseInput(message, "message.start", { seq: bad as unknown as number })),
        "seq",
      );
    }
  });

  it("снимок не проходит validateMessage — отказ по message с причиной", () => {
    const broken = rawMessage({ revision: 0 }) as unknown as ChatMessageV1;
    expectReject(() => run(baseInput(broken, "message.start")), "message");

    const wrongSchema = { ...snapshot(), schema_version: 2 } as unknown as ChatMessageV1;
    expectReject(() => run(baseInput(wrongSchema, "message.start")), "message");

    const notObject = "message" as unknown as ChatMessageV1;
    expectReject(() => run(baseInput(notObject, "message.start")), "message");
  });

  it("вход не объект или без message — отказ", () => {
    expectReject(() => run(null), "input");
    expectReject(() => run("event"), "input");
    expectReject(() => run({ event_id: "e", seq: 1, type: "message.start" }), "message");
  });
});

describe("makeMessageEvent v1 — чистота", () => {
  it("не мутирует вход и снимок и повторяет результат по значению", () => {
    const message = snapshot();
    const beforeMessage = structuredClone(message);
    const input = baseInput(message, "block.delta", {
      block_id: "b-1",
      append_text: "ещё ",
    });
    const beforeInput = structuredClone(input);

    const first = makeMessageEvent(input);
    const second = makeMessageEvent(input);

    expect(second).toEqual(first);
    expect(message).toEqual(beforeMessage);
    expect(input).toEqual(beforeInput);
  });

  it("правка выданного события не меняет снимок", () => {
    const message = snapshot();
    const event = eventOf(
      makeMessageEvent(baseInput(message, "block.start", { block_id: "b-1" })),
      "block.start",
    );

    event.payload.block.status = "complete";
    event.payload.block.block_id = "changed";

    expect(message.blocks[0]!.status).toBe("streaming");
    expect(message.blocks[0]!.block_id).toBe("b-1");
  });

  it("у события нет своей сборки, порядка и сети: один вызов — одно событие", () => {
    const event = makeMessageEvent(baseInput(snapshot(), "message.start"));

    expect(Object.keys(event).sort()).toEqual([
      "conversation_id",
      "event_id",
      "message_id",
      "message_revision",
      "payload",
      "schema_version",
      "seq",
      "type",
    ]);
    expect(Array.isArray(event)).toBe(false);
  });
});


describe("makeMessageEvent — author review", () => {
  it("does not emit block events for a terminal message snapshot", () => {
    for (const status of ["complete", "error", "cancelled"]) {
      for (const type of ["block.start", "block.delta", "block.complete"] as const) {
        const message = snapshot({ status, blocks: [textBlock("b-1", "partial", type === "block.complete" ? "complete" : "streaming")] });
        expectReject(() => run(baseInput(message, type, { block_id: "b-1", append_text: "x" })), "message.status");
      }
    }
  });

  it("copies a validated deep JSON payload without stack overflow or aliasing", () => {
    let data: Record<string, unknown> = { text: "leaf" };
    for (let i = 0; i < 6000; i++) data = { child: data };
    const message = snapshot({ blocks: [{ block_id: "deep", type: "future", revision: 1, status: "streaming", data }] });
    const event = eventOf(makeMessageEvent(baseInput(message, "message.start")), "message.start");
    let actual = (event.payload.message.blocks[0] as { data: Record<string, unknown> }).data;
    expect(actual === data).toBe(false);
    for (let i = 0; i < 6000; i++) actual = actual.child as Record<string, unknown>;
    expect(actual.text).toBe("leaf");
  });
});
