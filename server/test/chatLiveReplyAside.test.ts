// Комментарий роли по ходу (правило R132): решение владельца 19.11.2026 —
// короткая реплика через taskflow_thread_send должна быть текстовым пунктом
// ВНУТРИ текущего хода, а не отдельной строкой chat_messages. Итоговый ответ
// по-прежнему один. Проверяется сводка хода и поток v1 без модели и сети.
import { beforeEach, describe, expect, it, vi } from "vitest";

const frames: any[] = [];
vi.mock("../src/ws.js", () => ({
  broadcastToUsers: vi.fn((_ids: unknown, wire: any) => {
    if (wire?.type === "chats:v1:event") frames.push(wire);
  }),
}));

import { _resetLiveTurnsForTests, injectLiveStatus, startLiveTurn } from "../src/runtime/chatLiveTurn.js";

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
const toolEnd = (id: string) => ({ type: "tool_execution_end", toolCallId: id, toolName: "x", isError: false });

function liveTurn(chatId = "c-aside") {
  return startLiveTurn({
    chatId,
    userId: "role_qa",
    name: "QA",
    messageId: "reply-aside",
    audience: () => ["u1", "role_qa"],
  });
}

beforeEach(() => {
  frames.length = 0;
  _resetLiveTurnsForTests();
});

describe("комментарий по ходу — пункт внутри хода", () => {
  it("injectLiveStatus срабатывает только у живого хода этой роли в этом чате", () => {
    expect(injectLiveStatus("c-aside", "role_qa", "Проверяю формат")).toBe(false);
    const turn = liveTurn();
    expect(injectLiveStatus("c-aside", "role_qa", "Проверяю формат")).toBe(true);
    expect(injectLiveStatus("c-aside", "role_architect", "Проверяю формат")).toBe(false);
    expect(injectLiveStatus("other-chat", "role_qa", "Проверяю формат")).toBe(false);
    turn.finish();
  });

  it("комментарий остаётся в steps между шагами, итог — отдельный пункт и в steps не попадает", () => {
    const turn = liveTurn();
    turn.onEvent(text("Смотрю файл."));
    turn.onEvent(toolStart("step-1", "read", { path: "a" }));
    injectLiveStatus("c-aside", "role_qa", "Читаю настройки, сейчас поправлю");
    turn.onEvent(toolEnd("step-1"));
    turn.onEvent(text("Готово: правка на месте."));
    turn.replaceFinalText("Готово: правка на месте.");

    const steps = turn.finish()!;
    const texts = steps.items.filter((it) => it.kind === "text");
    expect(texts.map((it: any) => it.text)).toEqual([
      "Смотрю файл.",
      "Читаю настройки, сейчас поправлю",
    ]);
    expect((texts[1] as any).aside).toBe(true);
    expect(steps.items.some((it) => it.kind === "text" && it.text === "Готово: правка на месте.")).toBe(false);
  });

  it("текст модели после комментария — новый пункт, а не дописка в комментарий", () => {
    const turn = liveTurn();
    injectLiveStatus("c-aside", "role_qa", "Проверил входные данные");
    turn.onEvent(text("Готово."));
    expect(turn.partialText()).toBe("Готово.");
    const steps = turn.finish()!;
    const texts = steps.items.filter((it) => it.kind === "text");
    // У модели свой пункт: комментарий не вырос до «Проверил входные данныеГотово.».
    expect(texts.map((it: any) => ({ text: it.text, aside: it.aside === true }))).toEqual([
      { text: "Проверил входные данные", aside: true },
    ]);
  });

  it("комментарий виден в снимке хода, пока ход идёт", () => {
    const turn = liveTurn();
    turn.onEvent(toolStart("step-1", "read", { path: "a" }));
    injectLiveStatus("c-aside", "role_qa", "Проверяю формат");
    const items = turn.snapshot().items as any[];
    expect(items.some((it) => it.kind === "text" && it.text === "Проверяю формат")).toBe(true);
    turn.finish();
  });

  it("в потоке v1 комментарий — отдельный блок до итога, итоговая часть остаётся одна", () => {
    const turn = liveTurn("c-v1");
    turn.onEvent(text("Смотрю файл."));
    turn.onEvent(toolStart("step-1", "read", { path: "a" }));
    injectLiveStatus("c-v1", "role_qa", "Проверил, правлю");
    turn.onEvent(toolEnd("step-1"));
    turn.onEvent(text("Готово."));
    turn.replaceFinalText("Готово.");
    turn.finish({ deferAnnounce: true });
    turn.announceEnd("reply-aside");

    // Итоговый снимок сообщения несёт готовые блоки целиком (block.complete
    // отдаёт только номер блока).
    const final = frames.map((frame) => frame.event).filter((event) => event?.type === "message.complete").at(-1)!;
    const completed = (final.payload.message.blocks as any[])
      .filter((block) => block.type === "text")
      .map((block) => block.content);
    expect(completed).toContain("Проверил, правлю");
    expect(completed.at(-1)).toBe("Готово.");
  });
});
