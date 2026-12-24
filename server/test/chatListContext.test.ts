import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import db, { migrate, withOwnerChatCreation } from "../src/db.js";
import { runMigrations } from "../src/migrations.js";
import {
  closeChatSession,
  markChatContextCompacted,
  measureChatSession,
  openChatSession,
  readChatContext,
  readChatListContext,
  resetChatContext,
} from "../src/runtime/chatContextUsage.js";

const OWNER = "list-context-owner";
const ROLE = "list-context-role";
const OTHER = "list-context-other";
const CHAT = "list-context-chat";

let usage: { tokens: number | null; contextWindow: number } | null;
const fakeSession = () => ({ getContextUsage: () => usage, state: { messages: [] }, systemPrompt: "" });
const open = (roleId = ROLE) =>
  openChatSession({ chatId: CHAT, roleId, session: fakeSession(), sessionId: "s1", provider: "p", model: "m" });

beforeAll(() => {
  migrate();
  runMigrations();
  for (const id of [OWNER, ROLE, OTHER]) {
    db.prepare("INSERT OR IGNORE INTO users(id,name,email,password_hash,type) VALUES(?,?,?,\x27!\x27,\x27ai\x27)").run(id, id, `${id}@test.local`);
  }
  db.prepare("UPDATE users SET role='owner',type='human' WHERE id=?").run(OWNER);
  withOwnerChatCreation(OWNER,()=>db.prepare("INSERT OR IGNORE INTO chats(id,title,kind,created_by) VALUES(?,\x27t\x27,\x27direct\x27,?)").run(CHAT, OWNER));
});

beforeEach(() => {
  resetChatContext(CHAT, ROLE);
  resetChatContext(CHAT, OTHER);
  usage = { tokens: 42000, contextWindow: 100000 };
});

describe("контекст сессии в списке чатов", () => {
  it("замер виден списку и остаётся после конца хода", () => {
    open();
    closeChatSession(CHAT, ROLE);
    expect(readChatListContext(CHAT)).toMatchObject({ tokens: 42000, context_window: 100000 });
  });

  it("новый замер заменяет прежний", () => {
    open();
    usage = { tokens: 50000, contextWindow: 100000 };
    measureChatSession(CHAT, ROLE);
    expect(readChatListContext(CHAT)?.tokens).toBe(50000);
  });

  it("сброс сессии убирает устаревшее число", () => {
    open();
    resetChatContext(CHAT, ROLE);
    expect(readChatListContext(CHAT)).toBeNull();
  });

  it("после сжатия устаревшее число не показывается", () => {
    open();
    markChatContextCompacted(CHAT, ROLE);
    expect(readChatListContext(CHAT)).toBeNull();
  });

  it("замер без числа токенов не оставляет старое значение", () => {
    open();
    usage = { tokens: null, contextWindow: 100000 };
    measureChatSession(CHAT, ROLE);
    expect(readChatListContext(CHAT)).toBeNull();
  });

  // Pi пишет datetime('now'), Гермес — ISO с T/Z. Сравнение строк ставило
  // ISO-запись «новее» любой более поздней: строку выбирали по букве, не по времени.
  it("выбирает замер по настоящему времени, а не по виду строки", () => {
    const insert = db.prepare(
      "INSERT INTO chat_context_usage(chat_id,role_id,tokens,context_window,measured_at,pi_estimate) VALUES(?,?,?,?,?,1)",
    );
    insert.run(CHAT, ROLE, 11111, 100000, "2026-12-11 14:08:23");
    insert.run(CHAT, OTHER, 22222, 100000, "2026-12-11T11:15:46.316Z");
    expect(readChatListContext(CHAT)?.tokens).toBe(11111);
  });

  it("окно берётся из каталога маршрутизированной модели, а не только из SDK", () => {
    const session = { ...fakeSession(), routedModel: { model: { contextWindow: 1_000_000 } } };
    openChatSession({ chatId: CHAT, roleId: ROLE, session, sessionId: "s2", provider: "p", model: "m" });
    expect(readChatContext(CHAT, ROLE).contextWindow).toBe(1_000_000);
  });
});
