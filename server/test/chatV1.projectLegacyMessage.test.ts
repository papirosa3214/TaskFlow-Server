// Адаптер старой сохранённой истории к ChatMessageV1 — на настоящем ядре chatV1.
//
// Тесты на реальном projectLegacyMessage: проверяется проекция прежней записи
// (markdown/код/таблица/виджет) в сообщение v1, устойчивый block_id,
// сохранность канонического снимка без пересборки и адресный отказ на битом
// входе. На провод v1 текст уходит одной формой — markdown в `content`;
// серверные `render_blocks` прежней записи остаются серверными данными.
// Ничего не запускает, в БД и runtime не ходит.

import { describe, expect, it } from "vitest";
import type { ChatMessageV1 } from "../src/lib/chatV1/messageTypes.js";
import { projectLegacyMessage } from "../src/lib/chatV1/projectLegacyMessage.js";
import { expectNoRenderBlocks } from "./chatV1.wireShape.js";

type Json = Record<string, unknown>;

/** Настоящая схема виджета metrics: items с label/value. */
const METRICS_WIDGET = {
  type: "metrics",
  title: "Неделя",
  items: [{ label: "Задачи", value: "12" }],
};

const HISTORY_TEXT = [
  "## Итоги",
  "",
  "- раз",
  "- два",
  "",
  "```bash",
  "ls -la",
  "```",
  "",
  "| Задача | Статус |",
  "| --- | ---: |",
  "| A | 12 |",
  "",
  "```widget",
  JSON.stringify(METRICS_WIDGET),
  "```",
].join("\n");

/** Стабильный идентификатор единственного текстового блока старой записи. */
function legacyBlockId(conversationId: string, messageId: string): string {
  return JSON.stringify(["chatv1", conversationId, messageId, "legacy-text", 0]);
}

function legacy(over: Json = {}): ChatMessageV1 {
  return projectLegacyMessage({
    conversation_id: "conv-legacy",
    message_id: "msg-legacy",
    role: "assistant",
    text: "Старый ответ",
    ...over,
  } as never);
}

/** Канонический финальный снимок v1: своя ревизия, место в потоке, происхождение. */
function canonicalFinal(over: Json = {}): Json {
  return {
    schema_version: 1,
    conversation_id: "conv-canon",
    message_id: "msg-canon",
    revision: 7,
    event_seq: 42,
    role: "assistant",
    status: "complete",
    origin: { kind: "assistant", run_id: "run-9", input_message_id: "msg-owner-1" },
    blocks: [
      {
        block_id: "canon-text-1",
        type: "text",
        revision: 7,
        status: "complete",
        format: "markdown",
        content: "Готовый ответ **как есть**",
      },
    ],
    ...over,
  };
}

function expectTypeError(field: string, run: () => unknown): void {
  let error: unknown;
  try {
    run();
  } catch (caught) {
    error = caught;
  }
  expect(error, "ожидалась TypeError").toBeInstanceOf(TypeError);
  expect((error as Error).message.split(":")[0].trim()).toContain(field);
}

