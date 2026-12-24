// Полный текст ответа в разметке v1: хвост дельты, финал блока и история.
//
// Владелец 19.11.2026, срочная поломка после выкладки готовых блоков: живой ход
// «не дописывается до конца». Причина — разметка приходит не чаще раза в 300 мс
// и закрытие блока не всегда пересчитывало её; телефон, рисуя только разметку,
// терял последние символы, а сохранённая история не несла разметки вовсе.
//
// Правило, которое здесь закреплено:
//   • `block.delta` несёт `text_tail` — часть текста, которой в разметке нет;
//   • `block.complete` и снимок сообщения несут разметку на ВЕСЬ текст блока и
//     пустой хвост;
//   • `historyBlocksV1` отдаёт такую же разметку на весь текст строки.
//
// Часы подменены (`now`), поэтому порог разметки детерминирован.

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
import { chatBlocks } from "../src/lib/chatBlocks.js";
import { historyBlocksV1 } from "../src/lib/chatV1/historyBlocksV1.js";
import type { MessageOrigin } from "../src/lib/chatV1/originTypes.js";

const ORIGIN: MessageOrigin = { kind: "assistant", run_id: "run-1", input_message_id: "q-1" };

function publisher(clock: { t: number }) {
  return new ChatV1LivePublisher({
    conversation_id: "conv-1",
    message_id: "msg-1",
    role: "assistant",
    origin: ORIGIN,
    audience: () => ["u1"],
    now: () => clock.t,
  });
}

const events = () => frames.map((frame) => frame.wire.event);
const deltas = () => events().filter((event: any) => event.type === "block.delta");
const completed = () => events().filter((event: any) => event.type === "block.complete");
const snapshot = () => events()[events().length - 1].payload.message;
const textBlocks = (blocks: any[]) => blocks.filter((block: any) => block.type === "text");

beforeEach(() => {
  frames.length = 0;
});

