// Удаление сообщения в чате убирает его из контекста роли (владелец 19.11.2026).
// Файл сессии не переписывается: в конец журнала идут branch-local правки
// (`context_edit`, replacement=null), и сборщик контекста выкидывает запись.
// Проверяем на настоящем jsonl: после удаления текст не уходит модели, а
// последующие сообщения остаются.
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyChatContextDeletion,
  chatContextEntryIds,
} from "../src/runtime/chatContextDeletion.js";

const dirs: string[] = [];
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctx-del-${crypto.randomBytes(3).toString("hex")}-`));
  dirs.push(dir);
  const cwd = path.join(dir, "work");
  fs.mkdirSync(cwd, { recursive: true });
  const manager = SessionManager.create(cwd, path.join(dir, "sessions"));
  return { manager, cwd };
}

const textOf = (message: any): string => {
  // Выжимка (compaction) едет к модели отдельным сообщением с role
  // "compactionSummary": текст лежит в `summary`, а не в `content`.
  if (typeof message?.summary === "string") return message.summary;
  return typeof message?.content === "string"
    ? message.content
    : (message?.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
};

function seed(manager: any) {
  const entries: Record<string, string> = {};
  entries.first = manager.appendMessage({ role: "user", content: "первый вопрос", timestamp: 1 });
  entries.firstAnswer = manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "первый ответ" }],
    timestamp: 2,
  });
  entries.secondQuestion = manager.appendMessage({
    role: "user",
    content: "вопрос два\nОтвечаешь на сообщение msg-1; сервер свяжет итоговый текст",
    timestamp: 3,
  });
  entries.secondAnswer = manager.appendMessage({
    role: "assistant",
    content: [
      { type: "text", text: "ответ на msg-1" },
      { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } },
    ],
    timestamp: 4,
  });
  entries.secondResult = manager.appendMessage({
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "bash",
    content: [{ type: "text", text: "вывод инструмента" }],
    isError: false,
    timestamp: 5,
  });
  entries.thirdQuestion = manager.appendMessage({
    role: "user",
    content: "вопрос три\nОтвечаешь на сообщение msg-2; сервер свяжет итоговый текст",
    timestamp: 6,
  });
  entries.thirdAnswer = manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "ответ на msg-2" }],
    timestamp: 7,
  });
  return entries;
}

/** Ход из нескольких кругов: ответ, инструмент, уточнение steer внутри хода,
 *  второй круг и финальный ответ. Всё это — один ход, начинается он записью
 *  владельца с маркером триггера (ревью 19.11.2026). */
function seedLongTurn(manager: any) {
  const entries: Record<string, string> = {};
  entries.first = manager.appendMessage({ role: "user", content: "первый вопрос", timestamp: 1 });
  entries.firstAnswer = manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "первый ответ" }],
    timestamp: 2,
  });
  entries.turn = manager.appendMessage({
    role: "user",
    content: "вопрос два\nОтвечаешь на сообщение msg-1; сервер свяжет итоговый текст",
    timestamp: 3,
  });
  entries.round1 = manager.appendMessage({
    role: "assistant",
    content: [
      { type: "text", text: "сейчас посмотрю" },
      { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } },
    ],
    timestamp: 4,
  });
  entries.round1Result = manager.appendMessage({
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "bash",
    content: [{ type: "text", text: "вывод инструмента" }],
    isError: false,
    timestamp: 5,
  });
  // Уточнение владельца внутри хода: формат тот же (user), но маркера
  // триггера нет — новый ход оно не начинает.
  entries.steer = manager.appendMessage({
    role: "user",
    content: "и ещё перепроверь",
    timestamp: 6,
  });
  entries.round2 = manager.appendMessage({
    role: "assistant",
    content: [
      { type: "text", text: "перепроверяю" },
      { type: "toolCall", id: "call-2", name: "bash", arguments: { command: "pwd" } },
    ],
    timestamp: 7,
  });
  entries.round2Result = manager.appendMessage({
    role: "toolResult",
    toolCallId: "call-2",
    toolName: "bash",
    content: [{ type: "text", text: "вывод второго круга" }],
    isError: false,
    timestamp: 8,
  });
  entries.final = manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "ответ на msg-1" }],
    timestamp: 9,
  });
  entries.nextTurn = manager.appendMessage({
    role: "user",
    content: "вопрос три\nОтвечаешь на сообщение msg-2; сервер свяжет итоговый текст",
    timestamp: 10,
  });
  entries.nextAnswer = manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "ответ на msg-2" }],
    timestamp: 11,
  });
  return entries;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("chatContextEntryIds", () => {
  it("находит запись владельца и весь ответ роли с инструментами", () => {
    const { manager } = fixture();
    const entries = seed(manager);
    const targets = chatContextEntryIds(manager, [{ id: "msg-1", role: "owner" }]);
    expect(targets).toEqual([
      entries.secondQuestion,
      entries.secondAnswer,
      entries.secondResult,
    ]);
  });

  it("«удалить все» — все записи до текущего места", () => {
    const { manager } = fixture();
    const entries = seed(manager);
    const targets = chatContextEntryIds(manager, null);
    expect(targets).toEqual(Object.values(entries));
  });

  it("многошаговый ход снимается целиком: круги инструментов и steer внутри хода", () => {
    const { manager } = fixture();
    const entries = seedLongTurn(manager);
    const targets = chatContextEntryIds(manager, [
      // Ответ роли удалён — триггер берём из reply_to_message_id.
      { id: "role-answer-1", role: "role", replyTo: "msg-1" },
    ]);
    expect(targets).toEqual([
      entries.turn,
      entries.round1,
      entries.round1Result,
      entries.steer,
      entries.round2,
      entries.round2Result,
      entries.final,
    ]);
    // Следующий ход владельца не тронут.
    expect(targets).not.toContain(entries.nextTurn);
    expect(targets).not.toContain(entries.nextAnswer);
  });

  it("«да» не снимает чужие ответы: совпадение только по id триггера", () => {
    const { manager } = fixture();
    const entries: Record<string, string> = {};
    entries.q1 = manager.appendMessage({
      role: "user",
      content: "вопрос\nОтвечаешь на сообщение msg-1; сервер свяжет итоговый текст",
      timestamp: 1,
    });
    entries.a1 = manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "да" }],
      timestamp: 2,
    });
    entries.q2 = manager.appendMessage({
      role: "user",
      content: "вопрос\nОтвечаешь на сообщение msg-2; сервер свяжет итоговый текст",
      timestamp: 3,
    });
    entries.a2 = manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "да" }],
      timestamp: 4,
    });
    const targets = chatContextEntryIds(manager, [
      { id: entries.a1, role: "role", replyTo: "msg-1" },
    ]);
    expect(targets).toEqual([entries.q1, entries.a1]);
    expect(targets).not.toContain(entries.a2);
    expect(targets).not.toContain(entries.q2);
  });

  it("ответ роли без известного триггера ничего не снимает", () => {
    const { manager } = fixture();
    seedLongTurn(manager);
    expect(
      chatContextEntryIds(manager, [{ id: "role-answer-x", role: "role", replyTo: null }]),
    ).toEqual([]);
    expect(
      chatContextEntryIds(manager, [{ id: "role-answer-y", role: "role", replyTo: "msg-42" }]),
    ).toEqual([]);
  });
});

describe("applyChatContextDeletion", () => {
  it("удалённый текст не уходит модели, последующие сообщения остаются", () => {
    const { manager } = fixture();
    seed(manager);
    const { edits } = applyChatContextDeletion({ sessionManager: manager }, [{ id: "msg-1", role: "owner" }]);
    expect(edits).toBe(3);
    const context = manager.buildSessionContext().messages;
    const all = context.map(textOf).join("\n");
    expect(all).toContain("первый вопрос");
    expect(all).toContain("первый ответ");
    expect(all).not.toContain("вопрос два");
    expect(all).not.toContain("ответ на msg-1");
    expect(all).not.toContain("вывод инструмента");
    // Следующий ход роли цел — сессия продолжается.
    expect(all).toContain("вопрос три");
    expect(all).toContain("ответ на msg-2");
  });

  it("«удалить все» убирает и выжимку (compaction) из контекста", () => {
    const { manager } = fixture();
    const first = seedLongTurn(manager).first;
    manager.appendCompaction("старая выжимка разговора", first, 100);
    manager.appendMessage({ role: "user", content: "после выжимки", timestamp: 12 });
    expect(manager.buildSessionContext().messages.map(textOf).join("\n")).toContain("старая выжимка");
    const result = applyChatContextDeletion({ sessionManager: manager }, null);
    expect(result.ok).toBe(true);
    const after = manager.buildSessionContext().messages.map(textOf).join("\n");
    expect(after).not.toContain("старая выжимка");
    expect(after).not.toContain("после выжимки");
  });

  it("«удалить все» очищает контекст, журнал сессии остаётся", () => {
    const { manager } = fixture();
    seed(manager);
    const before = manager.getBranch().length;
    const { edits } = applyChatContextDeletion({ sessionManager: manager }, null);
    expect(edits).toBe(7);
    expect(manager.buildSessionContext().messages).toHaveLength(0);
    // Append-only: старые записи на месте, добавлены правки.
    expect(manager.getBranch().length).toBe(before + 7);
  });
});