describe("projectLegacyMessage — старая история без канонического снимка", () => {
  it("markdown, код, таблица и виджет — один text-блок с текстом как единственной формой", () => {
    const message = legacy({ text: HISTORY_TEXT });

    expect(message).toEqual({
      schema_version: 1,
      conversation_id: "conv-legacy",
      message_id: "msg-legacy",
      revision: 1,
      event_seq: 0,
      role: "assistant",
      status: "complete",
      origin: { kind: "legacy", run_id: null, input_message_id: null },
      blocks: [
        {
          block_id: legacyBlockId("conv-legacy", "msg-legacy"),
          type: "text",
          revision: 1,
          status: "complete",
          format: "markdown",
          content: HISTORY_TEXT,
        },
      ],
    });

    // Markdown приходит целиком, код, таблица и виджет остаются его текстом:
    // второй, заранее разложенной сервером разметки на проводе нет.
    const block = message.blocks[0] as Json;
    expect(block.content).toBe(HISTORY_TEXT);
    expect(block).not.toHaveProperty("render_blocks");
    expect(block.content).toContain(JSON.stringify(METRICS_WIDGET));
    expectNoRenderBlocks(message, "проекция старой записи");
  });

  it("block_id стабилен по разговору и сообщению, а не по тексту", () => {
    const first = legacy({ text: "Первый вариант ответа" });
    const changedText = legacy({ text: "Совсем другой текст ответа" });
    const otherMessage = legacy({ message_id: "msg-other" });
    const otherConversation = legacy({ conversation_id: "conv-other" });

    expect(changedText.blocks[0].block_id).toBe(first.blocks[0].block_id);
    expect(first.blocks[0].block_id).toBe(legacyBlockId("conv-legacy", "msg-legacy"));
    expect(otherMessage.blocks[0].block_id).not.toBe(first.blocks[0].block_id);
    expect(otherConversation.blocks[0].block_id).not.toBe(first.blocks[0].block_id);
    // Идентификатор не выводится ни из текста, ни из времени.
    expect(first.blocks[0].block_id).not.toContain("Первый вариант");
    expect(JSON.stringify(first)).not.toContain(String(Date.now()).slice(0, 8));
  });

  it("серверные render_blocks прежней записи на провод не переносятся", () => {
    const prepared: Json[] = [
      { type: "doc", doc: { type: "doc", content: [{ type: "text", text: "не из компилятора" }] }, chars: 75 },
    ];

    const message = legacy({ text: "Текст, который сервер разложил для Telegram", render_blocks: prepared });

    expect(message.blocks[0]).toMatchObject({
      type: "text",
      content: "Текст, который сервер разложил для Telegram",
    });
    expect(message.blocks[0]).not.toHaveProperty("render_blocks");
    expectNoRenderBlocks(message, "проекция записи с серверной разметкой");
  });

  it("незнакомый вид серверной разметки тоже не попадает в сообщение", () => {
    const prepared: Json[] = [
      { type: "legacy-unknown-9", payload: { deeply: { kept: [1, 2, { three: null }] } }, extra: true },
    ];

    const message = legacy({ text: "", render_blocks: prepared });

    expect(message.blocks[0]).toMatchObject({ type: "text", content: "" });
    expect(message.blocks[0]).not.toHaveProperty("render_blocks");
    expectNoRenderBlocks(message, "проекция с незнакомой разметкой");
  });

  it("пустой текст допустим и даёт единственный пустой text-блок", () => {
    const message = legacy({ text: "" });

    expect(message.blocks).toHaveLength(1);
    expect(message.blocks[0]).toMatchObject({
      block_id: legacyBlockId("conv-legacy", "msg-legacy"),
      type: "text",
      revision: 1,
      status: "complete",
      format: "markdown",
      content: "",
    });
  });

  it("status по умолчанию complete; error и cancelled переносятся на сообщение", () => {
    expect(legacy().status).toBe("complete");
    expect(legacy({ status: "error" }).status).toBe("error");
    expect(legacy({ status: "cancelled" }).status).toBe("cancelled");
    // Старый блок — законченный текст, поэтому блок остаётся complete.
    expect(legacy({ status: "error" }).blocks[0].status).toBe("complete");
  });

  it("роль берётся явно от вызывающей стороны и не угадывается по тексту", () => {
    const text = "Ответ ассистента с **разметкой**";

    expect(legacy({ text, role: "user" }).role).toBe("user");
    expect(legacy({ text, role: "tool" }).role).toBe("tool");
    expect(legacy({ text, role: "system" }).role).toBe("system");
  });

  it("канонический снимок глубоко копируется, а результат не связан со входом", () => {
    // Вид блока берётся разобранный (`widget`, ARCHITECTURE-v1 §3): нагрузка в
    // `props`, поэтому глубокое копирование проверяется на ней.
    const canonical = canonicalFinal({
      blocks: [
        {
          block_id: "canon-widget-1",
          type: "widget",
          revision: 4,
          status: "complete",
          component: "metrics",
          props: { type: "metrics", nested: { list: [{ deep: "значение" }] } },
          widget_index: 0,
        },
      ],
    });

    const message = projectLegacyMessage({
      conversation_id: "conv-canon",
      message_id: "msg-canon",
      role: "assistant",
      text: "Текст",
      canonical_message: canonical,
    } as never);
    const props = (message.blocks[0] as { props: { nested: { list: Array<{ deep: string }> } } }).props;

    expect(props.nested.list[0].deep).toBe("значение");
    expect(props).not.toBe((canonical.blocks as Json[])[0].props);

    // Правка входа не меняет результат.
    const source = ((canonical.blocks as Json[])[0].props as { nested: { list: Array<{ deep: string }> } });
    source.nested.list[0].deep = "изменено";
    expect(props.nested.list[0].deep).toBe("значение");

    // Правка результата не меняет вход.
    props.nested.list[0].deep = "обратно";
    expect(source.nested.list[0].deep).toBe("изменено");
  });
});