describe("хвост текста в живом ходе", () => {
  it("дельта без новой разметки несёт хвост, и разметка с хвостом — весь текст", () => {
    const clock = { t: 0 };
    const live = publisher(clock);
    live.start();
    live.appendText("Первый абзац ");
    clock.t = 400;
    live.appendText("и разметка.");
    const withMarkup = deltas()[1].payload;
    expect(withMarkup.text_blocks).toEqual(chatBlocks("Первый абзац и разметка.", true));
    expect(withMarkup.text_tail).toBe("");

    // Порог ещё не прошёл: разметка прежняя, а хвост растёт с каждым куском.
    clock.t = 450;
    live.appendText(" Хвост раз");
    const grown = deltas()[2].payload;
    expect(grown.text_blocks).toBeUndefined();
    expect(grown.text_tail).toBe(" Хвост раз");
    expect(grown.append_text).toBe(" Хвост раз");

    clock.t = 460;
    live.appendText(" и два.");
    expect(deltas()[3].payload.text_tail).toBe(" Хвост раз и два.");

    // Разметка + хвост всегда дают ровно накопленный текст блока: телефон
    // рисует блоки и дописывает под ними хвост простым текстом, поэтому ни
    // один символ ответа не теряется между разметками.
    expect("Первый абзац и разметка." + deltas()[3].payload.text_tail).toBe(
      "Первый абзац и разметка. Хвост раз и два.",
    );
    // Последний снимок блока (block.complete ниже) — разметка плюс тот же хвост.
    live.complete();
    const done = textBlocks(completed().map((event: any) => event.payload.block)).pop();
    expect(done.content).toBe("Первый абзац и разметка. Хвост раз и два.");
    expect(done.text_tail).toBe("");
  });

  it("block.complete несёт разметку на весь текст и пустой хвост", () => {
    const clock = { t: 0 };
    const live = publisher(clock);
    live.start();
    live.appendText("Начало ответа ");
    clock.t = 400;
    live.appendText("и продолжение, которого в разметке не было.");
    const text = "Начало ответа и продолжение, которого в разметке не было.";
    clock.t = 500;
    live.complete(text);

    const done = textBlocks(completed().map((event: any) => event.payload.block)).pop();
    expect(done.content).toBe(text);
    expect(done.text_blocks).toEqual(chatBlocks(text, false));
    expect(done.text_tail).toBe("");

    const inSnapshot = textBlocks(snapshot().blocks)[0];
    expect(inSnapshot.text_blocks).toEqual(chatBlocks(text, false));
    expect(inSnapshot.text_tail).toBe("");
  });

  it("итог, который не продолжает дельты, всё равно даёт разметку на весь текст", () => {
    const clock = { t: 0 };
    const live = publisher(clock);
    live.start();
    live.appendText("Черновик, который модель переписала.");
    clock.t = 400;
    live.appendText(" Хвост черновика.");
    const final = "Совсем другой итог ответа.";
    clock.t = 900;
    live.complete(final);

    const done = textBlocks(completed().map((event: any) => event.payload.block)).pop();
    expect(done.content).toBe(final);
    expect(done.text_blocks).toEqual(chatBlocks(final, false));
    expect(done.text_tail).toBe("");
  });

  it("комментарий роли по ходу не рвёт границы: каждый блок закрыт своей разметкой", () => {
    const clock = { t: 0 };
    const live = publisher(clock);
    live.start();
    live.appendText("Сначала посмотрю файлы ");
    clock.t = 400;
    live.appendText("и вернусь с ответом.");
    clock.t = 500;
    live.injectStatus("Проверяю chatV1Live.ts");
    clock.t = 900;
    live.appendText("Готово: правка в одном месте.");
    clock.t = 1000;
    live.complete();

    const blocks = textBlocks(completed().map((event: any) => event.payload.block));
    expect(blocks).toHaveLength(3);
    for (const block of blocks) {
      expect(block.text_blocks).toEqual(chatBlocks(block.content, false));
      expect(block.text_tail).toBe("");
    }
  });

  it("обрыв хода не теряет хвост: разметка плюс хвост дают весь текст блока", () => {
    const clock = { t: 0 };
    const live = publisher(clock);
    live.start();
    live.appendText("Частичный ответ ");
    clock.t = 400;
    live.appendText("до обрыва.");
    clock.t = 450;
    live.appendText(" Ещё кусок без разметки.");
    live.fail("model_error", true);

    const blocks = textBlocks(snapshot().blocks);
    expect(blocks).toHaveLength(1);
    const [block] = blocks;
    expect(block.status).toBe("complete");
    expect(block.text_blocks).toEqual(chatBlocks("Частичный ответ до обрыва. Ещё кусок без разметки.", true));
    expect(block.text_tail).toBe("");
    expect(block.content).toBe(
      "Частичный ответ до обрыва. Ещё кусок без разметки.",
    );
  });
});

describe("разметка сохранённой строки истории", () => {
  it("текстовый блок истории несёт разметку на весь текст", () => {
    const text = "Текст **жирный** и обычный.\n\n| a | b |\n| - | - |\n| 1 | 2 |";
    const blocks = textBlocks(historyBlocksV1(text));
    expect(blocks).toHaveLength(1);
    expect(blocks[0].content).toBe(text);
    expect(blocks[0].text_blocks).toEqual(chatBlocks(text, false));
    // Разметка — не пустая: телефон не разбирает текст заново.
    expect(Array.isArray(blocks[0].text_blocks)).toBe(true);
    expect(blocks[0].text_blocks.length).toBeGreaterThan(0);
  });

  it("история с оградой виджета тоже несёт разметку в текстовых блоках", () => {
    const text = 'До виджета.\n\n```widget\n{"type":"tf-checklist","items":[]}\n```\n\nПосле виджета.';
    const blocks = historyBlocksV1(text);
    expect(blocks.some((block: any) => block.type === "widget")).toBe(true);
    for (const block of textBlocks(blocks)) {
      expect(block.text_blocks).toEqual(chatBlocks(block.content, false));
    }
  });
});
