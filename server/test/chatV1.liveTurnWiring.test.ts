// Живой ход роли отдаёт поток v1 тому же получателю, что и старый кадр.
//
// Проверяется связка `LiveTurn` ↔ `ChatV1LivePublisher`: старт, дельты
// текста, авторитетный итог, терминальный кадр и номер сообщения, равный
// номеру сохраняемого ответа. Runtime модели и сеть не поднимаются — ход
// наполняется теми же событиями рантайма, что и в бою; ws-хелпер подменён,
// поэтому старые `chats:live*` кадры сюда не попадают. Текст на проводе —
// только markdown в блоке, второй разметки в кадрах нет.

import { beforeEach, describe, expect, it, vi } from "vitest";

interface Frame {
  ids: string[];
  wire: any;
}

const frames: Frame[] = [];

vi.mock("../src/ws.js", () => ({
  broadcastToUsers: vi.fn((ids: string[], wire: any) => {
    if (wire?.type !== "chats:v1:event") return;
    frames.push({ ids: [...ids], wire: JSON.parse(JSON.stringify(wire)) });
  }),
}));

import { _resetLiveTurnsForTests, startLiveTurn } from "../src/runtime/chatLiveTurn.js";
import { expectNoRenderBlocks } from "./chatV1.wireShape.js";
import { unwrapRoleEnvelopeText } from "../src/lib/roleContractV1.js";

const text = (delta: string) => ({
  type: "message_update",
  assistantMessageEvent: { type: "text_delta", delta },
});
const toolStart = (id: string, toolName: string, args: unknown) => ({
  type: "tool_execution_start",
  toolCallId: id,
  toolName,
  args,
});

function liveTurn(over: Record<string, unknown> = {}) {
  return startLiveTurn({
    chatId: "c1",
    userId: "role_qa",
    name: "QA",
    triggerMessageId: "q-1",
    messageId: "reply-1",
    audience: () => ["u1", "role_qa"],
    ...over,
  });
}

const events = () => frames.map((frame) => frame.wire.event);

beforeEach(() => {
  frames.length = 0;
  _resetLiveTurnsForTests();
});