describe("projectLegacyMessage — канонический снимок передан", () => {
  it("финальный снимок возвращается целиком: ревизия, место в потоке, происхождение, блоки", () => {
    const canonical = canonicalFinal();

    const message = projectLegacyMessage({
      conversation_id: "conv-canon",
      message_id: "msg-canon",
      role: "assistant",
      text: "Текст старой записи, который не должен перебить канонический",
      canonical_message: canonical,
    } as never);

    expect(message).toEqual(canonical);
    expect(message.revision).toBe(7);
    expect(message.event_seq).toBe(42);
    expect(message.origin).toEqual({ kind: "assistant", run_id: "run-9", input_message_id: "msg-owner-1" });
    expect(message.blocks[0].block_id).toBe("canon-text-1");
    expect((message.blocks[0] as Json).content).toBe("Готовый ответ **как есть**");
    expectNoRenderBlocks(message, "канонический снимок");
  });

  it("снимок идущего потока сохраняется как есть", () => {
    const canonical = canonicalFinal({
      revision: 3,
      event_seq: 11,
      status: "streaming",
      blocks: [
        {
          block_id: "canon-stream-1",
          type: "text",
          revision: 3,
          status: "streaming",
          format: "markdown",
          content: "Печатается",
        },
        { block_id: "canon-unknown-1", type: "tool_call", revision: 1, status: "complete", data: { id: "t-1" } },
      ],
    });

    const message = projectLegacyMessage({
      conversation_id: "conv-canon",
      message_id: "msg-canon",
      role: "assistant",
      text: "",
      canonical_message: canonical,
    } as never);

    expect(message).toEqual(canonical);
    expect(message.status).toBe("streaming");
    expect(message.blocks.map((b) => b.status)).toEqual(["streaming", "complete"]);
    expect(message.blocks[1]).toEqual({
      block_id: "canon-unknown-1",
      type: "tool_call",
      revision: 1,
      status: "complete",
      data: { id: "t-1" },
    });
  });

  it("канонический снимок не пересобирается из text и не связан со входом", () => {
    const canonical = canonicalFinal();
    const message = projectLegacyMessage({
      conversation_id: "conv-canon",
      message_id: "msg-canon",
      role: "assistant",
      text: "Совсем другой текст",
      canonical_message: canonical,
    } as never);

    // Текст канонического блока — его собственный, а не входной.
    expect((message.blocks[0] as { content: string }).content).toBe("Готовый ответ **как есть**");

    const canonicalBlocks = canonical.blocks as Json[];
    expect(message.blocks[0]).not.toBe(canonicalBlocks[0]);
    (message.blocks[0] as { content: string }).content = "правка результата";
    expect(canonicalBlocks[0].content).toBe("Готовый ответ **как есть**");
  });

  it("битый канонический снимок — адресный отказ без отката к старой записи", () => {
    const broken: Array<{ name: string; value: unknown }> = [
      { name: "null", value: null },
      { name: "строка", value: "сообщение" },
      { name: "массив", value: [] },
      { name: "пустой объект", value: {} },
      { name: "без schema_version", value: canonicalFinal({ schema_version: undefined }) },
      { name: "чужая схема", value: canonicalFinal({ schema_version: 2 }) },
      { name: "ревизия 0", value: canonicalFinal({ revision: 0 }) },
      { name: "битое происхождение", value: canonicalFinal({ origin: { kind: "assistant" } }) },
      { name: "роль против происхождения", value: canonicalFinal({ role: "user" }) },
      { name: "дубль block_id", value: canonicalFinal({ blocks: [(canonicalFinal().blocks as Json[])[0], (canonicalFinal().blocks as Json[])[0]] }) },
    ];

    for (const { name, value } of broken) {
      let error: unknown;
      try {
        projectLegacyMessage({
          conversation_id: "conv-canon",
          message_id: "msg-canon",
          role: "assistant",
          text: "Старый текст",
          canonical_message: value,
        } as never);
      } catch (caught) {
        error = caught;
      }
      expect(error, `канонический снимок: ${name}`).toBeInstanceOf(TypeError);
      expect((error as Error).message).toContain("canonical_message");
    }
  });

  it("чужой conversation_id или message_id в снимке — отказ, а не тихая проекция старой записи", () => {
    expectTypeError("canonical_message", () =>
      projectLegacyMessage({
        conversation_id: "conv-other",
        message_id: "msg-canon",
        role: "assistant",
        text: "Старый текст",
        canonical_message: canonicalFinal(),
      } as never),
    );
    expectTypeError("canonical_message", () =>
      projectLegacyMessage({
        conversation_id: "conv-canon",
        message_id: "msg-other",
        role: "assistant",
        text: "Старый текст",
        canonical_message: canonicalFinal(),
      } as never),
    );
  });
});

