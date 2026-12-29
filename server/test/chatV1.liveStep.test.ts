// Живой ход роли: шаг инструмента уходит в v1 существующим type step.
//
// Тест идёт на настоящем LiveTurn и настоящем издателе; подменён только
// ws-хелпер. Проверяется провод: начало шага видно до завершения, закрытие
// тем же ID, текст ответа не пропадает. Thinking и старые chats:live* сюда
// не входят.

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

import {
  _resetLiveTurnsForTests,
  startLiveTurn,
  stepDetail,
} from "../src/runtime/chatLiveTurn.js";

const TOOL = "taskflow_notes_search";
const ARGS = { query: "x" };

const text = (delta: string) => ({
  type: "message_update",
  assistantMessageEvent: { type: "text_delta", delta },
});
const toolStart = (id: string) => ({
  type: "tool_execution_start",
  toolCallId: id,
  toolName: TOOL,
  args: ARGS,
});
const toolEnd = (id: string) => ({
  type: "tool_execution_end",
  toolCallId: id,
  toolName: TOOL,
  isError: false,
  result: { content: [{ type: "text", text: '{"ok":true}' }] },
});

function liveTurn() {
  return startLiveTurn({
    chatId: "c1",
    userId: "role_qa",
    name: "QA",
    triggerMessageId: "q-1",
    messageId: "reply-1",
    audience: () => ["u1", "role_qa"],
  });
}

const events = () => frames.map((frame) => frame.wire.event);
const stepEvents = (id: string) =>
  events().filter(
    (event) =>
      (event.type === "block.start" || event.type === "block.update" || event.type === "block.complete") &&
      event.payload?.block?.block_id === id,
  );

beforeEach(() => {
  frames.length = 0;
  _resetLiveTurnsForTests();
});