describe("ход роли и поток v1", () => {
  it("старт хода отдаёт message.start с номером сохраняемого ответа", () => {
    const turn = liveTurn();

    expect(turn.v1MessageId()).toBe("reply-1");
    expect(frames).toHaveLength(1);
    expect(frames[0].ids).toEqual(["u1", "role_qa"]);
    expect(frames[0].wire).toMatchObject({
      type: "chats:v1:event",
      chat_id: "c1",
      message_id: "reply-1",
    });
    expect(events()[0].type).toBe("message.start");
    expect(events()[0].payload.message).toMatchObject({
      message_id: "reply-1",
      conversation_id: "c1",
      role: "assistant",
      status: "streaming",
    });
    expect(events()[0].payload.message.origin).toMatchObject({
      kind: "assistant",
      run_id: turn.turnId,
      input_message_id: "q-1",
    });
  });

  it("текст модели идёт в v1 одним блоком, шаг инструмента — отдельный step", () => {
    const turn = liveTurn();
    turn.onEvent(text("Привет, ") as any);
    const afterFirst = events();
    turn.onEvent(text("мир") as any);
    turn.onEvent(toolStart("t1", "taskflow_notes_search", { query: "x" }) as any);
    turn.onEvent(text("— продолжаю.") as any);

    const all = events();
    // Шаг — block.start type step с ID вызова; текст после него — новый
    // блок (LOCK-CHATV1-STEP-TEXT-BOUNDARY-20261117), второго text-start
    // не в прежний блок, а отдельным `text-2`.
    const wireText=all.filter(event=>event.type!=="block.delta" || event.payload.append_text!=="");
    expect(wireText.map((event) => event.type)).toEqual([
      "message.start",
      "block.start",
      "block.delta",
      "block.delta",
      "block.start",
      "block.start",
      "block.delta",
    ]);
    expect(wireText[4].payload.block).toMatchObject({ block_id: "t1", type: "step", status: "streaming" });
    expect(wireText[5].payload.block).toMatchObject({ block_id: "text-2", type: "text" });
    expect(all.filter((event) => event.type === "block.start")).toHaveLength(3);
    expect(
      wireText
        .filter((event) => event.type === "block.delta")
        .map((event) => event.payload.append_text),
    ).toEqual(["Привет, ", "мир", "— продолжаю."]);
    expect(afterFirst.map((event) => event.type)).toEqual([
      "message.start",
      "block.start",
      "block.delta",
    ]);
    expect(new Set(all.map((event) => event.message_id))).toEqual(new Set(["reply-1"]));
    expectNoRenderBlocks(all, "живой ход: дельты текста");
  });

  it("сохранённый ответ закрывает поток с авторитетным текстом", () => {
    const turn = liveTurn();
    turn.onEvent(text("черновик") as any);
    turn.replaceFinalText("Готово.");
    turn.finish({ deferAnnounce: true });
    turn.announceEnd("reply-1");

    const all = events();
    expect(all.map((event) => event.type)).toEqual([
      "message.start",
      "block.start",
      "block.delta",
      "block.complete",
      "message.complete",
    ]);
    expect(all[3].payload.block).toMatchObject({
      block_id: "text-1",
      status: "complete",
      content: "Готово.",
    });
    expect(all[4].payload.message).toMatchObject({ message_id: "reply-1", status: "complete" });
    expect(all[3].payload.block).not.toHaveProperty("render_blocks");
    expectNoRenderBlocks(all, "живой ход: завершение");
  });

  it("ход без сохранённого ответа закрывается ошибкой", () => {
    const turn = liveTurn();
    turn.onEvent(text("часть") as any);
    turn.finish({ deferAnnounce: true });
    turn.announceEnd(null);

    const last = events().at(-1);
    expect(last.type).toBe("message.error");
    expect(last.payload.code).toBe("reply_not_saved");
  });

  it("сбой хода при сохранённом ответе закрывается ошибкой с его причиной", () => {
    const turn = liveTurn();
    turn.onEvent(text("часть") as any);
    turn.markV1Failure("owner_interrupt");
    turn.finish({ deferAnnounce: true });
    turn.announceEnd("reply-1");

    const last = events().at(-1);
    expect(last.type).toBe("message.error");
    expect(last.payload.code).toBe("owner_interrupt");
  });

  it("ход без выданного номера ответа поток не заводит", () => {
    const turn = liveTurn({ messageId: null });
    turn.onEvent(text("текст") as any);
    turn.finish({ deferAnnounce: true });
    turn.announceEnd("reply-2");

    expect(turn.v1MessageId()).toBeNull();
    expect(frames).toEqual([]);
  });

  it("немой двойник (ход уже идёт) поток не заводит", () => {
    liveTurn();
    const started = frames.length;
    const twin = liveTurn();
    twin.onEvent(text("текст") as any);
    twin.finish({ deferAnnounce: true });
    twin.announceEnd("reply-3");

    expect(frames.length).toBe(started);
  });
});

