// Живой поток v1: третий вид блока — html из закрытой ограды.
//
// Тесты идут на настоящем издателе и настоящем ядре, подменён только
// ws-хелпер. Проверяется именно провод: закрытая ограда ```html (и
// ```artifact) становится отдельным блоком `html` рядом с текстом,
// незакрытая — остаётся незакрытым текстом, пустая страница блоком не
// становится. Разбор — прежний `chatBlocks.ts`, второго нет.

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

import { TextMessageStreamV1 } from "../src/lib/chatV1/TextMessageStreamV1.js";
import { ChatV1LivePublisher } from "../src/runtime/chatV1Live.js";
import type { MessageOrigin } from "../src/lib/chatV1/originTypes.js";
import { expectNoRenderBlocks } from "./chatV1.wireShape.js";

const ORIGIN: MessageOrigin = { kind: "assistant", run_id: "run-1", input_message_id: "q-1" };

function publisher() {
  return new ChatV1LivePublisher({
    conversation_id: "conv-1",
    message_id: "msg-1",
    role: "assistant",
    origin: ORIGIN,
    audience: () => ["u1", "role_qa"],
  });
}

/** Только события v1, в порядке отдачи. */
const events = () => frames.map((frame) => frame.wire.event);

/** Последний подтверждённый снимок сообщения. */
function completedMessage(): any {
  const all = events();
  const last = all[all.length - 1];
  expect(last.type).toBe("message.complete");
  return last.payload.message;
}

// Разметка-страница: внутри есть решётка и звёздочки, чтобы было видно, что
// сервер её не переписывает и не превращает в markdown.
const PAGE = "<h1>Отчёт</h1>\n<p># не заголовок и **не жирный**</p>";

beforeEach(() => {
  frames.length = 0;
});

