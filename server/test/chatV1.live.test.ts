// Издатель живого потока v1: провод сообщения от `message.start` до финала.
//
// Тесты идут на настоящем ядре (`TextMessageStreamV1` и его фундамент), а
// подменён только ws-хелпер: проверяется провод — конверт кадра, адресаты,
// порядок, ревизии и терминальность, а не повторно форма события. Отдельно
// проверяется, что ни один кадр провода не несёт второй формы текста:
// markdown в блоке — единственное представление.

import { beforeEach, describe, expect, it, vi } from "vitest";

interface Frame {
  ids: string[];
  wire: any;
}

const frames: Frame[] = [];

vi.mock("../src/ws.js", () => ({
  broadcastToUsers: vi.fn((ids: string[], wire: unknown) => {
    frames.push({ ids: [...ids], wire: JSON.parse(JSON.stringify(wire)) });
  }),
}));

import { ChatV1LivePublisher } from "../src/runtime/chatV1Live.js";
import type { MessageOrigin } from "../src/lib/chatV1/originTypes.js";
import { expectNoRenderBlocks } from "./chatV1.wireShape.js";

const ORIGIN: MessageOrigin = { kind: "assistant", run_id: "run-1", input_message_id: "q-1" };

function publisher(over: Record<string, unknown> = {}) {
  return new ChatV1LivePublisher({
    conversation_id: "conv-1",
    message_id: "msg-1",
    role: "assistant",
    origin: ORIGIN,
    audience: () => ["u1", "role_qa"],
    ...over,
  });
}

/** Только события v1, в порядке отдачи. */
const events = () => frames.map((frame) => frame.wire.event);

beforeEach(() => {
  frames.length = 0;
});

