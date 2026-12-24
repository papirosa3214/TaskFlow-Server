// Живой ход v1: текст после ограды не замирает на её открытии.
//
// Модель пишет по несколько символов. Пока ограда ``` не закрыта, отрезок
// текста короче уже показанного — это не конец блока. Конец блока — следующий
// отрезок виджета или html, либо конец хода. Итог хода совпадает с разложением
// того же текста, которое увидит история.

import { beforeEach, describe, expect, it, vi } from "vitest";

interface Frame {
  wire: { event: any };
}

const frames: Frame[] = [];

vi.mock("../src/ws.js", () => ({
  broadcastToUsers: vi.fn((_ids: string[], wire: unknown) => {
    frames.push({ wire: JSON.parse(JSON.stringify(wire)) });
  }),
}));

import { ChatV1LivePublisher } from "../src/runtime/chatV1Live.js";
import { markdownSegmentsV1 } from "../src/lib/chatV1/markdownSegmentsV1.js";
import type { MessageOrigin } from "../src/lib/chatV1/originTypes.js";

const ORIGIN: MessageOrigin = { kind: "assistant", run_id: "run-1", input_message_id: "q-1" };

function publisher() {
  return new ChatV1LivePublisher({
    conversation_id: "conv-1",
    message_id: "msg-1",
    role: "assistant",
    origin: ORIGIN,
    audience: () => ["u1"],
  });
}

const events = () => frames.map((frame) => frame.wire.event);

function completedMessage(): any {
  const all = events();
  const last = all[all.length - 1];
  expect(last.type).toBe("message.complete");
  return last.payload.message;
}

/** Текст блока так, как его уже видит телефон: дельты, затем авторитетное завершение. */
function shownText(blockId: string): string {
  let content = "";
  for (const event of events()) {
    if (event.type === "block.delta" && event.payload.block_id === blockId) {
      content += event.payload.append_text;
    }
    if (
      event.type === "block.complete" &&
      event.payload.block?.block_id === blockId &&
      event.payload.block.type === "text"
    ) {
      content = event.payload.block.content;
    }
  }
  return content;
}

function stream(live: ChatV1LivePublisher, full: string): void {
  live.start();
  for (const ch of full) live.appendText(ch);
}

beforeEach(() => {
  frames.length = 0;
});

describe("хвост живого хода", () => {
  it("несколько абзацев без ограды доходят целиком по мелким кускам", () => {
    const full = "Первый абзац.\n\nВторой абзац.\n\nТретий абзац.";
    const live = publisher();
    stream(live, full);
    expect(shownText("text-1")).toBe(full);
    live.complete(full);
    expect(completedMessage().blocks).toMatchObject([{ type: "text", content: full }]);
  });

  it("код и текст после ``` дописываются в тот же ход, итог равен истории", () => {
    const widget = "{\"type\":\"metrics\",\"title\":\"Продажи\",\"rows\":[1,2]}";
    const full = [
      "# Заголовок",
      "",
      "Первый абзац про живой ход.",
      "",
      "Второй абзац, который тоже должен появиться сразу.",
      "",
      "## Код",
      "",
      "```swift",
      "struct Row: View { var body: some View { Text(\"x\") } }",
      "```",
      "",
      "После кода ещё абзац.",
      "",
      "```widget",
      widget,
      "```",
      "",
      "Хвост после виджета.",
    ].join("\n");

    const live = publisher();
    stream(live, full);

    // Ещё до конца хода: ограда кода не закрывает блок навсегда.
    const beforeEnd = shownText("text-1");
    expect(beforeEnd).toContain("Второй абзац, который тоже должен появиться сразу.");
    expect(beforeEnd).toContain("struct Row");
    expect(beforeEnd).toContain("После кода ещё абзац.");

    live.complete(full);
    const message = completedMessage();
    const expected = markdownSegmentsV1(full, true);
    expect(message.blocks.map((block: { type: string }) => block.type)).toEqual(
      expected.map((segment) => segment.kind),
    );
    expected.forEach((segment, index) => {
      const block = message.blocks[index];
      if (segment.kind === "text") expect(block.content).toBe(segment.markdown);
      if (segment.kind === "widget") expect(block.component).toBe(segment.component);
    });
  });
});
