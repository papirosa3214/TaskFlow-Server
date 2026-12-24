// Готовые блоки v1 по сохранённой строке истории чата.
//
// Проверяется провод истории: текст без оград, виджет, html, композит
// `_composite`, битая ограда и ограда без `type`. Главная проверка — номер
// виджета в истории совпадает с `widget_key`, который вернёт боевой
// `chatChecklist.ts`: правило считается один раз, на сервере, и второй копии
// (в тесте или на телефоне) быть не должно.

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildApp } from "../src/index.js";

import { chatBlocks } from "../src/lib/chatBlocks.js";
import { historyBlocksV1, historyBlocksV1Cached } from "../src/lib/chatV1/historyBlocksV1.js";
import { markdownSegmentsV1 } from "../src/lib/chatV1/markdownSegmentsV1.js";
import { checklistWidgetsOf } from "../src/lib/chatChecklist.js";
import { formatChatMessage } from "../src/lib/chatMessages.js";

const METRICS = '{"type":"metrics","title":"Продажи","rows":[1,2]}';
const CHECKLIST_A = '{"type":"checklist","title":"Шаги","items":[{"text":"раз","done":true}]}';

const fence = (lang: string, body: string): string => "```" + lang + "\n" + body + "\n```";

describe("historyBlocksV1: блоки сохранённой строки", () => {
  it("текст без оград — один готовый текстовый блок с серверной разметкой", () => {
    const text = "Привет, **мир**\n\n- раз\n- два";
    const blocks = historyBlocksV1(text);
    // Разметка на весь текст приходит и из истории (владелец 19.11.2026):
    // иначе восстановленная лента теряла её и телефон разбирал текст заново.
    expect(blocks).toEqual([
      {
        block_id: "history-1",
        type: "text",
        revision: 1,
        status: "complete",
        format: "markdown",
        content: text,
        text_blocks: chatBlocks(text, false),
      },
    ]);
  });

  it("пустой текст — пустой массив блоков", () => {
    expect(historyBlocksV1("")).toEqual([]);
    expect(historyBlocksV1("  \n ")).toEqual([]);
  });

  it("виджет между текстом — text + widget + text, номер 0", () => {
    const blocks = historyBlocksV1(`Смотри:\n\n${fence("widget", METRICS)}\n\nГотово.`);
    expect(blocks.map((block) => block.type)).toEqual(["text", "widget", "text"]);
    const widget = blocks[1] as any;
    expect(widget).toMatchObject({
      type: "widget",
      revision: 1,
      status: "complete",
      component: "metrics",
      widget_index: 0,
    });
    expect(widget.props).toEqual(JSON.parse(METRICS));
  });

  it("html-ограда — отдельный блок html строкой как есть", () => {
    const blocks = historyBlocksV1(`До\n\n${fence("html", "<b>1</b>")}\n\nПосле`);
    expect(blocks.map((block) => block.type)).toEqual(["text", "html", "text"]);
    expect(blocks[1]).toMatchObject({ type: "html", status: "complete", html: "<b>1</b>" });
  });

  it("композит _composite из двух частей — два виджета с подряд идущими номерами", () => {
    const composite = '{"checklists":[{"title":"A","items":[{"text":"а"}]},{"title":"B","items":[{"text":"б"}]}]}';
    const text = fence("widget", composite);
    const blocks = historyBlocksV1(text);
    expect(blocks.map((block) => block.type)).toEqual(["widget", "widget"]);
    expect(blocks.map((block) => (block as any).widget_index)).toEqual([0, 1]);
    expect(blocks.map((block) => (block as any).component)).toEqual(["checklist", "checklist"]);
    // Тот же номер, что у боевого chatChecklist: правило одно.
    expect(checklistWidgetsOf(text).map((widget) => widget.widget_key)).toEqual(["0", "1"]);
  });

  it("битая ограда перед виджетом занимает номер: виджет получает 1", () => {
    const text = `${fence("widget", "{не json}")}\n\n${fence("widget", CHECKLIST_A)}`;
    const blocks = historyBlocksV1(text);
    expect(blocks.map((block) => block.type)).toEqual(["text", "widget"]);
    expect((blocks[1] as any).widget_index).toBe(1);
    expect(checklistWidgetsOf(text).map((widget) => widget.widget_key)).toEqual(["1"]);
  });

  it("ограда widget без type остаётся текстом, но номер занимает", () => {
    const text = `${fence("widget", '{"title":"без типа"}')}\n\n${fence("widget", CHECKLIST_A)}`;
    const blocks = historyBlocksV1(text);
    expect(blocks.map((block) => block.type)).toEqual(["text", "widget"]);
    expect((blocks[0] as any).content).toContain("без типа");
    expect((blocks[1] as any).widget_index).toBe(1);
    expect(checklistWidgetsOf(text).map((widget) => widget.widget_key)).toEqual(["1"]);
  });

  it("номер виджета в истории совпадает с widget_key боевого chatChecklist", () => {
    const text =
      `Текст\n\n${fence("widget", CHECKLIST_A)}\n\nмежду\n\n` +
      `${fence("widget", '{"type":"checklist","id":"вечер","items":[{"text":"чай"}]}')}`;
    const fromHistory = historyBlocksV1(text)
      .filter((block) => block.type === "widget")
      .map((block) => (block as any).widget_index);
    const fromChecklist = checklistWidgetsOf(text).map((widget) => widget.widget_key);
    // Первый виджет адресуется номером, второй — своим id; номер совпадает.
    expect(fromHistory).toEqual([0, 1]);
    expect(fromChecklist).toEqual(["0", "вечер"]);
    expect(fromHistory[0]).toBe(Number(fromChecklist[0]));
    expect(checklistWidgetsOf(text)[1].widget_key).toBe(fromChecklist[1]);
  });

  it("кэш по тексту отдаёт те же блоки", () => {
    const text = `${fence("widget", METRICS)}`;
    expect(historyBlocksV1Cached(text)).toEqual(historyBlocksV1(text));
    expect(historyBlocksV1Cached(text)).toBe(historyBlocksV1Cached(text));
  });

  it("живой отрезок и блок истории несут один и тот же номер", () => {
    const text = `${fence("widget", CHECKLIST_A)}\n\n${fence("widget", '{"type":"chart","title":"x"}')}`;
    const fromLive = markdownSegmentsV1(text, true).map((segment: any) => segment.widget_index);
    const fromHistory = historyBlocksV1(text).map((block: any) => block.widget_index);
    // Явные номера: совпадение «undefined = undefined» ничего бы не доказало.
    expect(fromLive).toEqual([0, 1]);
    expect(fromHistory).toEqual([0, 1]);
  });
});