// Сырой конверт роли в живом ходе: ход кладёт в `source` сырые дельты, а
// телефон видит только видимый текст. Оболочка не течёт ни одним куском,
// заголовок не получает выдуманного уровня, виджет и html встают до финала,
// а авторитетный `finalText` (тот же видимый текст, что отдают маршруты)
// закрывает сообщение.
const WIRE_ENVELOPE = JSON.stringify({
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

const WIRE_SHELL_TOKENS = ["schema_version", '"output"', '"type"', '"level"', '"widget"', '"columns"'];

const wireVisibleText = (all: any[]) =>
  all
    .filter((event) => event.type === "block.delta")
    .map((event) => String(event.payload.append_text ?? ""))
    .join("");

describe("сырой конверт в живом ходе", () => {
  it("кусок за куском: оболочки нет, заголовок ждёт level, финал авторитетный", () => {
    const turn = liveTurn();
    const levelAt = WIRE_ENVELOPE.indexOf('"level":3');
    // Куски не пересекаются: границы проверок режут поток, а не повторяют байты.
    const feed = (from: number, to: number) => {
      for (let i = from; i < to; i += 6) {
        turn.onEvent(text(WIRE_ENVELOPE.slice(i, Math.min(i + 6, to))) as any);
      }
    };
    for (let i = 0; i < levelAt; i += 6) {
      turn.onEvent(text(WIRE_ENVELOPE.slice(i, Math.min(i + 6, levelAt))) as any);
      const visible = wireVisibleText(events());
      for (const token of WIRE_SHELL_TOKENS) {
        expect(visible, `кусок ${i}: ${token}`).not.toContain(token);
      }
    }
    expect(wireVisibleText(events())).not.toContain("Итог");

    feed(levelAt, levelAt + '"level":3}'.length);
    expect(wireVisibleText(events())).toBe("### Итог");

    feed(levelAt + '"level":3}'.length, WIRE_ENVELOPE.length);
    const liveEvents = events();
    const liveVisible = wireVisibleText(liveEvents);
    for (const token of WIRE_SHELL_TOKENS) expect(liveVisible).not.toContain(token);
    expect(liveVisible).toContain("Проверил две заметки.");
    expect(
      liveEvents.some(
        (event) => event.type === "block.start" && event.payload.block.type === "widget",
      ),
    ).toBe(true);
    expect(
      liveEvents.some(
        (event) => event.type === "block.complete" && event.payload.block.type === "html",
      ),
    ).toBe(true);

    // Маршруты отдают уже видимый текст — ровно его и получает финал.
    const finalText = unwrapRoleEnvelopeText(WIRE_ENVELOPE);
    turn.replaceFinalText(finalText);
    turn.finish({ deferAnnounce: true });
    turn.announceEnd("reply-1");

    const done = events().at(-1)!;
    expect(done.type).toBe("message.complete");
    const messageText = done.payload.message.blocks
      .filter((block: any) => block.type === "text")
      .map((block: any) => String(block.content ?? ""))
      .join("\n\n");
    for (const token of WIRE_SHELL_TOKENS) expect(messageText).not.toContain(token);
    expect(messageText).toContain("### Итог");
    expect(done.payload.message.blocks.some((block: any) => block.type === "widget")).toBe(true);
    expect(done.payload.message.blocks.some((block: any) => block.type === "html")).toBe(true);
    expectNoRenderBlocks(events(), "живой ход с конвертом");
  });

  it("шаг внутри конверта: pre-step текст цел, после шага — текст, а не JSON", () => {
    const turn = liveTurn();
    turn.onEvent(text('{"schema_version":1,"ok":true,"output":[{"type":"text","text":"Ищу."}') as any);
    turn.onEvent(toolStart("t1", "taskflow_notes_search", { query: "x" }) as any);
    turn.onEvent(text(',{"type":"text","text":"Нашёл три заметки."}]}') as any);
    turn.replaceFinalText("Нашёл три заметки.");
    turn.finish({ deferAnnounce: true });
    turn.announceEnd("reply-1");

    const all = events();
    const visible = wireVisibleText(all);
    for (const token of WIRE_SHELL_TOKENS) expect(visible).not.toContain(token);
    expect(visible).toContain("Ищу.");
    expect(visible).toContain("Нашёл три заметки.");

    const blocks = all.at(-1)!.payload.message.blocks;
    expect(blocks.map((block: any) => [block.block_id, block.type])).toEqual([
      ["text-1", "text"],
      ["t1", "step"],
      ["text-2", "text"],
    ]);
    expect(blocks[0].content).toBe("Ищу.");
    expect(blocks[2].content).toBe("Нашёл три заметки.");
  });
});