describe("ход роли: шаг инструмента в потоке v1", () => {
  it.each(["taskflow_delegate","taskflow_call_role","taskflow_t3_delegate","taskflow_t3_delegation_status"])("T3 action %s has an exact typed link independent of clipped text and preserves its step identity",async(tool)=>{
    const {projectStepsForList}=await import("../src/lib/windowProjection.js");
    const turn=liveTurn(),id="t3-call";
    const link={hostId:"vm",threadId:"taskflow:thread:"+"a".repeat(64),delegationId:"t3:"+"b".repeat(64),
      runId:"run:"+"r".repeat(400),providerInstanceId:"pi",model:"fixture",status:"running",parentChatId:"parent-fixture",childThreadId:"taskflow:thread:"+"a".repeat(64)};
    turn.onEvent({type:"tool_execution_start",toolCallId:id,toolName:tool,args:{title:"fixture"}});
    turn.onEvent({type:"tool_execution_update",toolCallId:id,toolName:tool,partialResult:{details:link}});
    expect(turn.snapshot().items.find(item=>item.kind==="step"&&item.id===id)).toMatchObject({t3_link:link});
    expect(stepEvents(id).map(event=>event.type)).toEqual(["block.start","block.update"]);
    expect(stepEvents(id)[1].payload.block).toMatchObject({block_id:id,revision:2,status:"streaming",state:"running",t3_link:link});
    expect(stepEvents(id)[1].payload.block).not.toHaveProperty("output");
    expect(turn.v1Snapshot()?.blocks.filter((block)=>block.block_id===id)).toEqual([stepEvents(id)[1].payload.block]);
    turn.onEvent({type:"tool_execution_update",toolCallId:id,toolName:tool,partialResult:{details:link}});
    expect(stepEvents(id)).toHaveLength(2);
    const completed={...link,status:"completed"};
    turn.onEvent({type:"tool_execution_end",toolCallId:id,toolName:tool,result:{content:[{type:"text",text:"x".repeat(5000)}],details:completed}});
    expect(stepEvents(id).map(event=>event.type)).toEqual(["block.start","block.update","block.complete"]);
    expect(stepEvents(id)[2].payload.block).toMatchObject({revision:3,status:"complete",t3_link:completed});
    expect(projectStepsForList({items:turn.snapshot().items})).toMatchObject({items:[{id,t3_link:completed}]});
  });

  it("ordinary role orchestration is not a T3 card without a valid typed link",()=>{
    const turn=liveTurn(),id="ordinary-role";
    turn.onEvent({type:"tool_execution_start",toolCallId:id,toolName:"taskflow_delegate",args:{role:"researcher"}});
    turn.onEvent({type:"tool_execution_end",toolCallId:id,toolName:"taskflow_delegate",result:{content:[],details:{operation:"taskflow_delegate",room_chat_id:"local-child",parent_chat_id:"local-parent"}}});
    expect(turn.snapshot().items.find(item=>item.kind==="step"&&item.id===id)).not.toHaveProperty("t3_link");
  });

  it("подпись роли доступна в живом списке до возврата результата", () => {
    const turn = liveTurn();
    const id = "call-intent";
    const intent = "Смотрю форматирование лимита";
    turn.onEvent({type: "message_update", assistantMessageEvent: {
      type: "toolcall_start", contentIndex: 0,
      partial: {content: [{type: "toolCall", id, name: "bash", arguments: {}}]},
    }} as any);
    expect(stepEvents(id)).toHaveLength(0);

    turn.onEvent({type: "tool_execution_start", toolCallId: id, toolName: "bash",
      args: {command: "true", intent}} as any);
    expect(stepEvents(id)).toHaveLength(1);
    expect(stepEvents(id)[0].payload.block).toMatchObject({
      status: "streaming", detail: "\u2063" + intent,
    });

    turn.onEvent({type: "tool_execution_end", toolCallId: id, toolName: "bash",
      result: {content: [{type: "text", text: "результат"}]}} as any);
    expect(stepEvents(id).map((event) => event.type)).toEqual(["block.start", "block.complete"]);
    expect(stepEvents(id)[1].payload.block).toMatchObject({detail: "\u2063" + intent, output: "результат"});
  });

  it("start→finish: шаг виден до завершения, закрывается тем же ID, текст не пропадает", () => {
    const turn = liveTurn();
    turn.onEvent(text("Начинаю.") as any);
    turn.onEvent(toolStart("call-1") as any);

    const started = stepEvents("call-1");
    expect(started).toHaveLength(1);
    expect(started[0].type).toBe("block.start");
    expect(started[0].payload.block).toMatchObject({
      block_id: "call-1",
      type: "step",
      status: "streaming",
      title: TOOL,
      detail: stepDetail(TOOL, ARGS),
      state: "running",
    });
    expect(events().some((event) => event.type === "block.complete" && event.payload?.block?.block_id === "call-1")).toBe(
      false,
    );

    turn.onEvent(toolStart("call-1") as any);
    expect(stepEvents("call-1").filter((event) => event.type === "block.start")).toHaveLength(1);

    turn.onEvent(toolEnd("call-1") as any);
    turn.onEvent(text("Готово.") as any);
    turn.replaceFinalText("Готово.");
    turn.finish({ deferAnnounce: true });
    turn.announceEnd("reply-1");

    const all = events();
    const completed = all.filter(
      (event) => event.type === "block.complete" && event.payload?.block?.block_id === "call-1",
    );
    expect(completed).toHaveLength(1);
    expect(completed[0].payload.block).toMatchObject({
      block_id: "call-1",
      type: "step",
      status: "complete",
      title: TOOL,
      detail: stepDetail(TOOL, ARGS),
      state: "done",
    });

    expect(started[0].payload.block).not.toHaveProperty("data");
    expect(completed[0].payload.block).not.toHaveProperty("data");
    const seqs = all.map((event) => event.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(all.map((event) => event.message_revision)).toEqual(seqs);

    const done = all.at(-1);
    expect(done.type).toBe("message.complete");
    const textBlocks = done.payload.message.blocks.filter((block: any) => block.type === "text");
    expect(textBlocks.some((block: any) => String(block.content).includes("Начинаю"))).toBe(true);
    expect(textBlocks.some((block: any) => String(block.content).includes("Готово"))).toBe(true);
    expect(done.payload.message.blocks.map((block: any) => block.block_id)).toContain("call-1");

    // Хронология: «Готово» — отдельный текст после шага, не дописка в text-1.
    expect(done.payload.message.blocks.map((block: any) => [block.block_id, block.type])).toEqual([
      ["text-1", "text"],
      ["call-1", "step"],
      ["text-2", "text"],
    ]);
    expect(done.payload.message.blocks[0].content).toBe("Начинаю.");
    expect(done.payload.message.blocks[2].content).toBe("Готово.");
    const readyDeltas = all.filter(
      (event) => event.type === "block.delta" && String(event.payload?.append_text ?? "").includes("Готово"),
    );
    expect(readyDeltas.length).toBeGreaterThan(0);
    expect(readyDeltas.every((event) => event.payload.block_id === "text-2")).toBe(true);
  });
  it.each([false, true])("незакрытый инструмент терминален при failure=%s", (failure) => {
    const turn = liveTurn();
    turn.onEvent(text("Начинаю.") as any);
    turn.onEvent(toolStart("unfinished") as any);
    if (failure) turn.markV1Failure("owner_interrupt");
    turn.finish({ deferAnnounce: true });
    turn.announceEnd("reply-1");
    const final = events().at(-1);
    const step = final.payload.message.blocks.find((block: any) => block.block_id === "unfinished");
    expect(step).toMatchObject({ type: "step", status: "complete", state: "error" });
  });

});

const PRE = "Ищу.";
const LIVE_TAIL = "Нашёл три заметки.";
const WIDGET_TAIL = '```widget\n{"type":"metrics","title":"Продажи"}\n```';
const HTML_TAIL = "```html\n<p>Итог</p>\n```";

function finishLastTurn(finalText: string, liveTail = LIVE_TAIL) {
  const turn = liveTurn();
  turn.onEvent(text(PRE) as any);
  turn.onEvent(toolStart("call-1") as any);
  turn.onEvent(toolEnd("call-1") as any);
  turn.onEvent(text(liveTail) as any);
  turn.replaceFinalText(finalText);
  turn.finish({ deferAnnounce: true });
  turn.announceEnd("reply-1");
  const done = events().at(-1);
  expect(done.type).toBe("message.complete");
  return done.payload.message.blocks as any[];
}

describe("finalText — только последний assistant turn", () => {
  it("обычный последний turn: pre-step, шаг и хвост целы", () => {
    const blocks = finishLastTurn(LIVE_TAIL);
    expect(blocks.map((block) => [block.block_id, block.type])).toEqual([
      ["text-1", "text"],
      ["call-1", "step"],
      ["text-2", "text"],
    ]);
    expect(blocks[0].content).toBe(PRE);
    expect(blocks[2].content).toBe(LIVE_TAIL);
  });

  it("более короткий finalText не режет pre-step и не оставляет старый хвост", () => {
    const blocks = finishLastTurn("Нашёл.");
    expect(blocks[0]).toMatchObject({ block_id: "text-1", type: "text", content: PRE });
    expect(blocks[1]).toMatchObject({ block_id: "call-1", type: "step" });
    const tail = blocks.filter((block) => block.type === "text").at(-1);
    expect(tail.content).toBe("Нашёл.");
    expect(blocks.some((block) => String(block.content ?? "").includes("три заметки"))).toBe(false);
  });

  it("пустой finalText не режет pre-step и не оставляет старый хвост", () => {
    const blocks = finishLastTurn("");
    expect(blocks[0]).toMatchObject({ block_id: "text-1", type: "text", content: PRE });
    expect(blocks[1]).toMatchObject({ block_id: "call-1", type: "step" });
    expect(blocks.some((block) => String(block.content ?? "").includes(LIVE_TAIL))).toBe(false);
  });

  it.each([
    ["widget", WIDGET_TAIL, "widget"],
    ["html", HTML_TAIL, "html"],
  ] as const)("finalTail %s не пропускается из-за старого text-слота", (_name, finalText, kind) => {
    const blocks = finishLastTurn(finalText);
    expect(blocks[0]).toMatchObject({ block_id: "text-1", type: "text", content: PRE });
    expect(blocks[1]).toMatchObject({ block_id: "call-1", type: "step" });
    expect(blocks.some((block) => block.type === kind)).toBe(true);
    expect(blocks.some((block) => String(block.content ?? "").includes(LIVE_TAIL))).toBe(false);
    expect(blocks.filter((block) => block.type === "text" && String(block.content).includes("```"))).toEqual([]);
  });
});

describe("шаг v1: ответ инструмента и ссылка на артефакт (MAK-160)", () => {
  const summary = [
    "[вывод host_bash/bash: текстовая часть 802000 символов, в контекст отданы начало и конец]",
    "Полный текст сохранён на сервере: артефакт 4f3c1d9a8b7e6f5d4c3b2a19 (802000 симв.), срок хранения 7 дней.",
  ].join("\n");
  const bigEnd = (id: string) => ({
    type: "tool_execution_end",
    toolCallId: id,
    toolName: "host_bash",
    isError: false,
    result: { content: [{ type: "text", text: summary + "\n" + "x".repeat(5_000) }] },
  });

  it("после завершения шаг несёт ответ с идентификатором, до завершения — нет", () => {
    const turn = liveTurn();
    turn.onEvent({ type: "tool_execution_start", toolCallId: "call-9", toolName: "host_bash", args: { command: "ls" } } as any);
    const started = events().find(
      (event) => event.type === "block.start" && event.payload?.block?.block_id === "call-9",
    );
    expect(started?.payload?.block?.output).toBeUndefined();

    turn.onEvent(bigEnd("call-9") as any);
    const completed = events().find(
      (event) => event.type === "block.complete" && event.payload?.block?.block_id === "call-9",
    );
    const output = String(completed?.payload?.block?.output ?? "");
    expect(output).toContain("артефакт 4f3c1d9a8b7e6f5d4c3b2a19");
    // Событие не раздувается: 1200 символов хватает на сводку, остальное не шлём.
    expect(output.length).toBeLessThanOrEqual(1200);
  });
});
