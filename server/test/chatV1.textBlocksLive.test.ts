// Готовая серверная разметка в текстовом блоке провода v1.
//
// Решение владельца 19.11.2026 (правило «тонкий клиент без нагрева»): разметку
// готовит сервер, телефон только рисует. Формат — тот же `ChatBlock[]`, что
// сервер уже отдаёт другим экранам (`lib/chatBlocks.ts`), в поле `text_blocks`
// текстового блока; в `block.delta` — накопленная разметка блока на этот
// момент, не чаще раза в 300 мс, хвост — в финале хода.
//
// Часы подменены (`now`), поэтому проверка порога детерминирована.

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

beforeEach(() => {
  frames.length = 0;
});

describe("text_blocks живого хода", () => {
  it("разметка приходит не чаще раза в 300 мс", () => {
    const clock = { t: 0 };
    const live = publisher(clock);
    live.start();
    live.appendText("Первый абзац\n\n");
    expect(deltas()[0].payload.text_blocks).toEqual(chatBlocks("Первый абзац\n\n", true));
    expect(deltas()[0].payload.text_tail).toBe("");

    clock.t = 100;
    live.appendText("ещё строка ");
    expect(deltas()[1].payload.text_blocks).toBeUndefined();

    clock.t = 350;
    live.appendText("и хвост.");
    const attached = deltas()[2].payload.text_blocks;
    expect(attached).toEqual(chatBlocks("Первый абзац\n\nещё строка и хвост.", true));

    clock.t = 400;
    live.appendText("!");
    expect(deltas()[3].payload.text_blocks).toBeUndefined();

    clock.t = 700;
    live.appendText("\n\nВторой абзац.");
    expect(deltas()[4].payload.text_blocks).toEqual(
      chatBlocks("Первый абзац\n\nещё строка и хвост.!\n\nВторой абзац.", true),
    );
  });

  it("оформляет неполный JSON-ответ в первую дельту, не выпуская оболочку", () => {
    const live = publisher({ t: 0 });
    live.start();
    live.appendText('{"schema_version":1,"ok":true,"output":[');
    expect(deltas()).toHaveLength(0);
    live.appendText('{"type":"heading","level":2,"text":"Первые итоги');
    expect(deltas()[0].payload).toMatchObject({
      append_text: "## Первые итоги",
      text_blocks: chatBlocks("## Первые итоги", true),
      text_tail: "",
    });
    live.fail("stopped");
  });

  it("показывает место для tf-json до закрытия ограды, но не её синтаксис", () => {
    const live = publisher({ t: 0 });
    live.start();
    live.appendText("Введение.");
    live.appendText("\n\n```tf-json\n");
    expect(deltas().at(-1).payload.text_blocks).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "structured_json_streaming" })]),
    );
    expect(deltas().at(-1).payload.text_tail).toBe("");
    live.fail("stopped");
  });

  it("оформляет остаток при паузе без следующей дельты и не дублирует текст", () => {
    vi.useFakeTimers();
    try {
      const clock = { t: 0 };
      const live = publisher(clock);
      live.start();
      live.appendText("## Заголовок");
      clock.t = 80;
      vi.advanceTimersByTime(80);
      live.appendText(" **жирный**");
      expect(deltas().at(-1).payload.text_blocks).toBeUndefined();
      clock.t = 299;
      vi.advanceTimersByTime(219);
      expect(deltas()).toHaveLength(2);
      clock.t = 300;
      vi.advanceTimersByTime(1);
      expect(deltas().at(-1).payload).toMatchObject({
        append_text: "",
        text_blocks: chatBlocks("## Заголовок **жирный**", true),
        text_tail: "",
      });
      live.complete();
      expect(snapshot().blocks[0].content).toBe("## Заголовок **жирный**");
    } finally { vi.useRealTimers(); }
  });

  it("отмена и финал отменяют запланированную разметку", () => {
    vi.useFakeTimers();
    try {
      for (const end of ["complete", "fail"] as const) {
        const live = publisher({ t: 0 });
        live.start();
        live.appendText("Часть");
        live.appendText(" ответа");
        if (end === "fail") live.fail("stopped");
        else live.complete();
        const count = events().length;
        vi.advanceTimersByTime(500);
        expect(events()).toHaveLength(count);
      }
    } finally { vi.useRealTimers(); }
  });

  it("хвост хода несёт полную разметку в block.complete", () => {
    const clock = { t: 0 };
    const live = publisher(clock);
    live.start();
    live.appendText("Абзац.\n\n| a | b |\n| - | - |\n| 1 | 2 |\n");
    clock.t = 10;
    live.complete("Абзац.\n\n| a | b |\n| - | - |\n| 1 | 2 |\n");

    const tail = completed().filter((event: any) => event.payload.block.type === "text").pop();
    expect(tail).toBeDefined();
    expect(tail.payload.block.text_blocks).toEqual(
      chatBlocks("Абзац.\n\n| a | b |\n| - | - |\n| 1 | 2 |\n", false),
    );
    const final = snapshot();
    const textBlock = final.blocks.find((block: any) => block.type === "text");
    expect(textBlock.text_blocks).toEqual(
      chatBlocks("Абзац.\n\n| a | b |\n| - | - |\n| 1 | 2 |\n", false),
    );
  });

  it("снимок блока в block.start тоже несёт разметку", () => {
    const clock = { t: 0 };
    const live = publisher(clock);
    live.start();
    live.appendText("**Жирный** текст\n\n");
    clock.t = 400;
    live.appendText("Обычный.");
    live.complete();

    const block = snapshot().blocks.find((item: any) => item.type === "text");
    expect(block.text_blocks).toEqual(chatBlocks("**Жирный** текст\n\nОбычный.", false));
    // Разметка — ровно серверный ChatBlock, телефон не пересчитывает.
    expect(Array.isArray(block.text_blocks)).toBe(true);
    expect(block.text_blocks[0].type).toBe("doc");
  });
});

it.each(["step","error"] as const)("сразу передаёт остаток разметки перед %s, не дожидаясь финального ответа", ending=>{
  vi.useFakeTimers();
  try {
    const clock={t:0};
    const live=publisher(clock);
    live.start();
    live.appendText("Смотрю сер");
    clock.t=10;
    live.appendText("верный маршрут.");
    expect(deltas().at(-1).payload.text_tail).toBe("верный маршрут.");
    if(ending==="step")live.startStep("fixture-step",{name:"Тест",state:"running"});
    else live.fail("stopped");
    const previous=events().at(-2);
    expect(previous.type).toBe("block.delta");
    expect(previous.payload).toMatchObject({
      append_text:"",
      text_blocks:chatBlocks("Смотрю серверный маршрут.",true),
      text_tail:"",
    });
    const count=events().length;
    vi.advanceTimersByTime(600);
    expect(events()).toHaveLength(count);
  } finally {vi.useRealTimers();}
});
