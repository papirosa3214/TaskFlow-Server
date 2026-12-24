// Живой поток v1: второй вид блока — виджет из закрытой ограды.
//
// Тесты идут на настоящем издателе и настоящем ядре, подменён только
// ws-хелпер. Проверяется именно провод: закрытая ограда ```widget становится
// отдельным блоком `widget` (component + props) рядом с текстом, незакрытая —
// остаётся незакрытым текстом, виджет без `component` не выпускается, а
// готовой раскладки (`render_blocks`, `text_blocks`) в кадрах нет.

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

const WIDGET_JSON = '{"type":"metrics","title":"Продажи","rows":[1,2]}';

beforeEach(() => {
  frames.length = 0;
});

describe("блок widget в потоке v1", () => {
  it("закрытая ограда выпускает отдельный блок widget рядом с текстом", () => {
    const live = publisher();
    live.start();
    live.appendText("Смотри:\n\n");
    live.appendText("```widget\n" + WIDGET_JSON + "\n```\n\nГотово.");
    live.complete("Смотри:\n\n```widget\n" + WIDGET_JSON + "\n```\n\nГотово.");

    const message = completedMessage();
    expect(message.blocks.map((block: any) => block.type)).toEqual(["text", "widget", "text"]);

    const widget = message.blocks[1];
    expect(Object.keys(widget).sort()).toEqual([
      "block_id",
      "component",
      "props",
      "revision",
      "status",
      "type",
      "widget_index",
    ]);
    expect(widget).toMatchObject({ type: "widget", component: "metrics", status: "complete" });
    expect(widget.props).toEqual(JSON.parse(WIDGET_JSON));

    // Текстовые блоки — markdown как есть, без виджета внутри.
    expect(message.blocks[0].type).toBe("text");
    expect(message.blocks[0].content.trim()).toBe("Смотри:");
    expect(message.blocks[0].content).not.toContain("```");
    expect(message.blocks[2].type).toBe("text");
    expect(message.blocks[2].content.trim()).toBe("Готово.");
    expect(message.blocks[2].content).not.toContain("```");

    // Виджет не растёт дельтами: у него block.start и сразу block.complete.
    const all = events();
    const widgetId = widget.block_id;
    const widgetStarts = all.filter(
      (event) => event.type === "block.start" && event.payload.block.block_id === widgetId,
    );
    const widgetCompletes = all.filter(
      (event) => event.type === "block.complete" && event.payload.block.block_id === widgetId,
    );
    expect(widgetStarts).toHaveLength(1);
    expect(widgetCompletes).toHaveLength(1);
    expect(widgetStarts[0].payload.block).toMatchObject({
      type: "widget",
      component: "metrics",
      status: "streaming",
      revision: 1,
    });
    expect(widgetCompletes[0].payload.block).toMatchObject({ status: "complete", revision: 2 });
    const widgetDeltas = all.filter(
      (event) => event.type === "block.delta" && event.payload.block_id === widgetId,
    );
    expect(widgetDeltas).toHaveLength(0);

    expectNoRenderBlocks(all, "поток с виджетом");
    expect(all[all.length - 1].payload.message.status).toBe("complete");
  });

  it("незакрытая ограда остаётся текстом и виджетом не становится", () => {
    const live = publisher();
    live.start();
    live.appendText("Текст\n\n```widget\n" + WIDGET_JSON);
    live.complete("Текст\n\n```widget\n" + WIDGET_JSON);

    const message = completedMessage();
    expect(message.blocks).toHaveLength(1);
    expect(message.blocks[0].type).toBe("text");
    expect(message.blocks[0].content).toContain("```widget");
    expect(message.blocks[0].content).toContain("metrics");

    const all = events();
    expect(all.filter((event) => event.type === "block.start" && event.payload.block.type === "widget")).toHaveLength(
      0,
    );
    expectNoRenderBlocks(all, "незакрытая ограда");
  });

  it("виджет без component не выпускается: ограда остаётся текстом", () => {
    const live = publisher();
    live.start();
    const source = "Итог:\n\n```widget\n{\"title\":\"без типа\"}\n```\n";
    live.appendText(source);
    live.complete(source);

    const message = completedMessage();
    expect(message.blocks.map((block: any) => block.type)).toEqual(["text"]);
    expect(message.blocks[0].content).toContain("без типа");
    expect(events().filter((event) => event.type === "block.start" && event.payload.block.type === "widget")).toHaveLength(
      0,
    );
  });

  it("битый JSON в ограде не превращается в виджет", () => {
    const live = publisher();
    live.start();
    const source = "```widget\n{не json}\n```";
    live.appendText(source);
    live.complete(source);

    const message = completedMessage();
    expect(message.blocks.map((block: any) => block.type)).toEqual(["text"]);
    expect(message.blocks[0].content).toContain("{не json}");
  });

  it("в props нет готовой раскладки: только JSON виджета", () => {
    const live = publisher();
    live.start();
    const json = '{"type":"card","title":"t","text":"a\\n# Заголовок"}';
    const source = "```widget\n" + json + "\n```";
    live.appendText(source);
    live.complete(source);

    const widget = completedMessage().blocks.find((block: any) => block.type === "widget");
    expect(widget).toBeTruthy();
    expect(widget.props).toEqual(JSON.parse(json));
    expect(Object.keys(widget.props).sort()).toEqual(["text", "title", "type"]);
    expect(JSON.stringify(widget.props)).not.toContain("text_blocks");
    expectNoRenderBlocks(frames, "провод виджета");
  });

  it("```tf-widget разбирается так же, как widget", () => {
    const live = publisher();
    live.start();
    const source = "```tf-widget\n" + WIDGET_JSON + "\n```";
    live.appendText(source);
    live.complete(source);

    const widget = completedMessage().blocks.find((block: any) => block.type === "widget");
    expect(widget).toMatchObject({ component: "metrics" });
  });
});

it("validates closed Swift OpenUI before publishing and keeps neighboring text", () => {
  const live = publisher();
  const first = '```openui-swift\nroot = Col([';
  const program = first + 'Text("Да")])\n```';
  live.start();
  live.appendText("До\n" + first);
  expect(events().some(e => e.payload.append_text === first)).toBe(false);
  expect(events().some(e => e.payload.append_text === "До")).toBe(true);
  live.appendText(program.slice(first.length) + "\nПосле");
  live.complete("До\n" + program + "\nПосле");
  expect(completedMessage().blocks.map((b:any) => b.content)).toEqual(["До",program,"После"]);
});


it("never publishes a disallowed Card through the live SDK path",()=>{
  const live=publisher();
  const program=String.fromCharCode(96).repeat(3)+'openui-swift\nroot = Col([Card([Text("Фото")])])\n'+String.fromCharCode(96).repeat(3);
  live.start();
  live.appendText("До\n"+program+"\nПосле");
  live.complete("До\n"+program+"\nПосле");
  expect(JSON.stringify(events())).not.toContain("openui-swift");
  expect(completedMessage().blocks.map((b:any)=>b.content)).toEqual(["До","После"]);
});
