// Закрытие хода и реестр исполнения (30.11.2026).
//
// Владелец видел пилюлю «работает», которая висела после ответа роли и не
// обновлялась на следующих сообщениях. Причина: номер ответа выдаётся до хода,
// а закрытие хода писало его в `runs.reply_message_id` до вставки строки в
// `chat_messages`. FK срабатывал, `finish()` падал на середине — ход оставался
// живым в памяти, запуск в реестре — `running`, а новые сообщения получали
// немого двойника. Здесь проверяем порядок: ход закрывается без строки ответа,
// а связь с ответом ставится после её появления.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/ws.js", () => ({ broadcastToUsers: vi.fn() }));

import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import { getRun } from "../src/lib/runRegistry.js";
import {
  _resetLiveTurnsForTests,
  liveTurnsOfChat,
  startLiveTurn,
} from "../src/runtime/chatLiveTurn.js";

migrate();
runMigrations();

db.prepare("INSERT OR IGNORE INTO users(id,name,email,password_hash,role,type) VALUES('u1','Owner','owner@test','!test','owner','human')").run();
db.prepare(`INSERT OR IGNORE INTO users(id,name,email,password_hash,role,role_key,type,is_system_bot)
  VALUES('role_builder','Builder','builder@live-turn.test','!test','agent','builder','ai',1)`).run();

const CHAT = "chat-live-turn-close";
withOwnerChatCreation("u1", () => {
  db.prepare("INSERT OR IGNORE INTO chats(id,title,kind,created_by) VALUES(?,'Пилюля','direct','u1')").run(CHAT);
});
const TRIGGER = "msg-live-turn-close-1";
db.prepare("INSERT OR IGNORE INTO chat_messages(id,chat_id,from_user_id,text) VALUES(?,?,'u1','оцени пилюлю')").run(TRIGGER, CHAT);
db.prepare("INSERT OR IGNORE INTO chat_messages(id,chat_id,from_user_id,text) VALUES(?,?,'u1','и что дальше')").run("msg-live-turn-close-2", CHAT);

const text = (delta: string) => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });

afterEach(() => {
  _resetLiveTurnsForTests();
});

describe("закрытие живого хода и реестр", () => {
  it("ход закрывается до вставки ответа, а ответ привязывается после", () => {
    const planned = "reply-live-turn-close-1";
    const live = startLiveTurn({
      chatId: CHAT,
      userId: "role_builder",
      name: "Разработчик",
      triggerMessageId: TRIGGER,
      messageId: planned,
      audience: () => [],
    });
    live.onEvent(text("Ответ роли."));

    // Так делает routes/chats.ts: сначала закрывает ход, потом вставляет строку.
    expect(() => live.finish({ deferAnnounce: true })).not.toThrow();

    const run = getRun(live.runId!)!;
    expect(run.status).toBe("completed");
    // Строки ответа ещё нет — и FK не должен на ней падать.
    expect(run.reply_message_id).toBeNull();
    expect(liveTurnsOfChat(CHAT)).toHaveLength(0);

    db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,reply_to_message_id) VALUES(?,?,'role_builder','Ответ роли.',?)")
      .run(planned, CHAT, TRIGGER);

    live.announceEnd(planned);
    expect(getRun(run.id)!.reply_message_id).toBe(planned);
  });

  it("следующее сообщение снова получает настоящий ход, а не немого двойника", () => {
    const first = startLiveTurn({
      chatId: CHAT, userId: "role_builder", name: "Разработчик",
      triggerMessageId: TRIGGER, messageId: "reply-first", audience: () => [],
    });
    first.onEvent(text("Первый ответ."));
    first.finish({ deferAnnounce: true });
    db.prepare("INSERT INTO chat_messages(id,chat_id,from_user_id,text,reply_to_message_id) VALUES(?,?,'role_builder','Первый ответ.',?)")
      .run("reply-first", CHAT, TRIGGER);
    first.announceEnd("reply-first");

    const second = startLiveTurn({
      chatId: CHAT, userId: "role_builder", name: "Разработчик",
      triggerMessageId: "msg-live-turn-close-2", messageId: "reply-second", audience: () => [],
    });
    expect(second.duplicateRun).toBe(false);
    second.onEvent(text("Второй ответ."));
    expect(liveTurnsOfChat(CHAT)).toHaveLength(1);
    expect(liveTurnsOfChat(CHAT)[0].items.some((i) => i.kind === "text" && i.text.includes("Второй"))).toBe(true);
    second.finish({ deferAnnounce: true });
  });
});