describe("провод v1", () => {
  it("start отдаёт message.start в конверте chats:v1:event", () => {
    const live = publisher();
    live.start();

    expect(frames).toHaveLength(1);
    const { ids, wire } = frames[0];
    expect(ids).toEqual(["u1", "role_qa"]);
    expect(wire.type).toBe("chats:v1:event");
    expect(wire.chat_id).toBe("conv-1");
    expect(wire.message_id).toBe("msg-1");
    expect(wire.event.type).toBe("message.start");
    expect(wire.event.seq).toBe(1);
    expect(wire.event.message_revision).toBe(1);
    expect(wire.event.message_id).toBe("msg-1");
    expect(wire.event.conversation_id).toBe("conv-1");
    expect(wire.event.payload.message).toMatchObject({
      conversation_id: "conv-1",
      message_id: "msg-1",
      role: "assistant",
      status: "streaming",
      blocks: [],
    });
  });

  it("appendText открывает блок и растёт строго по ревизиям", () => {
    const live = publisher();
    live.start();
    live.appendText("Привет, ");
    live.appendText("мир");

    const all = events();
    expect(all.map((event) => event.type)).toEqual([
      "message.start",
      "block.start",
      "block.delta",
      "block.delta",
    ]);

    // seq и message_revision растут на каждое событие, ревизия равна номеру.
    expect(all.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    expect(all.map((event) => event.message_revision)).toEqual([1, 2, 3, 4]);
    // Одно сообщение на весь поток.
    expect(new Set(all.map((event) => event.message_id))).toEqual(new Set(["msg-1"]));
    expect(new Set(frames.map((frame) => frame.wire.chat_id))).toEqual(new Set(["conv-1"]));

    const [start, delta] = all.slice(1);
    expect(start.payload.block).toMatchObject({ block_id: "text-1", type: "text", status: "streaming" });
    expect(start.payload.block).not.toHaveProperty("render_blocks");
    expect(delta.payload).toMatchObject({ block_id: "text-1", append_text: "Привет, " });
    expect(Object.keys(delta.payload).sort()).toEqual(["append_text", "block_id", "block_type", "revision", "text_blocks", "text_tail"]);
    expect(delta.payload.text_tail).toBe("");
    expectNoRenderBlocks(all, "поток дельт");
  });

  it("complete отдаёт block.complete и message.complete с авторитетным текстом", () => {
    const live = publisher();
    live.start();
    live.appendText("черновик");
    live.replaceText("Итоговый текст.");
    live.complete();

    const all = events();
    expect(all.map((event) => event.type)).toEqual([
      "message.start",
      "block.start",
      "block.delta",
      "block.complete",
      "message.complete",
    ]);

    const blockComplete = all[3];
    expect(blockComplete.payload.block).toMatchObject({
      block_id: "text-1",
      status: "complete",
      content: "Итоговый текст.",
    });

    const messageComplete = all[4];
    expect(messageComplete.payload.message.status).toBe("complete");
    expect(messageComplete.payload.message.blocks).toMatchObject([
      { block_id: "text-1", status: "complete", content: "Итоговый текст." },
    ]);
    expect(messageComplete.message_revision).toBe(5);
    expect(blockComplete.payload.block).not.toHaveProperty("render_blocks");
    expectNoRenderBlocks(all, "завершённый поток");
  });

  it("complete без дельт всё равно отдаёт итоговый текст", () => {
    const live = publisher();
    live.start();
    live.complete("Только итог.");

    const all = events();
    expect(all.map((event) => event.type)).toEqual([
      "message.start",
      "block.start",
      "block.delta",
      "block.complete",
      "message.complete",
    ]);
    expect(all[3].payload.block).toMatchObject({ block_id: "text-1", content: "Только итог." });
  });

  it("fail отдаёт message.error с причиной", () => {
    const live = publisher();
    live.start();
    live.appendText("часть");
    live.fail("error");

    const all = events();
    expect(all.map((event) => event.type)).toEqual([
      "message.start",
      "block.start",
      "block.delta",
      "message.error",
    ]);
    const failed = all[3];
    expect(failed.payload.code).toBe("error");
    expect(failed.payload.retryable).toBe(false);
    expect(failed.payload.message.status).toBe("error");
  });

  it("после терминального кадра новых событий нет", () => {
    const live = publisher();
    live.start();
    live.appendText("ответ");
    live.complete("ответ");
    const countAfterComplete = frames.length;

    live.start();
    live.appendText("ещё");
    live.replaceText("ещё");
    live.complete("ещё");
    live.fail("error");
    expect(frames.length).toBe(countAfterComplete);

    // Тот же запрет для потока, закрытого ошибкой.
    frames.length = 0;
    const failedTurn = publisher();
    failedTurn.start();
    failedTurn.fail("error");
    const countAfterFail = frames.length;
    failedTurn.appendText("ещё");
    failedTurn.complete();
    failedTurn.fail("error");
    expect(frames.length).toBe(countAfterFail);
  });

  it("ни один кадр провода не несёт render_blocks", () => {
    const live = publisher();
    live.start();
    live.appendText("Первый ");
    live.appendText("кусок с **жирным**\n\nи абзацем");
    live.replaceText("Итоговый **текст**.");
    live.complete();

    expect(frames).not.toHaveLength(0);
    for (const frame of frames) {
      expect(frame.wire).not.toHaveProperty("render_blocks");
      expectNoRenderBlocks(frame.wire, "кадр chats:v1:event");
    }
    expectNoRenderBlocks(frames, "весь провод v1");
  });

  it("пустой кусок не даёт событий", () => {
    const live = publisher();
    live.start();
    live.appendText("");
    expect(events().map((event) => event.type)).toEqual(["message.start"]);
  });
});

// Живой конверт v1: на телефон уходит только видимый текст, оболочка конверта
// не течёт даже посимвольно, а готовые блоки (виджет, html, таблица) встают
// на место до `complete()`.
const ENVELOPE_RAW = JSON.stringify({
  schema_version: 1,
  ok: true,
  output: [
    { type: "heading", text: "Итог", level: 3 },
    { type: "text", text: "Проверил две заметки." },
    { type: "table", title: "Смета", columns: ["Позиция", "Сумма"], rows: [["Работа", "100"]] },
    { type: "widget", widget: { type: "card", title: "Продажи", rows: [{ label: "Сумма", value: "100" }] } },
    { type: "html", title: "Итог", html: "<p>Итог</p>" },
  ],
  artifacts: [],
  plan_artifact: null,
  error: null,
  next_hint: null,
});

/** Служебные ключи конверта не должны появляться в видимом тексте. */
const SHELL_TOKENS = ["schema_version", '"output"', '"type"', '"level"', '"widget"', '"columns"'];

const emittedText = (all: any[]) =>
  all
    .filter((event) => event.type === "block.delta")
    .map((event) => String(event.payload.append_text ?? ""))
    .join("");

const feedInChunks = (live: ChatV1LivePublisher, text: string, size = 6) => {
  for (let i = 0; i < text.length; i += size) {
    live.appendText(text.slice(i, i + size));
    const visible = emittedText(events());
    for (const token of SHELL_TOKENS) {
      expect(visible, `кусок ${i}: ${token}`).not.toContain(token);
    }
  }
};

describe("живой конверт v1: оболочка не течёт в поток", () => {
  it("heading ждёт level, готовые блоки встают по порядку до complete()", () => {
    const live = publisher();
    live.start();
    const levelAt = ENVELOPE_RAW.indexOf('"level":3');
    feedInChunks(live, ENVELOPE_RAW.slice(0, levelAt));
    expect(emittedText(events())).not.toContain("Итог");

    feedInChunks(live, '"level":3}');
    expect(emittedText(events())).toBe("### Итог");

    feedInChunks(live, ENVELOPE_RAW.slice(levelAt + '"level":3}'.length));
    const all = events();
    const visible = emittedText(all);
    expect(visible).toContain("Проверил две заметки.");
    expect(visible).toContain("| Позиция | Сумма |");
    // Виджет и html — отдельными блоками сразу, ещё до завершения сообщения.
    for (const kind of ["widget", "html"] as const) {
      const started = all.filter(
        (event) => event.type === "block.start" && event.payload.block.type === kind,
      );
      expect(started, kind).toHaveLength(1);
      expect(
        all.some((event) => event.type === "block.complete" && event.payload.block.type === kind),
        kind,
      ).toBe(true);
    }
    expectNoRenderBlocks(all, "живой конверт");

    live.complete();
    const done = events().at(-1)!;
    expect(done.type).toBe("message.complete");
    const messageText = done.payload.message.blocks
      .filter((block: any) => block.type === "text")
      .map((block: any) => String(block.content ?? ""))
      .join("\n\n");
    for (const token of SHELL_TOKENS) expect(messageText).not.toContain(token);
    expect(messageText).toContain("### Итог");
    expect(done.payload.message.blocks.some((block: any) => block.type === "widget")).toBe(true);
  });

  it("авторитетный финал заменяет живой хвост и не оставляет оболочки", () => {
    const live = publisher();
    live.start();
    live.appendText(ENVELOPE_RAW.slice(0, 60));
    live.replaceText("Готовый итог.");
    live.complete();

    const all = events();
    const done = all.at(-1)!;
    expect(done.type).toBe("message.complete");
    expect(done.payload.message.blocks).toMatchObject([
      { type: "text", status: "complete", content: "Готовый итог." },
    ]);
    expect(JSON.stringify(done.payload.message.blocks)).not.toContain("schema_version");
    for (const token of SHELL_TOKENS) expect(emittedText(all)).not.toContain(token);
  });

  it("простой текст и шаги без конверта не меняются", () => {
    const live = publisher();
    live.start();
    live.appendText("Ищу.");
    live.startStep("call-1", { name: "Поиск", description: "заметки", state: "running" });
    live.appendText("Нашёл три заметки.");
    live.complete("Нашёл три заметки.");

    const all = events();
    expect(
      all
        .filter((event) => event.type === "block.delta")
        .map((event) => event.payload.append_text),
    ).toEqual(["Ищу.", "Нашёл три заметки."]);
    const done = all.at(-1)!;
    const blocks = done.payload.message.blocks;
    expect(blocks.map((block: any) => [block.block_id, block.type])).toEqual([
      ["text-1", "text"],
      ["call-1", "step"],
      ["text-2", "text"],
    ]);
    expect(blocks[0].content).toBe("Ищу.");
    expect(blocks[2].content).toBe("Нашёл три заметки.");
  });

  it("шаг внутри конверта: pre-step текст цел, после шага — текст, а не JSON", () => {
    const live = publisher();
    live.start();
    live.appendText('{"schema_version":1,"ok":true,"output":[{"type":"text","text":"Ищу."}');
    live.startStep("call-1", { name: "Поиск", description: "заметки", state: "running" });
    live.appendText(',{"type":"text","text":"Нашёл три заметки."}]}');
    live.replaceText("Нашёл три заметки.");
    live.complete();

    const all = events();
    const visible = emittedText(all);
    for (const token of SHELL_TOKENS) expect(visible).not.toContain(token);
    expect(visible).toContain("Ищу.");
    expect(visible).toContain("Нашёл три заметки.");

    const blocks = all.at(-1)!.payload.message.blocks;
    expect(blocks.map((block: any) => [block.block_id, block.type])).toEqual([
      ["text-1", "text"],
      ["call-1", "step"],
      ["text-2", "text"],
    ]);
    expect(blocks[0].content).toBe("Ищу.");
    expect(blocks[2].content).toBe("Нашёл три заметки.");
  });
});

describe("живой конверт v1: ограда, разрезанная дельтами", () => {
  const raw = JSON.stringify({
    schema_version: 1,
    ok: true,
    output: [
      { type: "heading", text: "Итог", level: 3 },
      { type: "text", text: "Проверил две заметки." },
    ],
    artifacts: [],
    plan_artifact: null,
    error: null,
    next_hint: null,
  });

  for (const head of [["``", "`json\n"], ["`", "``json\n"], ["```", "json\n"]]) {
    it(`ограда кусками ${JSON.stringify(head)}: complete несёт весь итог`, () => {
      const live = publisher();
      live.start();
      for (const chunk of ["Сейчас прове", "рю.\n\n", ...head]) live.appendText(chunk);
      for (let i = 0; i < raw.length; i += 10) live.appendText(raw.slice(i, i + 10));
      live.appendText("\n``");
      live.appendText("`");
      live.replaceText("Сейчас проверю.\n\n### Итог\n\nПроверил две заметки.");
      live.complete();

      const all = events();
      expect(emittedText(all)).not.toContain("`");
      const done = all.find((event) => event.type === "message.complete");
      const text = done.payload.message.blocks.map((block: any) => block.content ?? "").join("\n\n");
      expect(text).toContain("Сейчас проверю.");
      expect(text).toContain("### Итог");
      expect(text).toContain("Проверил две заметки.");
    });
  }
});

describe("живой конверт v1: шаг между ответами", () => {
  const env = (text: string) =>
    JSON.stringify({
      schema_version: 1,
      ok: true,
      output: [{ type: "text", text }],
      artifacts: [],
      plan_artifact: null,
      error: null,
      next_hint: null,
    });
  const blockTexts = (all: any[]) => {
    const done = all.find((event) => event.type === "message.complete");
    return done.payload.message.blocks
      .filter((block: any) => block.type === "text")
      .map((block: any) => block.content);
  };

  it("два конверта вокруг шага: ни в живом потоке, ни в итоге нет JSON", () => {
    const live = publisher();
    live.start();
    const first = env("Первый ответ.");
    for (let i = 0; i < first.length; i += 7) live.appendText(first.slice(i, i + 7));
    live.startStep("call-1", { name: "Поиск", description: "заметки", state: "running" });
    live.completeStep("call-1", { name: "Поиск", description: "заметки", state: "done" });
    const second = env("Второй ответ.");
    for (let i = 0; i < second.length; i += 7) {
      live.appendText(second.slice(i, i + 7));
      for (const token of ["schema_v", "{", '"ok"']) expect(emittedText(events())).not.toContain(token);
    }
    live.complete("Второй ответ.");
    expect(blockTexts(events())).toEqual(["Первый ответ.", "Второй ответ."]);
  });

  it("итог целиком (с текстом до шага) не дублирует текст до шага", () => {
    const live = publisher();
    live.start();
    live.appendText("Начинаю поиск.");
    live.startStep("call-1", { name: "Поиск", description: "заметки", state: "running" });
    live.completeStep("call-1", { name: "Поиск", description: "заметки", state: "done" });
    live.appendText("Нашёл две заметки.");
    live.complete("Начинаю поиск.\n\nНашёл две заметки.");
    expect(blockTexts(events())).toEqual(["Начинаю поиск.", "Нашёл две заметки."]);
  });

  it("итог последнего хода остаётся как есть", () => {
    const live = publisher();
    live.start();
    live.appendText("Начинаю поиск.");
    live.startStep("call-1", { name: "Поиск", description: "заметки", state: "running" });
    live.appendText("Нашёл две");
    live.complete("Нашёл две заметки.");
    expect(blockTexts(events())).toEqual(["Начинаю поиск.", "Нашёл две заметки."]);
  });
});

describe("живой конверт v1: шаг посреди головы ограды", () => {
  const body = '{"schema_version":1,"ok":true,"output":[{"type":"text","text":"Нашёл две заметки."}]}';
  for (let n = 1; n <= 7; n += 1) {
    it(`ограда разрезана шагом после ${n} символов: JSON не течёт`, () => {
      const live = publisher();
      live.start();
      live.appendText("Проверил заметки.\n\n" + "```json\n".slice(0, n));
      live.startStep("s", { name: "Поиск", description: "заметки", state: "running" });
      live.completeStep("s", { name: "Поиск", description: "заметки", state: "done" });
      live.appendText("```json\n".slice(n) + body + "\n```\n");
      const visible = emittedText(events());
      expect(visible).not.toContain("schema_version");
      expect(visible).not.toContain("{");
    });
  }

  it("показанная часть снимается с итога только по границе слова", () => {
    const live = publisher();
    live.start();
    live.appendText("Ок");
    live.startStep("s", { name: "Поиск", description: "заметки", state: "running" });
    live.completeStep("s", { name: "Поиск", description: "заметки", state: "done" });
    live.complete("Октябрьский отчёт готов.");
    const done = events().find((event) => event.type === "message.complete");
    const texts = done.payload.message.blocks.filter((b: any) => b.type === "text").map((b: any) => b.content);
    expect(texts).toEqual(["Ок", "Октябрьский отчёт готов."]);
  });
});
