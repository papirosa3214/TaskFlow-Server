// Реплика роли до инструментов не должна подменяться итогом (владелец 20.11.2026):
// replaceFinalText заменяет только текст ПОСЛЕ последнего шага хода.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/ws.js", () => ({ broadcastToUsers: vi.fn() }));

import { _resetLiveTurnsForTests, startLiveTurn } from "../src/runtime/chatLiveTurn.js";

const text = (delta: string) => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
const toolStart = (id: string) => ({ type: "tool_execution_start", toolCallId: id, toolName: "read", args: { path: "a" } });
const toolEnd = (id: string) => ({ type: "tool_execution_end", toolCallId: id, toolName: "read", isError: false });

beforeEach(() => _resetLiveTurnsForTests());

describe("replaceFinalText и реплика до инструментов", () => {
  it("итог без текстовых дельт после шага не затирает реплику до шага", () => {
    const turn = startLiveTurn({ chatId: "c-rf", userId: "role_qa", name: "QA", messageId: "m-rf", audience: () => ["u1"] });
    turn.onEvent(text("Смотрю файл."));
    turn.onEvent(toolStart("s1"));
    turn.onEvent(toolEnd("s1"));
    turn.replaceFinalText("Готово: правка на месте.");

    const texts = (turn.snapshot().items as any[]).filter((it) => it.kind === "text").map((it) => it.text);
    expect(texts).toEqual(["Смотрю файл.", "Готово: правка на месте."]);
    turn.finish();
  });
});