describe("formatChatMessage: поле blocks_v1", () => {
  const row = (text: string) => ({ id: "history-v1-row", text, task_id: null, kind: null });

  // `formatChatMessage` дочитывает вложения из БД — поднимаем сервер, как это
  // делает `chatCoordination.test.ts`, чтобы схема была настоящей.
  let app: { close: () => Promise<unknown> };
  beforeAll(async () => {
    app = (await buildApp()) as { close: () => Promise<unknown> };
  });
  afterAll(async () => {
    await app?.close();
  });

  it("рядом с прежними blocks появляются готовые блоки v1", () => {
    const message = formatChatMessage(row(`Смотри:\n\n${fence("widget", METRICS)}`)) as any;
    // Прежняя форма не изменилась: её читает старый экран и SyncEngine.
    expect(message.blocks.map((block: any) => block.type)).toEqual(["doc", "widget"]);
    expect(message.blocks_v1.map((block: any) => block.type)).toEqual(["text", "widget"]);
    expect(message.blocks_v1[1]).toMatchObject({ type: "widget", widget_index: 0, component: "metrics" });
    expect(message.text).toContain("```widget");
  });

  it("текст без оград: прежние blocks и один текстовый блок v1", () => {
    const message = formatChatMessage(row("Просто текст")) as any;
    expect(message.blocks.map((block: any) => block.type)).toEqual(["doc"]);
    expect(message.blocks_v1.map((block: any) => block.type)).toEqual(["text"]);
    expect(message.blocks_v1[0].content).toBe("Просто текст");
  });

  it("без текста — пустые blocks и blocks_v1", () => {
    const message = formatChatMessage(row("")) as any;
    expect(message.blocks).toEqual([]);
    expect(message.blocks_v1).toEqual([]);
  });
});
