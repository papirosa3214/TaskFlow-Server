// Живое размышление роли в потоке v1: отдельный блок идёт дельтами в моменте,
// текст чистится от секретов, а пришёл перевод — заменяет блок кадром с большей
// ревизией. Тест идёт на настоящем LiveTurn и настоящем издателе; подменены
// только ws-хелпер (собираем v1-кадры) и перевод (детерминированный результат).

import { beforeEach, describe, expect, it, vi } from "vitest";

const { RU } = vi.hoisted(() => ({
  RU: "Смотрю три файла и проверяю их содержимое перед ответом.",
}));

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

vi.mock("../src/lib/thinkingTranslation.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/thinkingTranslation.js")>();
  return { ...actual, translateThinkingRu: vi.fn(async (_text: string) => RU) };
});

import {
  _resetLiveTurnsForTests,
  startLiveTurn,
  liveV1MessagesOfChat,
} from "../src/runtime/chatLiveTurn.js";

const thinking = (type: string, delta?: string) => ({
  type: "message_update",
  assistantMessageEvent: { type, ...(delta === undefined ? {} : { delta }) },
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
const forBlock = (id: string) =>
  events().filter(
    (event) =>
      event.payload?.block?.block_id === id || event.payload?.block_id === id,
  );

beforeEach(() => {
  frames.length = 0;
  _resetLiveTurnsForTests();
});

describe("ход роли: живое размышление в потоке v1", () => {
  it("start→delta→end: блок thinking виден сразу, дельта чистит секрет, перевод меняет текст", async () => {
    const turn = liveTurn();
    const id = "thinking-0";

    turn.onEvent(thinking("thinking_start") as any);

    const started = forBlock(id).filter((event) => event.type === "block.start");
    expect(started).toHaveLength(1);
    expect(started[0].payload.block).toMatchObject({
      block_id: id,
      type: "thinking",
      status: "streaming",
      content: "",
      collapsed: false,
    });

    const secret = "sk-abcdefgh12345678"; // gitleaks:allow synthetic regression fixture
    turn.onEvent(
      thinking(
        "thinking_delta",
        `Looking at three files and checking api_key: ${secret} before answering.`,
      ) as any,
    );

    const deltas = forBlock(id).filter((event) => event.type === "block.delta");
    expect(deltas.length).toBeGreaterThan(0);
    expect(deltas.every(event => event.payload?.block_type === "thinking")).toBe(true);
    const snapshots = liveV1MessagesOfChat("c1");
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].blocks.find(block => block.block_id === id)?.type).toBe("thinking");
    expect(snapshots[0].event_seq).toBe(events().at(-1)?.seq);
    expect(liveV1MessagesOfChat("unrelated-chat")).toEqual([]);
    const shown = deltas.map((event) => event.payload.append_text).join("");
    expect(shown).toContain("Looking at three files");
    expect(shown).toContain("•••");
    expect(shown).not.toContain(secret);
    // Блок открыт раньше первой дельты — мысль видна в моменте.
    expect(events().findIndex((event) => event.type === "block.start" && event.payload?.block?.block_id === id)).toBeLessThan(
      events().findIndex((event) => event.type === "block.delta" && event.payload?.block_id === id),
    );
    expect(forBlock(id).some((event) => event.type === "block.complete")).toBe(false);

    turn.onEvent(thinking("thinking_end") as any);

    const closes = forBlock(id).filter((event) => event.type === "block.complete");
    expect(closes).toHaveLength(1);
    expect(closes[0].payload.block).toMatchObject({
      block_id: id,
      type: "thinking",
      status: "complete",
    });
    expect(String(closes[0].payload.block.content)).toContain("•••");
    expect(String(closes[0].payload.block.content)).not.toContain(secret);
    const closedRevision = closes[0].payload.block.revision;

    // Перевод приходит фоном: новый block.complete с ревизией выше,
    // текст уже русский, прежний блок не дублируется.
    await vi.waitFor(() => {
      const after = forBlock(id).filter((event) => event.type === "block.complete");
      expect(after.length).toBeGreaterThanOrEqual(2);
      expect(after.at(-1)!.payload.block.content).toBe(RU);
    });
    const replaced = forBlock(id).filter((event) => event.type === "block.complete");
    expect(replaced.at(-1)!.payload.block.revision).toBeGreaterThan(closedRevision);
    expect(forBlock(id).filter((event) => event.type === "block.start")).toHaveLength(1);
  });
});