describe("projectLegacyMessage — битый вход", () => {
  const base = {
    conversation_id: "conv-legacy",
    message_id: "msg-legacy",
    role: "assistant",
    text: "Текст",
  };

  const malformed: Array<{ name: string; input: unknown; field: string }> = [
    { name: "вход не объект", input: null, field: "input" },
    { name: "вход массив", input: [], field: "input" },
    { name: "вход строка", input: "legacy", field: "input" },
    { name: "пустой conversation_id", input: { ...base, conversation_id: "" }, field: "conversation_id" },
    { name: "conversation_id из пробелов", input: { ...base, conversation_id: "   " }, field: "conversation_id" },
    { name: "conversation_id не строка", input: { ...base, conversation_id: 42 }, field: "conversation_id" },
    { name: "conversation_id отсутствует", input: { message_id: "m", role: "assistant", text: "t" }, field: "conversation_id" },
    { name: "пустой message_id", input: { ...base, message_id: "" }, field: "message_id" },
    { name: "message_id null", input: { ...base, message_id: null }, field: "message_id" },
    { name: "неизвестная роль", input: { ...base, role: "bot" }, field: "role" },
    { name: "роль отсутствует", input: { conversation_id: "c", message_id: "m", text: "t" }, field: "role" },
    { name: "text не строка", input: { ...base, text: 5 }, field: "text" },
    { name: "text null", input: { ...base, text: null }, field: "text" },
    { name: "text отсутствует", input: { conversation_id: "c", message_id: "m", role: "assistant" }, field: "text" },
    { name: "неизвестный status", input: { ...base, status: "done" }, field: "status" },
    { name: "status streaming", input: { ...base, status: "streaming" }, field: "status" },
    { name: "status null", input: { ...base, status: null }, field: "status" },
  ];

  for (const { name, input, field } of malformed) {
    it(`отвергает ${name} с TypeError по полю ${field}`, () => {
      expectTypeError(field, () => projectLegacyMessage(input as never));
    });
  }

  it("ID не нормализуются: пробелы и регистр сохраняются как есть", () => {
    const message = legacy({ conversation_id: " Conv-1 ", message_id: "MSG 1" });

    expect(message.conversation_id).toBe(" Conv-1 ");
    expect(message.message_id).toBe("MSG 1");
    expect(message.blocks[0].block_id).toBe(legacyBlockId(" Conv-1 ", "MSG 1"));
  });

  it("скаляры проверяются и при переданном каноническом снимке", () => {
    expectTypeError("text", () =>
      projectLegacyMessage({
        conversation_id: "conv-canon",
        message_id: "msg-canon",
        role: "assistant",
        text: 7,
        canonical_message: canonicalFinal(),
      } as never),
    );
    expectTypeError("role", () =>
      projectLegacyMessage({
        conversation_id: "conv-canon",
        message_id: "msg-canon",
        role: "bot",
        text: "Текст",
        canonical_message: canonicalFinal(),
      } as never),
    );
    expectTypeError("status", () =>
      projectLegacyMessage({
        conversation_id: "conv-canon",
        message_id: "msg-canon",
        role: "assistant",
        text: "Текст",
        status: "streaming",
        canonical_message: canonicalFinal(),
      } as never),
    );
  });
});