describe("блок html в потоке v1", () => {
  it("command-panel with surrounding text and quoted grep arrives as native html in completed wire",()=>{
    const live=publisher();live.start();
    const text="Проверка:\n\n```command-panel\n"+JSON.stringify({command:"grep -E '21st|fetch failed' log.txt",label:"Поиск ошибок"})+"\n```\n\nГотово.";
    live.appendText(text);live.complete(text);
    const message=completedMessage();
    expect(message.blocks.map((block:any)=>block.type)).toEqual(["text","html","text"]);
    expect(message.blocks[1].html).toContain("data-c=");
  });

  it("закрытая ограда выпускает отдельный блок html рядом с текстом", () => {
    const live = publisher();
    live.start();
    live.appendText("Готово:\n\n");
    live.appendText("```html\n" + PAGE + "\n```\n\nДальше.");
    live.complete("Готово:\n\n```html\n" + PAGE + "\n```\n\nДальше.");

    const message = completedMessage();
    expect(message.blocks.map((block: any) => block.type)).toEqual(["text", "html", "text"]);

    const block = message.blocks[1];
    expect(Object.keys(block).sort()).toEqual([
      "block_id",
      "html",
      "revision",
      "status",
      "type",
    ]);
    expect(block).toMatchObject({ type: "html", status: "complete" });
    // Разметка как есть: ни markdown-преобразований, ни готовой раскладки.
    expect(block.html).toBe(PAGE);

    // Текстовые блоки — markdown без ограды внутри.
    expect(message.blocks[0].type).toBe("text");
    expect(message.blocks[0].content.trim()).toBe("Готово:");
    expect(message.blocks[0].content).not.toContain("```");
    expect(message.blocks[2].type).toBe("text");
    expect(message.blocks[2].content.trim()).toBe("Дальше.");
    expect(message.blocks[2].content).not.toContain("```");

    // Страница не растёт дельтами: `block.start` и сразу `block.complete`.
    const all = events();
    const id = block.block_id;
    expect(
      all.filter((event) => event.type === "block.start" && event.payload.block.block_id === id),
    ).toHaveLength(1);
    expect(
      all.filter((event) => event.type === "block.complete" && event.payload.block.block_id === id),
    ).toHaveLength(1);
    expect(
      all.filter((event) => event.type === "block.delta" && event.payload.block_id === id),
    ).toHaveLength(0);

    expectNoRenderBlocks(all, "поток с html");
    expect(all[all.length - 1].payload.message.status).toBe("complete");
  });

  it("```artifact разбирается так же, как html", () => {
    const live = publisher();
    live.start();
    const source = "```artifact\n" + PAGE + "\n```";
    live.appendText(source);
    live.complete(source);

    const block = completedMessage().blocks.find((item: any) => item.type === "html");
    expect(block).toBeTruthy();
    expect(block.html).toBe(PAGE);
  });

  it("ответ начинается с ограды: пока она открыта, текстом она не висит", () => {
    const live = publisher();
    live.start();
    live.appendText("```htm");
    live.appendText("l\n<p>Страница</p>\n``");

    // Ограда открыта и ещё не дописана: блоков нет вовсе, сырого ```html нет.
    expect(events().filter((event) => event.type === "block.start")).toHaveLength(0);

    live.appendText("`");
    live.appendText("\n\nДальше.");
    live.complete("```html\n<p>Страница</p>\n```\n\nДальше.");

    const message = completedMessage();
    expect(message.blocks.map((block: any) => block.type)).toEqual(["html", "text"]);
    expect(message.blocks[0].html).toBe("<p>Страница</p>");
    expect(message.blocks[1].content.trim()).toBe("Дальше.");
    expect(JSON.stringify(message.blocks)).not.toContain("```");
  });

  it("ответ из незакрытой ограды в завершённом виде остаётся текстом", () => {
    const live = publisher();
    live.start();
    live.appendText("```html\n<p>Страница</p>");
    live.complete("```html\n<p>Страница</p>");

    const message = completedMessage();
    expect(message.blocks.map((block: any) => block.type)).toEqual(["text"]);
    expect(message.blocks[0].content).toContain("```html");
    expect(message.blocks[0].content).toContain("<p>Страница</p>");
  });

  it("незакрытая ограда остаётся текстом и html не становится", () => {
    const live = publisher();
    live.start();
    live.appendText("Текст\n\n```html\n<h1>Начало</h1>");
    live.complete("Текст\n\n```html\n<h1>Начало</h1>");

    const message = completedMessage();
    expect(message.blocks).toHaveLength(1);
    expect(message.blocks[0].type).toBe("text");
    expect(message.blocks[0].content).toContain("```html");
    expect(message.blocks[0].content).toContain("<h1>Начало</h1>");

    expect(
      events().filter(
        (event) => event.type === "block.start" && event.payload.block.type === "html",
      ),
    ).toHaveLength(0);
    expectNoRenderBlocks(events(), "незакрытая ограда html");
  });

  it("пустая страница блоком не становится: ограда остаётся текстом", () => {
    const live = publisher();
    live.start();
    const source = "Итог:\n\n```html\n   \n```\n";
    live.appendText(source);
    live.complete(source);

    const message = completedMessage();
    expect(message.blocks.map((block: any) => block.type)).toEqual(["text"]);
    expect(message.blocks[0].content).toContain("```html");
    expect(
      events().filter(
        (event) => event.type === "block.start" && event.payload.block.type === "html",
      ),
    ).toHaveLength(0);
  });
});

describe("контроллер v1: страница целиком, дельт нет", () => {
  const stream = () => {
    const live = new TextMessageStreamV1({
      conversation_id: "conv-1",
      message_id: "msg-1",
      role: "assistant",
      origin: ORIGIN,
    });
    live.start();
    return live;
  };

  it("startHtml отдаёт block.start со страницей и без дельт", () => {
    const live = stream();
    const events = live.startHtml("html-1", PAGE);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "block.start",
      payload: { block: { block_id: "html-1", type: "html", html: PAGE, status: "streaming" } },
    });
    // Дельта текста и дельта страницы в один блок не смешиваются.
    expect(() => live.appendText("html-1", "x")).toThrow(TypeError);
  });

  it("startHtml не берёт пустую или пробельную страницу", () => {
    const live = stream();
    for (const html of ["", "   \n \t"]) {
      expect(() => live.startHtml("html-1", html), JSON.stringify(html)).toThrow(TypeError);
    }
    expect(live.snapshot().blocks).toHaveLength(0);
  });

  it("finalContent на html-блоке — отказ: содержимое зафиксировано на start", () => {
    const live = stream();
    live.startHtml("html-1", PAGE);
    expect(() => live.completeBlock("html-1", "<p>другое</p>")).toThrow(TypeError);
    // Завершение без finalContent проходит: страница уже пришла целиком.
    const events = live.completeBlock("html-1");
    expect(events.map((event) => event.type)).toEqual(["block.complete"]);
    expect(events[0].payload).toMatchObject({
      block: { block_id: "html-1", type: "html", html: PAGE, status: "complete" },
    });
  });
});
